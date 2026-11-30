defmodule SymphonyElixir.AttemptClaim do
  @moduledoc false

  alias SymphonyElixir.{LogFile, SSH}
  alias SymphonyElixir.Tracker.Issue

  @type t :: %{directory: Path.t(), nonce: String.t(), scope: String.t(), id: String.t()}
  @type workspace :: %{path: Path.t(), lock: Path.t(), host: String.t() | nil, created?: boolean()}
  @type action :: :prepare | :cleanup
  @control_timeout 3_000

  @acquire_workspace ~S"""
  set -eu
  workspace=$1
  nonce=$2
  scope=$3
  action=$4
  case "$workspace" in
    '~/'*) workspace="$HOME/$(printf '%s' "$workspace" | cut -c3-)" ;;
  esac
  root=$(dirname -- "$workspace")
  name=$(basename -- "$workspace")
  case "$name" in ""|.|..|*[!a-zA-Z0-9._-]*) exit 64 ;; esac
  if [ "$action" = prepare ]; then mkdir -p -- "$root"; fi
  if [ ! -d "$root" ] && [ "$action" = cleanup ]; then exit 65; fi
  root=$(cd -- "$root" && pwd -P)
  workspace="$root/$name"
  [ ! -L "$workspace" ] || exit 64
  if [ ! -e "$workspace" ] && [ "$action" = cleanup ]; then exit 65; fi
  umask 077
  control="$root/.symphony@attempts"
  [ ! -L "$control" ] || exit 64
  mkdir -p -- "$control"
  control="$control/$name"
  [ ! -L "$control" ] || exit 64
  mkdir -p -- "$control"
  lock="$control/running"
  mkdir -- "$lock" 2>/dev/null || exit 66
  printf '%s' "$nonce" > "$lock/nonce"
  if [ -L "$control/scope" ]; then
    exit 64
  elif [ -f "$control/scope" ]; then
    if [ "$(cat -- "$control/scope")" != "$scope" ]; then
      rm -- "$lock/nonce"
      rmdir -- "$lock"
      exit 67
    fi
  elif [ -e "$workspace" ]; then
    rm -- "$lock/nonce"
    rmdir -- "$lock"
    exit 67
  else
    printf '%s' "$scope" > "$control/scope"
  fi
  created=0
  [ ! -L "$workspace" ] || exit 64
  if [ ! -d "$workspace" ]; then
    [ "$action" = prepare ] && [ ! -e "$workspace" ] || exit 64
    mkdir -- "$workspace"
    created=1
  fi
  [ "$(cd -- "$workspace" && pwd -P)" = "$workspace" ] || exit 64
  printf '%s' "$created" > "$lock/created"
  printf 'symphony-workspace\t%s\t%s\t%s\n' "$workspace" "$lock" "$created"
  """

  @spec held?(String.t(), String.t()) :: boolean()
  def held?(scope, issue_id) do
    case File.lstat(issue_directory(scope, issue_id)) do
      {:error, :enoent} -> false
      _ -> true
    end
  end

  @spec acquire(String.t(), Issue.t(), String.t() | nil) :: {:ok, t()} | {:error, term()}
  def acquire(scope, %Issue{id: id}, host) do
    directory = issue_directory(scope, id)
    nonce = :crypto.strong_rand_bytes(16) |> Base.encode16(case: :lower)
    claim = %{directory: directory, nonce: nonce, scope: scope, id: id}

    with :ok <- private_directory(Path.dirname(directory)),
         :ok <- File.mkdir(directory),
         :ok <- record(claim, "reserved", host, nil) do
      {:ok, claim}
    end
  end

  @spec record(t(), String.t(), String.t() | nil, Path.t() | nil) :: :ok | {:error, term()}
  def record(claim, stage, host, path) do
    staging = Path.join(claim.directory, "attempt.tmp")
    entry = %{nonce: claim.nonce, scope: claim.scope, issue_id: claim.id, stage: stage, host: host, path: path}

    with :ok <- File.write(staging, Jason.encode!(entry)) do
      File.rename(staging, Path.join(claim.directory, "attempt.json"))
    end
  end

  @spec release(t()) :: :ok | {:error, term()}
  def release(claim) do
    with {:ok, bytes} <- File.read(Path.join(claim.directory, "attempt.json")),
         {:ok, %{"nonce" => nonce}} when nonce == claim.nonce <- Jason.decode(bytes),
         {:ok, _} <- File.rm_rf(claim.directory) do
      :ok
    else
      reason -> {:error, {:claim_not_released, reason}}
    end
  end

  @spec workspace(t(), Path.t(), String.t() | nil, action()) ::
          {:ok, workspace()} | :absent | {:error, term()}
  def workspace(claim, path, host, action) do
    command = shell(@acquire_workspace, [path, claim.nonce, claim.scope, Atom.to_string(action)])

    case control(host, command) do
      {:ok, {_output, 65}} -> :absent
      {:ok, {_output, 66}} -> {:error, :workspace_occupied}
      {:ok, {_output, 67}} -> {:error, :unverified_workspace_scope}
      {:ok, {output, 0}} -> parse_workspace(output, host)
      error -> {:error, {:workspace_claim_unconfirmed, error}}
    end
  end

  @spec release_workspace(t(), workspace(), boolean()) :: :ok | {:error, term()}
  def release_workspace(claim, workspace, removed?) do
    script = ~S"""
    set -eu
    lock=$1
    [ ! -L "$lock" ] && [ "$(cat -- "$lock/nonce")" = "$2" ]
    if [ "$3" = true ]; then
      [ ! -e "$4" ] && [ ! -L "$4" ]
      rm -f -- "$(dirname -- "$lock")/scope"
    fi
    rm -rf -- "$lock"
    """

    case control(workspace.host, shell(script, [workspace.lock, claim.nonce, to_string(removed?), workspace.path])) do
      {:ok, {_output, 0}} -> :ok
      error -> {:error, {:workspace_claim_not_released, error}}
    end
  end

  @spec control(String.t() | nil, String.t(), pos_integer()) ::
          {:ok, {String.t(), non_neg_integer()}} | {:error, term()}
  def control(host, command, timeout \\ @control_timeout) do
    task =
      Task.async(fn ->
        try do
          run_control(host, command)
        rescue
          error -> {:error, Exception.message(error)}
        end
      end)

    case Task.yield(task, timeout) do
      {:ok, result} ->
        result

      {:exit, reason} ->
        {:error, reason}

      nil ->
        Task.shutdown(task, :brutal_kill)
        {:error, :control_timeout}
    end
  end

  @spec shell(String.t(), [String.t()]) :: String.t()
  def shell(script, args) do
    Enum.join(["bash", "-c", escape(script), "symphony" | Enum.map(args, &escape/1)], " ")
  end

  defp issue_directory(scope, id) do
    key = :crypto.hash(:sha256, :erlang.term_to_binary({scope, id})) |> Base.encode16(case: :lower)
    Path.join([Path.dirname(LogFile.path()), "managed-issue-claims", key])
  end

  defp private_directory(directory) do
    with :ok <- File.mkdir_p(directory),
         {:ok, %{type: :directory}} <- File.lstat(directory) do
      File.chmod(directory, 0o700)
    else
      _ -> {:error, :invalid_issue_claim_directory}
    end
  end

  defp run_control(nil, command), do: {:ok, System.cmd("bash", ["-c", command])}
  defp run_control(host, command), do: SSH.run(host, command)

  defp parse_workspace(output, host) do
    output
    |> String.split("\n", trim: true)
    |> Enum.find_value({:error, :invalid_workspace_claim}, &workspace_from_line(&1, host))
  end

  defp workspace_from_line(line, host) do
    with ["symphony-workspace", "/" <> _ = path, "/" <> _ = lock, created] when created in ["0", "1"] <-
           String.split(line, "\t"),
         true <- valid_workspace_lock?(path, lock) do
      {:ok, %{path: path, lock: lock, host: host, created?: created == "1"}}
    else
      _ -> nil
    end
  end

  defp valid_workspace_lock?(path, lock) do
    lock == Path.join([Path.dirname(path), ".symphony@attempts", Path.basename(path), "running"])
  end

  defp escape(value), do: "'" <> String.replace(value, "'", "'\\''") <> "'"
end

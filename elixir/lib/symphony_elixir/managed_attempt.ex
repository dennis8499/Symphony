defmodule SymphonyElixir.ManagedAttempt do
  @moduledoc false

  alias SymphonyElixir.{AttemptClaim, SSH, WorkflowStore}

  @key {__MODULE__, :context}
  @stop_timeout 3_000
  @enter_workspace ~S"""
  directory=$1
  [ ! -L "$directory" ] && cd -P -- "$directory" && [ "$(pwd -P)" = "$directory" ] || exit 69
  exec bash -c "$2"
  """
  @launcher ~S"""
  set -m
  lock=$1
  nonce=$2
  token=$3
  command=$4
  [ "$(cat -- "$lock/nonce")" = "$nonce" ] || exit 69
  base="$lock/$token"
  exec 3<&0
  bash -c "$command" <&3 3<&- &
  child=$!
  exec 3<&-
  printf '%s %s\n' "$nonce" "$child" > "$base.started.tmp" || exit 70
  mv -- "$base.started.tmp" "$base.started" || exit 70
  group_active() {
    local processes active
    processes=$(ps -ax -o pgid= -o stat=) || exit 70
    active=$(awk -v group="$child" \
      '$1 == group && $2 !~ /^Z/ {live=1} END {print live ? "yes" : "no"}' <<< "$processes") || exit 70
    case "$active" in yes) return 0 ;; no) return 1 ;; *) exit 70 ;; esac
  }
  stop_group() {
    kill -TERM -- "-$child" 2>/dev/null || :
    for ((ticks=0; ticks<20; ticks++)); do
      group_active || return 0
      sleep 0.05
    done
    kill -KILL -- "-$child" 2>/dev/null || :
    for ((ticks=0; ticks<15; ticks++)); do
      group_active || return 0
      sleep 0.05
    done
    ! group_active
  }
  while kill -0 "$child" 2>/dev/null; do
    if [ "$(cat -- "$base.stop" 2>/dev/null)" = "$nonce" ]; then
      stop_group || exit 70
      break
    fi
    sleep 0.05
  done
  wait "$child"
  status=$?
  if group_active; then stop_group || exit 70; fi
  printf 'symphony-exit\t%s\t%s\n' "$nonce" "$status" > "$base.tmp"
  mv -- "$base.tmp" "$base.done"
  exit "$status"
  """

  @receipt ~S"""
  set -eu
  lock=$1
  nonce=$2
  token=$3
  [ "$(cat -- "$lock/nonce")" = "$nonce" ]
  base="$lock/$token"
  if [ ! -f "$base.done" ]; then
    printf '%s' "$nonce" > "$base.stop"
  fi
  for ((ticks=0; ticks<55; ticks++)); do
    if [ -f "$base.done" ]; then cat -- "$base.done"; exit 0; fi
    sleep 0.05
  done
  exit 70
  """

  @spec begin(AttemptClaim.t()) :: :ok
  def begin(claim) do
    Process.flag(:trap_exit, true)
    Process.put(@key, %{claim: claim, workspace: nil, ready: nil, partial: nil, stop: nil, uncertain: false, ports: []})
    :ok
  end

  @spec context() :: map() | nil
  def context, do: Process.get(@key)

  @spec set_workspace(AttemptClaim.workspace()) :: :ok
  def set_workspace(workspace), do: update(:workspace, workspace)

  @spec ready(Path.t()) :: :ok
  def ready(path), do: update(:ready, path)

  @spec partial(Path.t()) :: :ok
  def partial(path), do: update(:partial, path)

  @spec stopping?() :: boolean()
  def stopping? do
    case context() do
      nil ->
        false

      %{claim: %{nonce: nonce}} = data ->
        receive do
          {:stop_worker, ^nonce} -> update(:stop, :requested)
          {:EXIT, pid, :shutdown} when is_pid(pid) -> update(:stop, :shutdown)
        after
          0 -> :ok
        end

        data.stop != nil or context().stop != nil
    end
  end

  @spec command(String.t(), Path.t() | nil) :: {String.t(), map() | nil}
  def command(original, cwd \\ nil) do
    case context() do
      %{claim: claim, workspace: %{lock: lock} = workspace} ->
        token = :crypto.strong_rand_bytes(12) |> Base.encode16(case: :lower)
        original = if cwd, do: AttemptClaim.shell(@enter_workspace, [cwd, original]), else: original
        command = AttemptClaim.shell(@launcher, [lock, claim.nonce, token, original])
        {command, %{workspace: workspace, nonce: claim.nonce, token: token}}

      _ ->
        {original, nil}
    end
  end

  @spec track(port(), map() | nil) :: :ok
  def track(_port, nil), do: :ok

  def track(port, command) do
    Process.put({__MODULE__, port}, command)
    update(:ports, [port | context().ports])
  end

  @spec tracked?(port()) :: boolean()
  def tracked?(port), do: Process.get({__MODULE__, port}) != nil

  @spec stop_remaining_ports() :: :ok
  def stop_remaining_ports do
    Enum.each(context().ports, &stop/1)
  end

  @spec stop(port()) :: :ok | {:error, :execution_unconfirmed}
  def stop(port) do
    result = finish(port)
    close_port(port)
    result
  end

  @spec finish(port()) :: :ok | {:error, :execution_unconfirmed}
  def finish(port) do
    case Process.delete({__MODULE__, port}) do
      nil ->
        :ok

      %{workspace: workspace, nonce: nonce, token: token} ->
        update(:ports, List.delete(context().ports, port))
        confirm_receipt(workspace, nonce, token)
    end
  end

  defp confirm_receipt(workspace, nonce, token) do
    query = AttemptClaim.shell(@receipt, [workspace.lock, nonce, token])

    with {:ok, {result, 0}} <- AttemptClaim.control(workspace.host, query, @stop_timeout),
         ["symphony-exit", ^nonce, status] <- exit_receipt(result),
         {status, ""} when status in 0..255 <- Integer.parse(status) do
      :ok
    else
      _ -> mark_unconfirmed(workspace)
    end
  end

  defp exit_receipt(output) do
    case Enum.filter(String.split(output, "\n"), &String.starts_with?(&1, "symphony-exit\t")) do
      [line] -> line |> String.trim_trailing("\r") |> String.split("\t")
      _ -> :invalid_receipt
    end
  end

  @spec await_task((-> result)) :: {:ok, result} | {:error, :attempt_cancelled} when result: var
  def await_task(operation) do
    case context() do
      nil -> {:ok, operation.()}
      %{claim: %{nonce: nonce}} -> wait_for_operation(operation, nonce)
    end
  end

  defp wait_for_operation(operation, nonce) do
    if stopping?() do
      {:error, :attempt_cancelled}
    else
      snapshot = WorkflowStore.bound_snapshot()
      task = Task.async(fn -> WorkflowStore.with_snapshot(snapshot, operation) end)
      receive_operation(task, nonce)
    end
  end

  defp receive_operation(%Task{ref: ref, pid: pid} = task, nonce) do
    receive do
      {^ref, result} ->
        Task.ignore(task)
        {:ok, result}

      {:DOWN, ^ref, :process, ^pid, reason} ->
        exit(reason)

      {:stop_worker, ^nonce} ->
        stop_operation(task, :requested)

      {:EXIT, sender, :shutdown} when is_pid(sender) and sender != pid ->
        stop_operation(task, :shutdown)
    end
  end

  defp stop_operation(task, reason) do
    note_stop(reason)
    Task.shutdown(task, :brutal_kill)
    {:error, :attempt_cancelled}
  end

  @spec run(String.t() | nil, String.t(), pos_integer(), keyword()) ::
          {:ok, {binary(), non_neg_integer()}} | {:error, term()}
  def run(host, original, timeout, opts \\ []) do
    {command, record} = command(original, Keyword.get(opts, :workspace))

    with {:ok, port} <- open(host, command) do
      track(port, record)
      deadline = System.monotonic_time(:millisecond) + timeout
      result = wait_command(port, deadline, [], Keyword.get(opts, :cancellable?, true))
      proof = stop(port)
      if proof == :ok, do: result, else: proof
    end
  end

  @spec note_stop(:requested | :shutdown) :: :ok
  def note_stop(reason), do: update(:stop, reason)

  defp open(nil, command) do
    case System.find_executable("bash") do
      nil -> {:error, :bash_not_found}
      bash -> {:ok, Port.open({:spawn_executable, bash}, [:binary, :exit_status, :stderr_to_stdout, args: ["-lc", command]])}
    end
  end

  defp open(host, command), do: SSH.start_port(host, command, stderr_to_stdout: true)

  defp close_port(port) do
    Port.close(port)
    :ok
  rescue
    ArgumentError -> :ok
  end

  defp wait_command(port, deadline, output, cancellable?) do
    nonce = context().claim.nonce

    receive do
      {^port, {:data, data}} ->
        wait_command(port, deadline, [data | output], cancellable?)

      {^port, {:exit_status, status}} ->
        {:ok, {output |> Enum.reverse() |> IO.iodata_to_binary(), status}}

      {:stop_worker, ^nonce} when cancellable? ->
        note_stop(:requested)
        {:error, :attempt_cancelled}

      {:EXIT, sender, :shutdown} when is_pid(sender) and cancellable? ->
        note_stop(:shutdown)
        {:error, :attempt_cancelled}
    after
      max(deadline - System.monotonic_time(:millisecond), 0) ->
        {:error, :command_timeout}
    end
  end

  defp mark_unconfirmed(%{host: host, path: path}) do
    update(:uncertain, true)
    _ = AttemptClaim.record(context().claim, "process_exit_unconfirmed", host, path)
    {:error, :execution_unconfirmed}
  end

  defp update(key, value) do
    if data = context(), do: Process.put(@key, Map.put(data, key, value))
    :ok
  end
end

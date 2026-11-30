defmodule SymphonyElixir.WorkflowStore do
  @moduledoc """
  Caches the last known good workflow and reloads it when `WORKFLOW.md` changes.
  """

  use GenServer
  require Logger

  alias SymphonyElixir.Config.Schema
  alias SymphonyElixir.Tracker
  alias SymphonyElixir.Workflow

  @poll_interval_ms 1_000
  @snapshot_key {__MODULE__, :snapshot}

  defmodule State do
    @moduledoc false

    defstruct [:path, :stamp, :revision, :workflow, :settings, :scope]

    @type t :: %__MODULE__{}
  end

  @doc false
  @spec admission() :: {:ok, State.t()} | {:error, term(), State.t() | nil}
  def admission do
    if Process.whereis(__MODULE__) do
      GenServer.call(__MODULE__, :admission)
    else
      case load_state(Workflow.workflow_file_path()) do
        {:ok, state} -> {:ok, state}
        {:error, reason} -> {:error, reason, nil}
      end
    end
  end

  @doc false
  @spec with_snapshot(State.t() | nil, (-> result)) :: result when result: var
  def with_snapshot(nil, operation), do: operation.()

  def with_snapshot(%State{} = snapshot, operation) do
    previous = Process.put(@snapshot_key, snapshot)

    try do
      operation.()
    after
      if previous, do: Process.put(@snapshot_key, previous), else: Process.delete(@snapshot_key)
    end
  end

  @doc false
  @spec effective_path() :: Path.t()
  def effective_path do
    case Process.get(@snapshot_key) do
      %State{path: path} -> path
      nil -> Workflow.workflow_file_path()
    end
  end

  @doc false
  @spec bound_snapshot() :: State.t() | nil
  def bound_snapshot, do: Process.get(@snapshot_key)

  @spec start_link(keyword()) :: GenServer.on_start()
  def start_link(opts \\ []) do
    GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  end

  @spec current() :: {:ok, Workflow.loaded_workflow()} | {:error, term()}
  def current do
    case Process.get(@snapshot_key) do
      %State{workflow: workflow} -> {:ok, workflow}
      nil -> if Process.whereis(__MODULE__), do: GenServer.call(__MODULE__, :current), else: Workflow.load()
    end
  end

  @spec settings() :: {:ok, Schema.t()} | {:error, term()}
  def settings do
    case Process.get(@snapshot_key) do
      %State{settings: settings} ->
        {:ok, settings}

      nil ->
        case admission() do
          {:ok, %State{settings: settings}} -> {:ok, settings}
          {:error, _, %State{settings: settings}} -> {:ok, settings}
          {:error, reason, nil} -> {:error, reason}
        end
    end
  end

  @spec force_reload() :: :ok | {:error, term()}
  def force_reload do
    case admission() do
      {:ok, _state} -> :ok
      {:error, reason, _state} -> {:error, reason}
    end
  end

  @impl true
  def init(_opts) do
    case load_state(Workflow.workflow_file_path()) do
      {:ok, state} ->
        schedule_poll()
        {:ok, state}

      {:error, reason} ->
        {:stop, reason}
    end
  end

  @impl true
  def handle_call(:current, _from, %State{} = state) do
    case reload_state(state) do
      {:ok, new_state} ->
        {:reply, {:ok, new_state.workflow}, new_state}

      {:error, _reason, new_state} ->
        {:reply, {:ok, new_state.workflow}, new_state}
    end
  end

  def handle_call(:admission, _from, %State{} = state) do
    case reload_state(state) do
      {:ok, new_state} ->
        {:reply, {:ok, new_state}, new_state}

      {:error, reason, new_state} ->
        {:reply, {:error, reason, new_state}, new_state}
    end
  end

  @impl true
  def handle_info(:poll, %State{} = state) do
    schedule_poll()

    case reload_state(state) do
      {:ok, new_state} -> {:noreply, new_state}
      {:error, _reason, new_state} -> {:noreply, new_state}
    end
  end

  defp schedule_poll do
    Process.send_after(self(), :poll, @poll_interval_ms)
  end

  defp reload_state(%State{} = state) do
    path = Workflow.workflow_file_path()

    case load_state(path, state) do
      {:ok, new_state} ->
        {:ok, new_state}

      {:error, reason} ->
        log_reload_error(path, reason)
        {:error, reason, state}
    end
  end

  defp load_state(path, previous \\ nil) do
    case File.read(path) do
      {:ok, content} ->
        stamp = :crypto.hash(:sha256, content)

        case previous do
          %State{path: ^path, stamp: ^stamp} = snapshot -> {:ok, snapshot}
          _ -> parse_state(path, stamp, content, previous)
        end

      {:error, reason} ->
        {:error, {:missing_workflow_file, path, reason}}
    end
  end

  defp parse_state(path, stamp, content, previous) do
    with {:ok, workflow} <- Workflow.parse(content),
         {:ok, settings} <- Schema.parse(workflow.config),
         {:ok, tracker, scope} <- Tracker.resolve_settings(settings.tracker) do
      revision = if previous, do: make_ref(), else: {path, stamp}

      {:ok,
       %State{
         path: path,
         stamp: stamp,
         revision: revision,
         workflow: workflow,
         settings: %{settings | tracker: tracker},
         scope: scope
       }}
    end
  end

  defp log_reload_error(path, reason) do
    Logger.error("Failed to reload workflow path=#{path} reason=#{inspect(reason)}; keeping last known good configuration")
  end
end

defmodule SymphonyElixir.AgentRunner do
  @moduledoc """
  Executes a single tracker work item in its workspace with Codex.
  """

  require Logger
  alias SymphonyElixir.{AttemptClaim, Config, ManagedAttempt, PromptBuilder, Tracker, WorkflowStore, Workspace}
  alias SymphonyElixir.Codex.AppServer
  alias SymphonyElixir.Tracker.Issue

  @type worker_host :: String.t() | nil

  @doc false
  @spec continue_with_issue_for_test(Issue.t(), ([String.t()] -> term())) ::
          {:continue, Issue.t()} | {:done, Issue.t()} | {:error, term()}
  def continue_with_issue_for_test(%Issue{} = issue, issue_state_fetcher)
      when is_function(issue_state_fetcher, 1) do
    continue_with_issue?(issue, issue_state_fetcher)
  end

  @spec run(map(), pid() | nil, keyword()) :: :ok | no_return()
  def run(issue, codex_update_recipient \\ nil, opts \\ []) do
    # The orchestrator owns host retries so one worker lifetime never hops machines.
    worker_host = selected_worker_host(Keyword.get(opts, :worker_host), Config.settings!().worker.ssh_hosts)

    Logger.info("Starting agent run for #{issue_context(issue)} worker_host=#{worker_host_for_log(worker_host)}")

    result =
      case Keyword.get(opts, :claim) do
        nil -> run_on_worker_host(issue, codex_update_recipient, opts, worker_host)
        claim -> run_claimed(issue, codex_update_recipient, opts, worker_host, claim)
      end

    case result do
      :ok ->
        :ok

      {:error, reason} ->
        Logger.error("Agent run failed for #{issue_context(issue)}: #{inspect(reason)}")
        raise RuntimeError, "Agent run failed for #{issue_context(issue)}: #{inspect(reason)}"
    end
  end

  defp run_claimed(issue, recipient, opts, host, claim) do
    ManagedAttempt.begin(claim)

    if ManagedAttempt.stopping?() do
      _ = AttemptClaim.release(claim)
      :ok
    else
      path = Workspace.claim_path(issue, host)
      :ok = AttemptClaim.record(claim, "preparing_workspace", host, path)

      case AttemptClaim.workspace(claim, path, host, :prepare) do
        {:ok, workspace} ->
          ManagedAttempt.set_workspace(workspace)

          try do
            :ok = AttemptClaim.record(claim, "workspace_locked", host, workspace.path)
            run_on_worker_host(issue, recipient, opts, host)
          after
            finish_claimed(issue, recipient, claim, workspace)
          end

        {:error, reason} when reason in [:workspace_occupied, :unverified_workspace_scope] ->
          _ = AttemptClaim.release(claim)
          exit({:attempt_blocked, reason})

        {:error, _reason} ->
          exit({:attempt_blocked, :workspace_claim_unconfirmed})
      end
    end
  end

  defp finish_claimed(issue, recipient, claim, workspace) do
    _ = ManagedAttempt.stopping?()
    ManagedAttempt.stop_remaining_ports()
    if ManagedAttempt.context().uncertain, do: exit({:attempt_blocked, :execution_unconfirmed})

    if path = ManagedAttempt.context().ready do
      :ok = AttemptClaim.record(claim, "after_run", workspace.host, path)
      Workspace.run_after_run_hook(path, issue, workspace.host)
    end

    if ManagedAttempt.context().uncertain, do: exit({:attempt_blocked, :hook_exit_unconfirmed})

    disposition = await_disposition(issue, recipient, claim.nonce)
    _ = ManagedAttempt.stopping?()
    removed? = finish_workspace(workspace, disposition)

    with :ok <- AttemptClaim.release_workspace(claim, workspace, removed?),
         :ok <- AttemptClaim.release(claim) do
      :ok
    else
      _ -> exit({:attempt_blocked, :cleanup_unconfirmed})
    end
  end

  defp await_disposition(issue, recipient, nonce) do
    _ = ManagedAttempt.stopping?()

    if ManagedAttempt.context().stop == :shutdown or not is_pid(recipient) do
      :keep
    else
      await_scheduler(issue, recipient, nonce)
    end
  end

  defp await_scheduler(issue, recipient, nonce) do
    monitor = Process.monitor(recipient)
    send(recipient, {:attempt_ready, issue.id, self(), nonce})

    try do
      receive do
        {:finish_worker, ^nonce, action} when action in [:keep, :remove] -> action
        {:DOWN, ^monitor, :process, ^recipient, _reason} -> :keep
        {:EXIT, pid, :shutdown} when is_pid(pid) -> :keep
      end
    after
      Process.demonitor(monitor, [:flush])
    end
  end

  defp finish_workspace(workspace, disposition) do
    cond do
      disposition == :remove ->
        remove_claimed_workspace(workspace)
        true

      ManagedAttempt.context().partial ->
        Workspace.remove_partial(workspace.path, workspace.host)
        if ManagedAttempt.context().uncertain, do: exit({:attempt_blocked, :cleanup_unconfirmed})
        true

      true ->
        false
    end
  end

  defp remove_claimed_workspace(workspace) do
    case Workspace.remove_recorded(workspace.path, workspace.host) do
      {:ok, _} -> :ok
      _ -> exit({:attempt_blocked, :cleanup_unconfirmed})
    end
  end

  @doc false
  @spec cleanup_claimed(AttemptClaim.t(), [{Path.t(), worker_host()}]) :: :ok | no_return()
  def cleanup_claimed(claim, targets) do
    ManagedAttempt.begin(claim)
    Enum.each(targets, fn {path, host} -> cleanup_target(claim, path, host) end)
    :ok = AttemptClaim.release(claim)
  end

  defp cleanup_target(claim, path, host) do
    :ok = AttemptClaim.record(claim, "locating_terminal_workspace", host, path)

    case AttemptClaim.workspace(claim, path, host, :cleanup) do
      :absent ->
        :ok

      {:ok, workspace} ->
        ManagedAttempt.set_workspace(workspace)
        :ok = AttemptClaim.record(claim, "terminal_cleanup", host, workspace.path)
        remove_claimed_workspace(workspace)
        :ok = AttemptClaim.release_workspace(claim, workspace, true)

      {:error, reason} when reason in [:workspace_occupied, :unverified_workspace_scope] ->
        Logger.warning("Terminal workspace retained issue_id=#{claim.id} worker_host=#{host || "local"} reason=#{reason}")

      {:error, _reason} ->
        exit({:attempt_blocked, :cleanup_unconfirmed})
    end
  end

  defp run_on_worker_host(issue, codex_update_recipient, opts, worker_host) do
    Logger.info("Starting worker attempt for #{issue_context(issue)} worker_host=#{worker_host_for_log(worker_host)}")

    case Workspace.create_for_issue(issue, worker_host) do
      {:ok, workspace} ->
        send_worker_runtime_info(codex_update_recipient, issue, worker_host, workspace)

        try do
          with :ok <- Workspace.run_before_run_hook(workspace, issue, worker_host) do
            if ManagedAttempt.stopping?() do
              :ok
            else
              run_codex_turns(workspace, issue, codex_update_recipient, opts, worker_host)
            end
          end
        after
          unless ManagedAttempt.context(), do: Workspace.run_after_run_hook(workspace, issue, worker_host)
        end

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp codex_message_handler(recipient, issue) do
    fn message ->
      send_codex_update(recipient, issue, message)
    end
  end

  defp send_codex_update(recipient, %Issue{id: issue_id}, message)
       when is_binary(issue_id) and is_pid(recipient) do
    send(recipient, {:codex_worker_update, issue_id, message})
    :ok
  end

  defp send_codex_update(_recipient, _issue, _message), do: :ok

  defp send_worker_runtime_info(recipient, %Issue{id: issue_id}, worker_host, workspace)
       when is_binary(issue_id) and is_pid(recipient) and is_binary(workspace) do
    send(
      recipient,
      {:worker_runtime_info, issue_id,
       %{
         worker_host: worker_host,
         workspace_path: workspace
       }}
    )

    :ok
  end

  defp send_worker_runtime_info(_recipient, _issue, _worker_host, _workspace), do: :ok

  defp run_codex_turns(workspace, issue, codex_update_recipient, opts, worker_host) do
    max_turns = Keyword.get(opts, :max_turns, Config.settings!().agent.max_turns)
    issue_state_fetcher = Keyword.get(opts, :issue_state_fetcher, &Tracker.fetch_issues_by_ids/1)

    with {:ok, session} <- AppServer.start_session(workspace, worker_host: worker_host) do
      try do
        do_run_codex_turns(session, workspace, issue, codex_update_recipient, opts, issue_state_fetcher, 1, max_turns)
      after
        AppServer.stop_session(session)
      end
    end
  end

  defp do_run_codex_turns(app_session, workspace, issue, codex_update_recipient, opts, issue_state_fetcher, turn_number, max_turns) do
    prompt = build_turn_prompt(issue, opts, turn_number, max_turns)

    with {:ok, turn_session} <-
           AppServer.run_turn(
             app_session,
             prompt,
             issue,
             on_message: codex_message_handler(codex_update_recipient, issue)
           ) do
      Logger.info("Completed agent run for #{issue_context(issue)} session_id=#{turn_session[:session_id]} workspace=#{workspace} turn=#{turn_number}/#{max_turns}")

      case continue_in_scope(issue, issue_state_fetcher, Keyword.get(opts, :scope)) do
        {:continue, refreshed_issue} when turn_number < max_turns ->
          Logger.info("Continuing agent run for #{issue_context(refreshed_issue)} after normal turn completion turn=#{turn_number}/#{max_turns}")

          do_run_codex_turns(
            app_session,
            workspace,
            refreshed_issue,
            codex_update_recipient,
            opts,
            issue_state_fetcher,
            turn_number + 1,
            max_turns
          )

        {:continue, refreshed_issue} ->
          Logger.info("Reached agent.max_turns for #{issue_context(refreshed_issue)} with issue still active; returning control to orchestrator")

          :ok

        {:done, _refreshed_issue} ->
          :ok

        {:error, reason} ->
          {:error, reason}
      end
    end
  end

  defp continue_in_scope(issue, issue_state_fetcher, nil), do: continue_with_issue?(issue, issue_state_fetcher)

  defp continue_in_scope(issue, issue_state_fetcher, scope) do
    with {:ok, %{scope: ^scope}} <- WorkflowStore.admission(),
         {:ok, result} <- ManagedAttempt.await_task(fn -> continue_with_issue?(issue, issue_state_fetcher) end),
         {:ok, %{scope: ^scope}} <- WorkflowStore.admission() do
      result
    else
      _ -> {:done, issue}
    end
  end

  defp build_turn_prompt(issue, opts, 1, _max_turns), do: PromptBuilder.build_prompt(issue, opts)

  defp build_turn_prompt(_issue, _opts, turn_number, max_turns) do
    """
    Continuation guidance:

    - The previous Codex turn completed normally, but the tracker work item is still in an active state.
    - This is continuation turn ##{turn_number} of #{max_turns} for the current agent run.
    - Resume from the current workspace and workpad state instead of restarting from scratch.
    - The original task instructions and prior turn context are already present in this thread, so do not restate them before acting.
    - Focus on the remaining ticket work and do not end the turn while the issue stays active unless you are truly blocked.
    """
  end

  defp continue_with_issue?(%Issue{id: issue_id} = issue, issue_state_fetcher) when is_binary(issue_id) do
    case issue_state_fetcher.([issue_id]) do
      {:ok, [%Issue{} = refreshed_issue | _]} ->
        if active_issue_state?(refreshed_issue.state) and issue_routable?(refreshed_issue) do
          {:continue, refreshed_issue}
        else
          {:done, refreshed_issue}
        end

      {:ok, []} ->
        {:done, issue}

      {:error, reason} ->
        {:error, {:issue_state_refresh_failed, reason}}
    end
  end

  defp continue_with_issue?(issue, _issue_state_fetcher), do: {:done, issue}

  defp active_issue_state?(state_name) when is_binary(state_name) do
    normalized_state = normalize_issue_state(state_name)

    Config.settings!().tracker.active_states
    |> Enum.any?(fn active_state -> normalize_issue_state(active_state) == normalized_state end)
  end

  defp active_issue_state?(_state_name), do: false

  defp issue_routable?(%Issue{} = issue) do
    Issue.routable?(issue, Config.settings!().tracker.required_labels)
  end

  defp selected_worker_host(nil, []), do: nil

  defp selected_worker_host(preferred_host, configured_hosts) when is_list(configured_hosts) do
    hosts =
      configured_hosts
      |> Enum.map(&String.trim/1)
      |> Enum.reject(&(&1 == ""))
      |> Enum.uniq()

    case preferred_host do
      host when is_binary(host) and host != "" -> host
      _ when hosts == [] -> nil
      _ -> List.first(hosts)
    end
  end

  defp worker_host_for_log(nil), do: "local"
  defp worker_host_for_log(worker_host), do: worker_host

  defp normalize_issue_state(state_name) when is_binary(state_name) do
    state_name
    |> String.trim()
    |> String.downcase()
  end

  defp issue_context(%Issue{id: issue_id, identifier: identifier}) do
    "issue_id=#{issue_id} issue_identifier=#{identifier}"
  end
end

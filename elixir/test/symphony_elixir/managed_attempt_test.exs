defmodule SymphonyElixir.ManagedAttemptTest do
  use SymphonyElixir.TestSupport

  alias SymphonyElixir.{AgentRuntimeSupervisor, AttemptClaim, ManagedAttempt}

  defmodule EmptyGitHubClient do
    def fetch_issues_by_states(_states), do: {:ok, []}
    def fetch_issues_by_ids(_ids), do: {:ok, []}
  end

  setup do
    root = Path.dirname(Workflow.workflow_file_path())
    old_log = Application.get_env(:symphony_elixir, :log_file)
    Application.put_env(:symphony_elixir, :log_file, Path.join(root, "log/symphony.log"))

    on_exit(fn ->
      if old_log do
        Application.put_env(:symphony_elixir, :log_file, old_log)
      else
        Application.delete_env(:symphony_elixir, :log_file)
      end
    end)

    {:ok, root: root}
  end

  test "an unresolved issue reservation excludes another worker host for the same scope", %{root: root} do
    issue = issue("MT-CLAIM")
    assert {:ok, claim} = AttemptClaim.acquire("tracker-a", issue, "worker-a")
    assert AttemptClaim.held?("tracker-a", issue.id)
    assert {:error, :eexist} = AttemptClaim.acquire("tracker-a", issue, "worker-b")
    assert {:error, _} = AttemptClaim.release(%{claim | nonce: "stale"})

    assert :ok = AttemptClaim.record(claim, "stopping", "worker-a", Path.join(root, issue.identifier))
    assert {:ok, other} = AttemptClaim.acquire("tracker-b", issue, "worker-b")
    assert :ok = AttemptClaim.release(other)
    assert :ok = AttemptClaim.release(claim)
    refute AttemptClaim.held?("tracker-a", issue.id)
  end

  test "an unstamped legacy workspace is neither reused nor terminally removed", %{root: root} do
    issue = issue("MT-LEGACY")
    path = Path.join(root, issue.identifier)
    File.mkdir_p!(path)
    File.write!(Path.join(path, "keep"), "existing checkout")
    assert {:ok, claim} = AttemptClaim.acquire("new-scope", issue, nil)
    assert {:error, :unverified_workspace_scope} = AttemptClaim.workspace(claim, path, nil, :prepare)
    assert {:error, :unverified_workspace_scope} = AttemptClaim.workspace(claim, path, nil, :cleanup)
    assert File.read!(Path.join(path, "keep")) == "existing checkout"
    assert :ok = AttemptClaim.release(claim)

    owner = Path.join([root, ".symphony@attempts", issue.identifier, "scope"])
    File.write!(owner, "old-scope")
    assert {:ok, old} = AttemptClaim.acquire("old-scope", issue, nil)
    assert {:ok, workspace} = AttemptClaim.workspace(old, path, nil, :prepare)
    assert workspace.path == path
    assert :ok = AttemptClaim.release_workspace(old, workspace, false)
    assert :ok = AttemptClaim.release(old)
  end

  test "workspace safeguards distinguish absence, contention, and remote symlink rejection", %{root: root} do
    install_ssh_fixture(root)
    issue = issue("MT-PATH-GUARD")
    path = Path.join(root, issue.identifier)
    assert {:ok, owner} = AttemptClaim.acquire("owner-scope", issue, "worker-a")
    assert :absent = AttemptClaim.workspace(owner, path, "worker-a", :cleanup)
    assert {:ok, workspace} = AttemptClaim.workspace(owner, path, "worker-a", :prepare)

    assert {:ok, other} = AttemptClaim.acquire("other-scope", issue, "worker-a")
    assert {:error, :workspace_occupied} = AttemptClaim.workspace(other, path, "worker-a", :prepare)
    assert {:error, {:workspace_claim_not_released, _}} = AttemptClaim.release_workspace(other, workspace, false)
    assert {:ok, nonce} = File.read(Path.join(workspace.lock, "nonce"))
    assert nonce == owner.nonce
    assert :ok = AttemptClaim.release_workspace(owner, workspace, false)
    File.rmdir!(path)

    outside = Path.join(root, "outside")
    File.mkdir!(outside)
    File.write!(Path.join(outside, "keep"), "unrelated")
    File.ln_s!(outside, path)
    assert {:error, {:workspace_claim_unconfirmed, _}} = AttemptClaim.workspace(owner, path, "worker-a", :cleanup)
    assert File.read!(Path.join(outside, "keep")) == "unrelated"
    assert AttemptClaim.held?(owner.scope, issue.id)
  end

  test "a scoped worker waits for the real hook to stop before after_run and terminal cleanup", %{root: root} do
    issue = issue("MT-STOP")
    workspaces = Path.join(root, "workspaces")
    fifo = Path.join(root, "wait")
    trace = Path.join(root, "trace")
    System.cmd("mkfifo", [fifo])

    write_workflow_file!(Workflow.workflow_file_path(),
      tracker_kind: "memory",
      workspace_root: workspaces,
      hook_before_run: "printf 'before\\n' >> '#{trace}'; read ignored < '#{fifo}'",
      hook_after_run: "printf 'after\\n' >> '#{trace}'",
      hook_before_remove: "printf 'remove\\n' >> '#{trace}'"
    )

    assert {:ok, snapshot} = WorkflowStore.admission()
    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    {pid, ref} = start_runner(snapshot, issue, claim)
    assert_receive {:worker_runtime_info, _, %{workspace_path: path}}, 1_000
    assert eventually(fn -> File.read(trace) == {:ok, "before\n"} end)
    send(pid, {:stop_worker, claim.nonce})
    nonce = claim.nonce
    assert_receive {:attempt_ready, _, ^pid, ^nonce}, 2_000
    assert File.read!(trace) == "before\nafter\n"
    assert File.dir?(path)
    assert AttemptClaim.held?(snapshot.scope, issue.id)
    refute_receive {:DOWN, ^ref, :process, ^pid, _}, 2_100
    send(pid, {:finish_worker, nonce, :remove})
    assert_receive {:DOWN, ^ref, :process, ^pid, _}, 2_000
    assert File.read!(trace) == "before\nafter\nremove\n"
    refute File.exists?(path)
    refute AttemptClaim.held?(snapshot.scope, issue.id)
  end

  test "a terminal stop uses the locked remote workspace even when preparation output was delayed", %{root: root} do
    issue = issue("MT-PREPARE-STOP")
    workspaces = Path.join(root, "workspaces")
    path = Path.join(workspaces, issue.identifier)
    marker = Path.join(root, "prepared")
    release = Path.join(root, "release")
    trace = Path.join(root, "trace")

    install_ssh_fixture(root, """
    case "$last" in
      *symphony-workspace*)
        output=$(/bin/sh -c "$last") || exit $?
        touch '#{marker}'
        while [ ! -f '#{release}' ]; do sleep 0.05; done
        printf '%s\\n' "$output"
        exit 0
        ;;
    esac
    """)

    write_workflow_file!(Workflow.workflow_file_path(),
      tracker_kind: "memory",
      workspace_root: workspaces,
      worker_ssh_hosts: ["fixture-host"],
      hook_before_run: "printf 'unexpected\\n' >> '#{trace}'",
      hook_after_run: "printf 'after\\n' >> '#{trace}'",
      hook_before_remove: "printf 'remove\\n' >> '#{trace}'"
    )

    assert {:ok, snapshot} = WorkflowStore.admission()
    assert {:ok, legacy} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    assert {:ok, managed} = AttemptClaim.workspace(legacy, path, nil, :prepare)
    File.mkdir_p!(path)
    assert :ok = AttemptClaim.release_workspace(legacy, managed, false)
    assert :ok = AttemptClaim.release(legacy)

    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, "fixture-host")
    {pid, ref} = start_runner(snapshot, issue, claim)
    assert eventually(fn -> File.exists?(marker) end)
    send(pid, {:stop_worker, claim.nonce})
    File.touch!(release)

    assert_receive {:attempt_ready, _, ^pid, nonce}, 2_000
    assert File.read!(trace) == "after\n"
    send(pid, {:finish_worker, nonce, :remove})
    assert_receive {:DOWN, ^ref, :process, ^pid, _}, 2_000
    refute File.exists?(path)
    assert File.read!(trace) == "after\nremove\n"
  end

  test "confirmed terminal cleanup uses its original workspace when tracker scope changes during after_run", %{root: root} do
    issue = issue("MT-TERMINAL-SCOPE")
    trace = Path.join(root, "trace")
    release = Path.join(root, "release")
    root_a = Path.join(root, "original")
    root_b = Path.join(root, "replacement")
    path = Path.join(root_a, issue.identifier)
    after_run = "printf 'after\\n' >> '#{trace}'; while [ ! -f '#{release}' ]; do sleep 0.05; done"

    write_workflow_file!(Workflow.workflow_file_path(),
      tracker_kind: "memory",
      workspace_root: root_a,
      hook_before_run: "printf 'before\\n' >> '#{trace}'; sleep 10",
      hook_after_run: after_run,
      hook_before_remove: "printf 'remove\\n' >> '#{trace}'"
    )

    assert {:ok, original} = WorkflowStore.admission()
    name = __MODULE__.TerminalScope
    start_runtime(name, "TerminalScope")
    scheduler = Process.whereis(name)
    put_issues_and_refresh(scheduler, [issue])
    assert eventually(fn -> File.read(trace) == {:ok, "before\n"} end)
    put_issues_and_refresh(scheduler, [%{issue | state: "Done"}])
    assert eventually(fn -> File.read(trace) == {:ok, "before\nafter\n"} end)
    assert :sys.get_state(scheduler).running[issue.id].stop == :terminal

    old_client = Application.get_env(:symphony_elixir, :github_client_module)
    Application.put_env(:symphony_elixir, :github_client_module, EmptyGitHubClient)

    on_exit(fn ->
      if old_client do
        Application.put_env(:symphony_elixir, :github_client_module, old_client)
      else
        Application.delete_env(:symphony_elixir, :github_client_module)
      end
    end)

    File.write!(Workflow.workflow_file_path(), """
    ---
    tracker:
      kind: github
      active_states: [open]
      terminal_states: [closed]
      provider:
        repo: fixture/new
        token: fixture-token
    workspace:
      root: #{root_b}
    ---
    """)

    assert {:ok, current} = WorkflowStore.admission()
    assert current.scope != original.scope
    File.touch!(release)
    assert eventually(fn -> not AttemptClaim.held?(original.scope, issue.id) end)
    refute File.exists?(path)
    refute File.exists?(root_b)
    assert File.read!(trace) == "before\nafter\nremove\n"
  end

  test "a reopened issue can dispatch when live terminal cleanup releases its reservation", %{root: root} do
    issue = issue("MT-REOPEN")
    workspaces = Path.join(root, "workspaces")
    path = Path.join(workspaces, issue.identifier)
    marker = Path.join(root, "removing")
    release = Path.join(root, "release")
    started = Path.join(root, "started")

    write_workflow_file!(Workflow.workflow_file_path(),
      tracker_kind: "memory",
      workspace_root: workspaces,
      hook_before_remove: "touch '#{marker}'; while [ ! -f '#{release}' ]; do sleep 0.05; done",
      hook_before_run: "touch '#{started}'; sleep 10"
    )

    assert {:ok, snapshot} = WorkflowStore.admission()
    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    assert {:ok, workspace} = AttemptClaim.workspace(claim, path, nil, :prepare)
    File.mkdir_p!(path)
    assert :ok = AttemptClaim.release_workspace(claim, workspace, false)
    assert :ok = AttemptClaim.release(claim)

    Application.put_env(:symphony_elixir, :memory_tracker_issues, [%{issue | state: "Done"}])
    name = __MODULE__.ReopenedIssue
    start_runtime(name, "ReopenedIssue")
    scheduler = Process.whereis(name)
    assert eventually(fn -> File.exists?(marker) end)
    put_issues_and_refresh(scheduler, [issue])
    assert eventually(fn -> Map.has_key?(:sys.get_state(scheduler).blocked, issue.id) end)

    File.touch!(release)
    assert eventually(fn -> not AttemptClaim.held?(snapshot.scope, issue.id) end)
    put_issues_and_refresh(scheduler, [issue])
    assert eventually(fn -> File.exists?(started) end)
    state = :sys.get_state(scheduler)
    assert Map.has_key?(state.running, issue.id)
    refute Map.has_key?(state.blocked, issue.id)
  end

  test "early terminal cleanup keeps the previous retry workspace and host", %{root: root} do
    issue = issue("MT-PREVIOUS-RETRY")
    previous = Path.join([root, "previous", issue.identifier])
    replacement_root = Path.join(root, "replacement")
    replacement = Path.join(replacement_root, issue.identifier)
    ssh_trace = Path.join(root, "ssh-trace")
    install_ssh_fixture(root, "printf '%s\\n' \"$2\" >> '#{ssh_trace}'")
    write_workflow_file!(Workflow.workflow_file_path(), tracker_kind: "memory", workspace_root: replacement_root)
    assert {:ok, snapshot} = WorkflowStore.admission()

    for workspace_path <- [previous, replacement] do
      assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
      assert {:ok, workspace} = AttemptClaim.workspace(claim, workspace_path, nil, :prepare)
      assert :ok = AttemptClaim.release_workspace(claim, workspace, false)
      assert :ok = AttemptClaim.release(claim)
    end

    File.write!(Path.join(replacement, "keep"), "different checkout")
    name = __MODULE__.EarlyTerminal
    start_runtime(name, "EarlyTerminal")
    scheduler = Process.whereis(name)
    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    nonce = claim.nonce

    {:ok, worker} =
      Task.Supervisor.start_child(SymphonyElixir.TaskSupervisor, fn ->
        receive do
          {:stop_worker, ^nonce} -> :ok = AttemptClaim.release(claim)
        after
          3_000 -> exit(:worker_fixture_timeout)
        end
      end)

    :sys.replace_state(scheduler, fn state ->
      entry = %{
        issue: issue,
        identifier: issue.identifier,
        pid: worker,
        ref: Process.monitor(worker),
        claim: claim,
        scope: snapshot.scope,
        workspace_path: nil,
        worker_host: nil,
        retry_metadata: %{workspace_path: previous, worker_host: "prior-host"},
        started_at: DateTime.utc_now()
      }

      %{state | running: %{issue.id => entry}, claimed: MapSet.new([issue.id])}
    end)

    put_issues_and_refresh(scheduler, [%{issue | state: "Done"}])
    assert eventually(fn -> not File.exists?(previous) and not AttemptClaim.held?(snapshot.scope, issue.id) end)
    assert File.read!(Path.join(replacement, "keep")) == "different checkout"
    assert File.read!(ssh_trace) =~ "prior-host\n"
  end

  test "a failed after_create runs after_run before removing the partial workspace", %{root: root} do
    issue = issue("MT-PARTIAL")
    trace = Path.join(root, "trace")
    workspace = Path.join([root, "workspaces", issue.identifier])

    write_workflow_file!(Workflow.workflow_file_path(),
      tracker_kind: "memory",
      workspace_root: Path.dirname(workspace),
      hook_after_create: "printf 'create\\n' >> '#{trace}'; exit 12",
      hook_after_run: "printf 'after\\n' >> '#{trace}'"
    )

    assert {:ok, snapshot} = WorkflowStore.admission()
    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    {pid, ref} = start_runner(snapshot, issue, claim)

    assert_receive {:attempt_ready, _, ^pid, nonce}, 2_000
    assert nonce == claim.nonce
    assert File.dir?(workspace)
    assert File.read!(trace) == "create\nafter\n"
    send(pid, {:finish_worker, nonce, :keep})
    assert_receive {:DOWN, ^ref, :process, ^pid, {%RuntimeError{}, _}}, 2_000
    refute File.exists?(workspace)
    refute AttemptClaim.held?(snapshot.scope, issue.id)
  end

  test "a stop before preparation releases the reservation without creating a workspace", %{root: root} do
    issue = issue("MT-EARLY-STOP")
    workspace = Path.join([root, "workspaces", issue.identifier])
    write_workflow_file!(Workflow.workflow_file_path(), tracker_kind: "memory", workspace_root: Path.dirname(workspace))
    assert {:ok, snapshot} = WorkflowStore.admission()
    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    send(self(), {:stop_worker, claim.nonce})

    assert :ok = WorkflowStore.with_snapshot(snapshot, fn -> AgentRunner.run(issue, nil, claim: claim) end)
    refute File.exists?(workspace)
    refute AttemptClaim.held?(snapshot.scope, issue.id)
  end

  test "restart protects an orphaned remote issue across hosts and roots and can run another issue", %{root: root} do
    issue = issue("MT-ORPHAN")
    peer = issue("MT-OTHER-WORK")
    trace = Path.join(root, "trace")
    release = Path.join(root, "release")
    offline = Path.join(root, "offline")
    primary = Path.join(root, "primary")
    alternate = Path.join(root, "alternate")
    holder_command = "while [ ! -f '#{release}' ]; do sleep 0.05; done"

    install_ssh_fixture(root, """
    if [ "$2" = worker-a ] && [ -f '#{offline}' ]; then exit 255; fi
    case "$last" in
      *SYMPHONY_TEST_REMOTE_ORPHAN*)
        nohup /bin/sh -c "$last" </dev/null >/dev/null 2>&1 &
        wait "$!"
        exit $?
        ;;
    esac
    """)

    on_exit(fn -> File.touch(release) end)

    write_workflow_file!(Workflow.workflow_file_path(),
      tracker_kind: "memory",
      workspace_root: primary,
      worker_ssh_hosts: ["worker-a", "worker-b"],
      hook_before_run: "printf 'started\\n' >> '#{trace}'; : SYMPHONY_TEST_REMOTE_ORPHAN; #{holder_command}; printf 'exited\\n' >> '#{trace}'"
    )

    assert {:ok, snapshot} = WorkflowStore.admission()
    name = Module.concat(__MODULE__, :OrphanScheduler)
    start_runtime(name, "Orphan")
    original = Process.whereis(name)
    put_issues_and_refresh(original, [issue])

    assert eventually(fn -> File.read(trace) == {:ok, "started\n"} end)
    assert %{pid: worker, worker_host: "worker-a", claim: claim} = :sys.get_state(original).running[issue.id]
    old_path = Path.join(primary, issue.identifier)
    old_nonce = Path.join([primary, ".symphony@attempts", issue.identifier, "running", "nonce"])
    assert File.read!(old_nonce) == claim.nonce

    File.touch!(offline)
    Process.exit(worker, :kill)
    assert eventually(fn -> Map.has_key?(:sys.get_state(original).blocked, issue.id) end)

    alternate_path = Path.join(alternate, issue.identifier)
    alternate_marker = Path.join([alternate, ".symphony@attempts", issue.identifier, "scope"])
    File.mkdir_p!(alternate_path)
    File.mkdir_p!(Path.dirname(alternate_marker))
    File.write!(alternate_marker, snapshot.scope)

    write_workflow_file!(Workflow.workflow_file_path(),
      tracker_kind: "memory",
      workspace_root: alternate,
      worker_ssh_hosts: ["worker-b"],
      hook_before_run: "printf 'peer\\n' >> '#{trace}'; #{holder_command}",
      hook_before_remove: "printf 'remove\\n' >> '#{trace}'"
    )

    Application.put_env(:symphony_elixir, :memory_tracker_issues, [%{issue | state: "Done"}])
    Process.exit(original, :kill)
    restarted = eventually(fn -> replacement(name, original) end)
    assert is_pid(restarted)
    assert %Orchestrator.State{} = :sys.get_state(restarted)
    assert File.dir?(alternate_path)
    assert File.dir?(old_path)

    put_issues_and_refresh(restarted, [issue, peer])
    assert eventually(fn -> File.read(trace) == {:ok, "started\npeer\n"} end)
    state = :sys.get_state(restarted)
    assert %{worker_host: "worker-b"} = state.running[peer.id]
    refute Map.has_key?(state.running, issue.id)
    assert Map.has_key?(state.blocked, issue.id)

    File.touch!(release)
    assert eventually(fn -> File.read(trace) == {:ok, "started\npeer\nexited\n"} end)
    assert AttemptClaim.held?(snapshot.scope, issue.id)
    assert File.read!(old_nonce) == claim.nonce
    assert File.dir?(alternate_path)
  end

  test "remote control uses confirmed results and rejects a missing receipt", %{root: root} do
    issue = issue("MT-REMOTE-GUARD")
    install_ssh_fixture(root)

    assert {:ok, claim} = AttemptClaim.acquire("fixture-scope", issue, "fixture-host")
    assert {:ok, workspace} = AttemptClaim.workspace(claim, Path.join(root, issue.identifier), "fixture-host", :prepare)
    ManagedAttempt.begin(claim)
    ManagedAttempt.set_workspace(workspace)

    assert {:ok, {"proof", 0}} = ManagedAttempt.run("fixture-host", "printf proof", 1_000)
    assert {:ok, {output, 7}} = ManagedAttempt.run("fixture-host", "printf diagnostic >&2; exit 7", 1_000)
    assert output =~ "diagnostic"

    port = Port.open({:spawn_executable, "/bin/true"}, [:exit_status])
    {_command, record} = ManagedAttempt.command("unused")
    ManagedAttempt.track(port, record)
    assert_receive {^port, {:exit_status, 0}}
    assert :ok = ManagedAttempt.stop_remaining_ports()
    assert ManagedAttempt.context().uncertain
    assert AttemptClaim.held?("fixture-scope", issue.id)
    assert {:error, :eexist} = AttemptClaim.acquire("fixture-scope", issue, "another-host")
  end

  test "a managed multiline hook runs only after entering its canonical workspace", %{root: root} do
    issue = issue("MT-WORKSPACE-CWD")
    path = Path.join(root, issue.identifier)
    outside_effect = Path.join(root, "unexpected")
    assert {:ok, claim} = AttemptClaim.acquire("fixture-scope", issue, nil)
    assert {:ok, workspace} = AttemptClaim.workspace(claim, path, nil, :prepare)
    ManagedAttempt.begin(claim)
    ManagedAttempt.set_workspace(workspace)

    assert {:ok, {^path, 0}} = ManagedAttempt.run(nil, "printf '%s' \"$PWD\"", 1_000, workspace: path)
    File.rmdir!(path)
    script = "printf first\n touch '#{outside_effect}'"
    assert {:ok, {_, 69}} = ManagedAttempt.run(nil, script, 1_000, workspace: path)
    refute File.exists?(outside_effect)
    refute ManagedAttempt.context().uncertain
  end

  test "managed App Server startup rejects a sibling that replaced its claimed workspace", %{root: root} do
    issue = issue("MT-APP-CWD")
    path = Path.join(root, issue.identifier)
    sibling = Path.join(root, "sibling")
    unexpected = Path.join(sibling, "unexpected")
    write_workflow_file!(Workflow.workflow_file_path(), tracker_kind: "memory", workspace_root: root, codex_command: "bash -c 'touch #{unexpected}; sleep 0.1; exit 21'")

    assert {:ok, snapshot} = WorkflowStore.admission()
    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    assert {:ok, workspace} = AttemptClaim.workspace(claim, path, nil, :prepare)
    File.rmdir!(path)
    File.mkdir!(sibling)
    File.ln_s!(sibling, path)
    ManagedAttempt.begin(claim)
    ManagedAttempt.set_workspace(workspace)

    assert {:error, {:invalid_workspace_cwd, :claimed_workspace_changed, ^sibling}} = AppServer.start_session(path)
    refute File.exists?(unexpected)
  end

  test "OTP shutdown lets after_run finish before releasing a partial workspace", %{root: root} do
    issue = issue("MT-SHUTDOWN-HOOK")
    trace = Path.join(root, "trace")
    release = Path.join(root, "release")
    path = Path.join(root, issue.identifier)

    after_run = """
    printf 'started\\n' >> '#{trace}'
    while [ ! -f '#{release}' ]; do sleep 0.05; done
    printf 'finished\\n' >> '#{trace}'
    """

    options = [tracker_kind: "memory", workspace_root: root, hook_after_create: "exit 9", hook_after_run: after_run]
    write_workflow_file!(Workflow.workflow_file_path(), options)

    assert {:ok, snapshot} = WorkflowStore.admission()
    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    {pid, ref} = start_runner(snapshot, issue, claim)
    assert eventually(fn -> File.read(trace) == {:ok, "started\n"} end)
    shutdown = Task.async(fn -> Task.Supervisor.terminate_child(SymphonyElixir.TaskSupervisor, pid) end)
    refute_receive {:DOWN, ^ref, :process, ^pid, _}, 400
    assert AttemptClaim.held?(snapshot.scope, issue.id)
    File.touch!(release)

    assert :ok = Task.await(shutdown, 3_500)
    assert File.read!(trace) == "started\nfinished\n"
    refute File.exists?(path)
    refute AttemptClaim.held?(snapshot.scope, issue.id)
  end

  test "remote exit receipts allow login banners and reject duplicate receipt records", %{root: root} do
    issue = issue("MT-SSH-RECEIPT")
    duplicate = Path.join(root, "duplicate")

    install_ssh_fixture(root, """
    case "$last" in
      *'ticks<55'*)
        printf 'SSH login banner\\n'
        receipt=$(/bin/sh -c "$last") || exit $?
        printf '%s\\n' "$receipt"
        if [ -f '#{duplicate}' ]; then printf '%s\\n' "$receipt"; fi
        exit 0
        ;;
    esac
    """)

    assert {:ok, claim} = AttemptClaim.acquire("fixture-scope", issue, "fixture-host")
    assert {:ok, workspace} = AttemptClaim.workspace(claim, Path.join(root, issue.identifier), "fixture-host", :prepare)
    ManagedAttempt.begin(claim)
    ManagedAttempt.set_workspace(workspace)
    assert {:ok, {"ready", 0}} = ManagedAttempt.run("fixture-host", "printf ready", 1_000)
    File.touch!(duplicate)
    assert {:error, :execution_unconfirmed} = ManagedAttempt.run("fixture-host", "printf ready", 1_000)
    assert AttemptClaim.held?("fixture-scope", issue.id)
  end

  test "a stop interrupts a blocked host tool and proves App Server exit", %{root: root} do
    issue = issue("MT-BLOCKED-TOOL")
    path = Path.join(root, issue.identifier)
    fixture = Path.join(root, "fake-codex")
    write_app_server_fixture(fixture)
    write_workflow_file!(Workflow.workflow_file_path(), tracker_kind: "memory", workspace_root: root, codex_command: fixture)

    assert {:ok, snapshot} = WorkflowStore.admission()
    assert {:ok, claim} = AttemptClaim.acquire(snapshot.scope, issue, nil)
    assert {:ok, workspace} = AttemptClaim.workspace(claim, path, nil, :prepare)
    owner = self()

    runner =
      Task.async(fn ->
        WorkflowStore.with_snapshot(snapshot, fn ->
          ManagedAttempt.begin(claim)
          ManagedAttempt.set_workspace(workspace)

          executor = fn _, _ ->
            send(owner, {:blocked_tool, self(), WorkflowStore.bound_snapshot().scope})

            receive do
              :finish_tool -> %{"success" => true}
            end
          end

          result = AppServer.run(path, "Run tool fixture", issue, tool_executor: executor)
          {result, ManagedAttempt.context().uncertain}
        end)
      end)

    assert_receive {:blocked_tool, tool, scope}, 2_000
    assert scope == snapshot.scope
    tool_ref = Process.monitor(tool)
    send(runner.pid, {:stop_worker, claim.nonce})
    assert_receive {:DOWN, ^tool_ref, :process, ^tool, :killed}, 2_000
    assert {{:error, :attempt_cancelled}, false} = Task.await(runner, 3_500)
    assert :ok = AttemptClaim.release_workspace(claim, workspace, false)
    assert :ok = AttemptClaim.release(claim)
  end

  test "managed host operations handle completion, prior stops, shutdown and task loss" do
    issue = issue("MT-HOST-TASK")
    assert {:ok, claim} = AttemptClaim.acquire("fixture-scope", issue, nil)
    ManagedAttempt.begin(claim)
    assert {:ok, :complete} = ManagedAttempt.await_task(fn -> :complete end)
    send(self(), {:stop_worker, claim.nonce})
    assert {:error, :attempt_cancelled} = ManagedAttempt.await_task(fn -> flunk("unexpected host operation") end)

    owner = self()

    for mode <- [:shutdown, :tool_crash] do
      {runner, ref} =
        spawn_monitor(fn ->
          ManagedAttempt.begin(claim)

          result =
            ManagedAttempt.await_task(fn ->
              send(owner, {:operation_pending, self()})

              receive do
                :finish -> :complete
              end
            end)

          send(owner, {:operation_result, result})
        end)

      assert_receive {:operation_pending, tool}, 1_000

      case mode do
        :shutdown ->
          Process.exit(runner, :shutdown)
          assert_receive {:operation_result, {:error, :attempt_cancelled}}, 1_000
          assert_receive {:DOWN, ^ref, :process, ^runner, :normal}, 1_000

        :tool_crash ->
          Process.exit(tool, :kill)
          assert_receive {:DOWN, ^ref, :process, ^runner, :killed}, 1_000
      end
    end
  end

  defp write_app_server_fixture(path) do
    File.write!(path, ~S"""
    #!/bin/sh
    while IFS= read -r line; do
      case "$line" in
        *'"method":"initialize"'*) printf '%s\n' '{"id":1,"result":{}}' ;;
        *'"method":"thread/start"'*) printf '%s\n' '{"id":2,"result":{"thread":{"id":"thread"}}}' ;;
        *'"method":"turn/start"'*)
          printf '%s\n' '{"id":3,"result":{"turn":{"id":"turn"}}}'
          printf '%s\n' '{"id":10,"method":"item/tool/call","params":{"tool":"fixture","arguments":{}}}'
          ;;
      esac
    done
    """)

    File.chmod!(path, 0o700)
  end

  test "a timed-out operation confirms its group exited before returning", %{root: root} do
    issue = issue("MT-DEADLINE")
    assert {:ok, claim} = AttemptClaim.acquire("fixture-scope", issue, nil)
    assert {:ok, workspace} = AttemptClaim.workspace(claim, Path.join(root, issue.identifier), nil, :prepare)
    ManagedAttempt.begin(claim)
    ManagedAttempt.set_workspace(workspace)

    assert {:error, :command_timeout} = ManagedAttempt.run(nil, "sleep 10", 100)
    refute ManagedAttempt.context().uncertain
    assert :ok = AttemptClaim.release_workspace(claim, workspace, false)
    assert :ok = AttemptClaim.release(claim)
  end

  test "invalid transport output and control deadlines fail closed", %{root: root} do
    install_ssh_fixture(root, "printf 'unrecognized response\\n'; exit 0")
    issue = issue("MT-CONTROL")
    assert {:ok, claim} = AttemptClaim.acquire("fixture-scope", issue, "fixture-host")

    assert {:error, :invalid_workspace_claim} =
             AttemptClaim.workspace(claim, Path.join(root, issue.identifier), "fixture-host", :prepare)

    assert {:error, :control_timeout} = AttemptClaim.control(nil, "sleep 0.2", 10)
    assert AttemptClaim.held?("fixture-scope", issue.id)
  end

  test "an interrupted control task has no successful result", %{root: root} do
    marker = Path.join(root, "start")
    recipient = self()

    caller =
      spawn(fn ->
        Process.flag(:trap_exit, true)
        result = AttemptClaim.control(nil, "touch '#{marker}'; sleep 2", 3_000)
        send(recipient, {:control_result, result})
      end)

    assert eventually(fn -> File.exists?(marker) end)
    assert {:links, [control]} = Process.info(caller, :links)
    Process.exit(control, :kill)
    assert_receive {:control_result, {:error, :killed}}, 1_000
  end

  test "missing Bash reports an error before running a managed command", %{root: root} do
    old_path = System.get_env("PATH")
    on_exit(fn -> restore_env("PATH", old_path) end)
    System.put_env("PATH", root)

    assert {:error, :bash_not_found} = ManagedAttempt.run(nil, "printf unexpected", 1_000)
    assert {:error, _} = AttemptClaim.control(nil, "printf unexpected")
  end

  defp start_runner(snapshot, issue, claim) do
    parent = self()

    {:ok, pid} =
      Task.Supervisor.start_child(SymphonyElixir.TaskSupervisor, fn ->
        WorkflowStore.with_snapshot(snapshot, fn -> AgentRunner.run(issue, parent, claim: claim) end)
      end)

    {pid, Process.monitor(pid)}
  end

  defp install_ssh_fixture(root, before_exec \\ "") do
    previous_path = System.get_env("PATH")
    ssh = Path.join(root, "ssh")
    File.write!(ssh, "#!/bin/sh\nfor argument do last=$argument; done\n#{before_exec}\nexec /bin/sh -c \"$last\"\n")
    File.chmod!(ssh, 0o700)
    System.put_env("PATH", root <> ":" <> previous_path)
    on_exit(fn -> restore_env("PATH", previous_path) end)
  end

  defp start_runtime(name, suffix) do
    start_supervised!({AgentRuntimeSupervisor, name: Module.concat(__MODULE__, suffix <> "Runtime"), orchestrator_name: name, task_supervisor_name: Module.concat(__MODULE__, suffix <> "Tasks")})
  end

  defp put_issues_and_refresh(pid, issues) do
    Application.put_env(:symphony_elixir, :memory_tracker_issues, issues)
    send(pid, :tick)
  end

  defp replacement(name, previous) do
    case Process.whereis(name) do
      pid when is_pid(pid) and pid != previous -> pid
      _ -> false
    end
  end

  defp issue(identifier) do
    %Issue{
      id: identifier,
      identifier: identifier,
      title: "Controlled local attempt",
      state: "In Progress",
      dispatchable: true
    }
  end

  defp eventually(fun, attempts \\ 200)
  defp eventually(_fun, 0), do: false

  defp eventually(fun, attempts) do
    if result = fun.() do
      result
    else
      Process.sleep(10)
      eventually(fun, attempts - 1)
    end
  end
end

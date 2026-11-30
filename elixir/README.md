# Symphony Elixir

This directory contains the current Elixir/OTP implementation of Symphony, based on
[`SPEC.md`](../SPEC.md) at the repository root.

> [!WARNING]
> Symphony Elixir is prototype software intended for evaluation only and is presented as-is.
> We recommend implementing your own hardened version based on `SPEC.md`.

## Screenshot

![Symphony Elixir screenshot](../.github/media/elixir-screenshot.png)

## How it works

1. Polls the configured tracker for candidate work (included adapters: Linear, GitHub Issues, Jira
   Cloud, Asana, and GitLab)
2. Creates a workspace per issue
3. Launches Codex in [App Server mode](https://developers.openai.com/codex/app-server/) inside the
   workspace
4. Sends a workflow prompt to Codex
5. Keeps Codex working on the issue until the work is done

During app-server sessions, the selected tracker adapter may advertise provider-native tools. The
Linear serves `linear_graphql`, GitHub Issues serves `github_api`, Jira Cloud serves
`jira_rest`, Asana serves `asana_api`, and GitLab serves `gitlab_api`. Symphony executes those
tools with configured host-side auth and removes declared tracker-token environment variables from
the Codex child, so the agent does not need a second tracker login.

If a claimed issue moves to a terminal state (`Done`, `Closed`, `Cancelled`, or `Duplicate`),
Symphony stops the active agent for that issue and cleans up matching workspaces.

If Codex reports that operator input, approval, or MCP elicitation is required, Symphony keeps the
issue claimed and exposes it as blocked in the runtime state, JSON API, and dashboard. Blocked
entries are in memory only; restarting the orchestrator clears that blocked map, so any still-active
tracker issue can become a dispatch candidate again after restart.

## How to use it

1. Make sure your codebase is set up to work well with agents: see
   [Harness engineering](https://openai.com/index/harness-engineering/).
2. Get a new personal token in Linear via Settings → Security & access → Personal API keys, and
   set it as the `LINEAR_API_KEY` environment variable.
3. Copy this directory's `WORKFLOW.md` to your repo.
4. Optionally copy the `commit`, `push`, `pull`, `land`, and `linear` skills to your repo.
   - The `linear` skill expects Symphony's `linear_graphql` app-server tool for raw Linear GraphQL
     operations such as comment editing or upload flows.
5. Customize the copied `WORKFLOW.md` file for your project.
   - To get your project's slug, right-click the project and copy its URL. The slug is part of the
     URL.
   - When creating a workflow based on this repo, note that it depends on non-standard Linear
     issue statuses: "Rework", "Human Review", and "Merging". You can customize them in
     Team Settings → Workflow in Linear.
6. Follow the instructions below to install the required runtime dependencies and start the service.

## Prerequisites

We recommend using [mise](https://mise.jdx.dev/) to manage Elixir/Erlang versions.

```bash
mise install
mise exec -- elixir --version
```

## Run

```bash
git clone https://github.com/openai/symphony
cd symphony/elixir
mise trust
mise install
mise exec -- mix setup
mise exec -- mix build
mise exec -- ./bin/symphony ./WORKFLOW.md
```

## Burrito releases

Symphony ships self-contained executables built with
[Burrito](https://github.com/burrito-elixir/burrito). They embed Erlang/OTP, Elixir, and Symphony,
but still expect `codex`, `git`, and the selected tracker credentials on the target machine.

Supported release targets:

- `macos_arm64`
- `macos_x86_64`
- `linux_arm64`
- `linux_x86_64`

`v*` tags publish all four targets with checksums. A manual workflow run builds the same
artifacts without creating a release.

The `burrito-nightly` workflow builds each push to `main`, with no scheduled rebuilds.
After all four platform smoke tests pass, it updates the rolling
[`nightly` prerelease](https://github.com/openai/symphony/releases/tag/nightly),
including binaries and checksums. Nightly binaries use a `-nightly` version suffix;
the release notes identify the source commit. Stable releases remain unchanged.

After downloading the executable for your platform from a release:

```bash
chmod +x ./symphony-v0.0.1-macos_arm64
./symphony-v0.0.1-macos_arm64 ./WORKFLOW.md
```

## Configuration

Pass a custom workflow file path to `./bin/symphony` when starting the service:

```bash
./bin/symphony /path/to/custom/WORKFLOW.md
```

If no path is passed, Symphony defaults to `./WORKFLOW.md`.

Optional flags:

- `--logs-root` tells Symphony to write logs under a different directory (default: `./log`)
- `--port` also starts the Phoenix observability service (default: disabled)

The `WORKFLOW.md` file uses YAML front matter for configuration, plus a Markdown body used as the
Codex session prompt.

Minimal example:

```md
---
tracker:
  kind: linear
  provider:
    project_slug: "..."
workspace:
  root: ~/code/workspaces
hooks:
  after_create: |
    git clone git@github.com:your-org/your-repo.git .
agent:
  max_concurrent_agents: 10
  max_turns: 20
codex:
  command: codex app-server
---

You are working on an issue from the configured tracker {{ issue.identifier }}.

Title: {{ issue.title }} Body: {{ issue.description }}
```

Notes:

- If a value is missing, defaults are used.
- `tracker.kind` selects an adapter. Adapter-owned endpoint, scope, and auth settings belong under
  `tracker.provider`; the current Linear adapter still accepts the older flat `endpoint`,
  `api_key`, `project_slug`, and `assignee` aliases for compatibility.
- `tracker.required_labels` is optional. When set, an issue must have every
  configured label to dispatch or continue running. Label matching ignores
  case and surrounding whitespace. A blank configured label matches no issue.
- Safer Codex defaults are used when policy fields are omitted:
  - `codex.approval_policy` defaults to `{"reject":{"sandbox_approval":true,"rules":true,"mcp_elicitations":true}}`
  - `codex.thread_sandbox` defaults to `workspace-write`
  - `codex.turn_sandbox_policy` defaults to a `workspaceWrite` policy rooted at the current issue workspace
- `codex.turn_timeout_ms` is the maximum silence interval while a turn is streaming. Each
  app-server update resets it; it is not a total turn runtime cap.
- Supported `codex.approval_policy` values depend on the targeted Codex app-server version. In the current local Codex schema, string values include `untrusted`, `on-failure`, `on-request`, and `never`, and object-form `reject` is also supported.
- Supported `codex.thread_sandbox` values: `read-only`, `workspace-write`, `danger-full-access`.
- When `codex.turn_sandbox_policy` is set explicitly, Symphony passes the map through to Codex
  unchanged. Compatibility then depends on the targeted Codex app-server version rather than local
  Symphony validation.
- Workflows that run package managers or other commands that resolve external hosts should set
  `networkAccess: true` in `codex.turn_sandbox_policy`; otherwise DNS/network access may be denied
  by the Codex turn sandbox.
- `agent.max_turns` caps how many back-to-back Codex turns Symphony will run in a single agent
  invocation when a turn completes normally but the issue is still in an active state. Default: `20`.
- If the Markdown body is blank, Symphony uses a default prompt template that includes the issue
  identifier, title, and body.
- Use `hooks.after_create` to bootstrap a fresh workspace. For a Git-backed repo, you can run
  `git clone ... .` there, along with any other setup commands you need.
- If a hook needs `mise exec` inside a freshly cloned workspace, trust the repo config and fetch
  the project dependencies in `hooks.after_create` before invoking `mise` later from other hooks.
- For the Linear adapter, `tracker.provider.api_key` reads from `LINEAR_API_KEY` when unset or
  when value is `$LINEAR_API_KEY`. The legacy flat `tracker.api_key` alias behaves the same way.
- Do not put a literal tracker token in a repo-owned `WORKFLOW.md` if Codex can read that
  workspace. Use `$VAR`/host-side secret references so Symphony can keep the token out of the
  child environment.
- For path values, `~` is expanded to the home directory.
- For env-backed path values, use `$VAR`. `workspace.root` resolves `$VAR` before path handling,
  while `codex.command` stays a shell command string and any `$VAR` expansion there happens in the
  launched shell.

```yaml
tracker:
  provider:
    api_key: $LINEAR_API_KEY
workspace:
  root: $SYMPHONY_WORKSPACE_ROOT
hooks:
  after_create: |
    git clone --depth 1 "$SOURCE_REPO_URL" .
codex:
  command: "$CODEX_BIN --config 'model=\"gpt-5.5\"' app-server"
```

- If `WORKFLOW.md` is missing or has invalid YAML at startup, Symphony does not boot.
- If a later reload fails, Symphony keeps running with the last known good workflow and logs the
  reload error until the file is fixed.
- `server.port` or CLI `--port` enables the optional Phoenix LiveView dashboard and JSON API at
  `/`, `/api/v1/state`, `/api/v1/<issue_identifier>`, and `/api/v1/refresh`.

### Linear adapter profile

- Config: use `tracker.kind: linear` with `tracker.provider.endpoint` (default
  `https://api.linear.app/graphql`), `api_key` (defaults to `LINEAR_API_KEY` and accepts
  `$VAR`), required `project_slug`, and optional `assignee` (a Linear user ID or `me`,
  defaulting to `LINEAR_ASSIGNEE`).
  The legacy flat `tracker.endpoint`, `api_key`, `project_slug`, and `assignee` aliases remain
  supported. `required_labels`, `active_states`, and `terminal_states` stay under `tracker`.
- Scope and paging: candidate reads filter the configured project slug and requested state names,
  following Linear pages of 50. ID refreshes are also project-scoped and batch up to 50 IDs. Empty
  state/ID lists return `{:ok, []}` without a Linear request.
- Identity and normalization: `issue.id` is the Linear issue ID and `issue.native_ref` is currently
  `nil`. Records missing a nonblank ID, identifier, title, or state are dropped from candidate
  pages and fail ID refreshes. State keeps Linear's spelling; integer priorities are preserved and
  other priority values become `nil`; RFC 3339 timestamps are parsed and unusable timestamps become
  `nil`. Labels are trimmed, lowercased, deduplicated, and blanks are dropped; blockers come from
  inverse `blocks` relations.
- Dispatchability: the adapter marks an issue dispatchable only when optional assignee routing
  matches and a `Todo` issue has no non-terminal blocker. The generic scheduler then applies
  active/terminal states, required labels, claims, retries, and concurrency.
- Tool: the Linear adapter advertises `linear_graphql`, accepting either a raw query string or an
  object with nonblank `query` and optional object `variables`. Symphony executes it host-side
  with the session-bound endpoint/token and strips declared token environment variables from the
  Codex child. `project_slug` scopes scheduler reads, not raw tool calls; the tool can access
  whatever the configured Linear token can access.
- Responsibility and errors: `linear_graphql` adds no idempotency key, retry, scope guard, or
  rate-limit policy, so workflows own idempotent mutations and handling provider errors. Read/config
  failures use `{:error, :missing_linear_api_token}`, `{:error, :missing_linear_project_slug}`,
  `{:error, :invalid_linear_endpoint}`, `{:error, :invalid_linear_assignee}`,
  `{:error, :missing_linear_viewer_identity}`, `{:error, {:linear_api_status, status}}`,
  `{:error, {:linear_api_request, reason}}`, `{:error, {:linear_graphql_errors, errors}}`,
  `{:error, :linear_unknown_payload}`, or `{:error, :linear_missing_end_cursor}`. Tool results
  are maps with `"success"`, JSON-string `"output"`, and text `"contentItems"`; invalid
  arguments, missing auth, and transport failures return `"success" => false` with
  `{"error": {"message": ...}}`, while top-level GraphQL errors preserve the response body with
  `"success" => false`.
  For portable reporting use `missing_tracker_secret` for the missing token and
  `invalid_tracker_config` for project, endpoint, assignee or viewer identity errors. Map request
  failures to `tracker_request`, non-200 responses to `tracker_status` or `tracker_rate_limited`
  for 429, GraphQL or unknown payload errors to `tracker_response`, and a missing cursor to
  `tracker_pagination`. Include the provider error, request reason or status in the message.

### GitHub Issues adapter

- Use `tracker.kind: github`. Under `tracker.provider`, set `repo` in `owner/repo` form or use
  `GITHUB_REPO`. Set `token` or use `GITHUB_TOKEN`. Both fields accept `$VAR`. The HTTPS
  `api_url` defaults to `https://api.github.com`. Set `tracker.active_states` to `[open]` and
  `tracker.terminal_states` to `[closed]` for standard issue routing.
- The repository issue number becomes the string `issue.id`, with `GH-<number>` as the
  identifier. `native_ref` retains `id`, `node_id`, `number` and `repo` when present. Body,
  HTML URL and assignee login populate optional fields. The adapter marks pull requests
  as undispatchable and uses an empty blocker list.
- Polling requests 100 records per page through the first short page. ID refreshes request
  one issue number at a time and omit `404` results.
- The credential environment filter removes `GITHUB_TOKEN`, `GH_TOKEN`,
  `GITHUB_ENTERPRISE_TOKEN`, `GH_ENTERPRISE_TOKEN` and custom token references.
- Settings errors include `invalid_github_api_url`, `missing_github_repo`, `invalid_github_repo`,
  `missing_github_token`, `missing_github_active_states`, `missing_github_terminal_states` and
  `invalid_github_states`. An unexpected response returns `github_unknown_payload`, and an
  unusable lookup ID returns `invalid_github_issue_id`.

### Jira Cloud adapter

- Use `tracker.kind: jira` with `tracker.provider.base_url`, `email`, `api_token` and
  `project_key`. All accept `$VAR`. The corresponding defaults are `JIRA_BASE_URL`,
  `JIRA_EMAIL`, `JIRA_API_TOKEN` and no project default. Set explicit Jira-native
  `tracker.active_states` and `tracker.terminal_states`.
- Jira's immutable ID and issue key become `issue.id` and `issue.identifier`. `native_ref` is
  `nil`. The adapter extracts description text from Atlassian Document Format where present,
  uses the assignee account ID and maps inward `Blocks` links to `blocked_by`. The `new`
  status category waits for blockers to reach configured terminal states. With a missing status
  category, `Todo` and `To Do` use that same rule.
- Candidate JQL filters the configured project and requested statuses, with up to 100 records
  per page and continuation tokens. ID refreshes request batches of up to 100 immutable IDs
  and recheck each result's project.
- The service uses Basic auth and removes `JIRA_API_TOKEN` and custom token references from
  the worker environment.
- Settings errors include `invalid_jira_base_url`, `missing_jira_email`, `missing_jira_api_token`,
  `missing_jira_project_key`, `missing_jira_active_states`, `missing_jira_terminal_states` and
  `invalid_jira_states`. Response errors include `jira_unknown_payload` and
  `jira_missing_next_page_token`.

### Asana adapter

- Use `tracker.kind: asana` with required `tracker.provider.project_gid`, which accepts `$VAR`. HTTPS `endpoint`
  defaults to `https://app.asana.com/api/1.0` and `api_key` accepts `$VAR` or defaults to
  `ASANA_PAT`. Set `tracker.active_states` and `tracker.terminal_states` to project section names.
- The task GID becomes `issue.id`, with `ASANA-<gid>` as the identifier. `native_ref` carries
  `task_gid`, `project_gid` and the optional `section_gid`. The selected project's section
  supplies the state. The adapter uses notes, permalink, assignee GID and tags where present.
  Incomplete tasks outside the `section` resource subtype are dispatchable.
- Task pages request 100 records and follow the returned offset. ID refreshes request each GID
  individually and omit deleted and out-of-project tasks. The adapter uses an empty blocker list.
- The credential environment filter removes `ASANA_PAT` and custom token references.
- Settings errors include `invalid_asana_endpoint`, `missing_asana_api_key`,
  `missing_asana_project_gid`, `missing_asana_active_states`, `missing_asana_terminal_states`
  and `invalid_asana_states`. Response errors include `asana_unknown_payload` and
  `asana_missing_next_page_offset`.

### GitLab adapter

- Use `tracker.kind: gitlab` with `tracker.provider.project_path` or `GITLAB_PROJECT_PATH`.
  Set `api_key` or `GITLAB_PAT`. Both fields accept `$VAR`. HTTPS `api_url` defaults to
  `https://gitlab.com/api/v4`. Use `[opened]` and `[closed]` for the state lists.
- The project's IID becomes the string `issue.id`, with `GL-<iid>` as the identifier.
  `native_ref` retains available `id`, `iid`, `project_id`, `project_path` and `references`.
  All normalized issues are dispatchable. Optional data includes description, web URL and the
  primary assignee's ID or username. The adapter uses an empty blocker list.
- Project issue reads request 100 records per page through the first short page. ID refreshes
  request one IID at a time and omit `404` results.
- The credential environment filter removes `GITLAB_PAT`, `GITLAB_ACCESS_TOKEN`,
  `GITLAB_TOKEN`, `OAUTH_TOKEN` and custom token references.
- Settings errors include `invalid_gitlab_api_url`, `missing_gitlab_project_path`,
  `invalid_gitlab_project_path`, `missing_gitlab_api_key`, `missing_gitlab_active_states`,
  `missing_gitlab_terminal_states` and `invalid_gitlab_states`. An unexpected response returns
  `gitlab_unknown_payload`, and an unusable lookup ID returns `invalid_gitlab_issue_id`.

### In-memory adapter

`tracker.kind: memory` reads a list of normalized issues supplied by the host application
under the `memory_tracker_issues` application setting, which defaults to `[]`. The adapter
keeps `Issue` structs and filters by state or ID. It uses the supplied identity, state,
routing flag and native reference. Default active states are `Todo` and `In Progress`.
Default terminal states are `Closed`, `Cancelled`, `Canceled`, `Duplicate` and `Done`.
The adapter requires no provider configuration, authentication or pagination and advertises
no provider tools.

### REST tracker tool contracts

The options object requires `method` and `path`, and permits the optional object shown below
and a JSON `body`. The advertised schemas disallow additional properties. The service sends
requests with session-bound credentials and can read or mutate any resource that the credential
and API path allow. Project and repository selectors scope scheduler reads.

| Tool | Methods | API-relative `path` | Optional object |
| --- | --- | --- | --- |
| `github_api` | `GET`, `POST`, `PATCH`, `PUT`, `DELETE` | Path beginning with `/` | `params` |
| `jira_rest` | `GET`, `POST`, `PUT`, `DELETE` | Path beginning with `/rest/api/3/` | `query` |
| `asana_api` | `GET`, `POST`, `PUT`, `DELETE` | Path beginning with `/` | `query` |
| `gitlab_api` | `GET`, `POST`, `PUT`, `DELETE` | Path beginning with `/` | `query` |

Each REST tool emits `success`, JSON-string `output` and text `contentItems`. HTTP results put
`status` and `body` in `output` and set `success` for 2xx. Invalid arguments, missing settings,
and transport failures set `success` to `false` and return an `error.message` with the reason
when available. Jira, Asana, GitHub and GitLab HTTP requests use a 30-second connection timeout.

### Normalization and portable errors

The REST adapters preserve the provider's state spelling, use `nil` priority and parse valid RFC
3339 timestamps. They trim and lowercase labels or tags, drop blank or unusable entries and
remove duplicates. Missing optional scalars use `nil` and missing labels use `[]`. Candidate
lists omit malformed issues. Malformed in-scope issues during ID refresh cause a provider
payload error. The scheduler applies `tracker.required_labels` in addition to adapter routing.

| Native read or configuration error | Portable category and message |
| --- | --- |
| Required token missing, such as `missing_github_token` or `missing_gitlab_api_key` | `missing_tracker_secret`, identify the credential setting |
| Other `missing_*` and `invalid_*` configuration errors listed above | `invalid_tracker_config`, identify the invalid or absent field |
| `{:*_api_request, reason}` for each REST provider | `tracker_request`, include the provider and transport reason |
| `{:*_api_status, 429}` | `tracker_rate_limited`, include the provider and HTTP status |
| `{:*_api_status, status}` for other statuses | `tracker_status`, include the provider and HTTP status, with 401 and 403 identifying authentication or authorization failures |
| `*_unknown_payload` and invalid lookup ID or method errors | `tracker_response`, identify the unusable response, ID or method |
| `jira_missing_next_page_token` and `asana_missing_next_page_offset` | `tracker_pagination`, identify the missing continuation marker |

### Reload and process recovery

Each dispatch checks an effective workflow revision before querying and again before starting
a worker. Invalid changes keep the last effective configuration for reconciliation. A pending
retry pauses at its current attempt. A Tracker scope change retires old claims and leaves the
old checkout intact. Invalid individual per-state limits are skipped. A nonpositive
`codex.stall_timeout_ms` disables stall detection. Codex diagnostics remain on the host's
stderr for both local and SSH sessions.

The service reserves the issue under `managed-issue-claims/` beside its effective log file.
The per-workspace lock and scope record live under `.symphony@attempts/<workspace-key>/`
on the actual worker host. When moving the service or its effective log directory, stop it and
move its unresolved issue records with the service data before starting it again.

An unconfirmed stop leaves both records in place and shows the reason in scheduler status or
logs. Stop the service and verify the recorded scope, issue, hostname, canonical workspace,
and nonce before clearing any of these records. Confirm that the controlled process group
has exited on the original host and check which hooks ran. Preserve the record if the host
or hook outcome remains uncertain. Late receipts help confirm the original execution.
An interrupted setup can also leave a lock without a nonce and requires the same verification.
The per-command `.started` record identifies the process group and nonce. Its corresponding
`.done` record confirms exit. Check the execution identity and original host because the OS can
reuse process group IDs.
Host-side tool calls run in a task that can stop with its worker. A provider can still apply an
HTTP write it received before cancellation. Workflow instructions own mutation idempotency.

Existing workspace directories whose scope cannot be verified are retained. To adopt one,
stop the service and verify its original tracker scope from previous configuration or execution
records. Confirm the actual host and canonical path, that no process is using it, and that
there is no unresolved claim. Record the verified scope in the `scope` file under that
workspace's control directory. Obtain the scope from `WorkflowStore.admission/0` using the
verified workflow on the service host, and report only the snapshot's `scope` field. Store
the file alongside the workspace lock with service-owner permissions. A separate
`workspace.root` gives a new tracker scope an independent location.

## Web dashboard

The observability UI now runs on a minimal Phoenix stack:

- LiveView for the dashboard at `/`
- JSON API for operational debugging under `/api/v1/*`
- Bandit as the HTTP server
- Phoenix dependency static assets for the LiveView client bootstrap
- Tracker issue identifiers link to the tracker-provided URL when it uses `http` or `https`

## Project Layout

- `lib/`: application code and Mix tasks
- `test/`: ExUnit coverage for runtime behavior
- `WORKFLOW.md`: in-repo workflow contract used by local runs
- `../.codex/`: repository-local Codex skills and setup helpers

## Testing

```bash
make all
```

Run the real external end-to-end test only when you want Symphony to create disposable Linear
resources and launch a real `codex app-server` session:

```bash
cd elixir
export LINEAR_API_KEY=...
make e2e
```

Optional environment variables:

- `SYMPHONY_LIVE_LINEAR_TEAM_KEY` defaults to `SYME2E`
- `SYMPHONY_LIVE_SSH_WORKER_HOSTS` uses those SSH hosts when set, as a comma-separated list

`make e2e` runs two live scenarios:
- one with a local worker
- one with SSH workers

If `SYMPHONY_LIVE_SSH_WORKER_HOSTS` is unset, the SSH scenario uses `docker compose` to start two
disposable SSH workers on `localhost:<port>`. The live test generates a temporary SSH keypair,
mounts the host `~/.codex/auth.json` into each worker, verifies that Symphony can talk to them
over real SSH, then runs the same orchestration flow against those worker addresses. This keeps
the transport representative without depending on long-lived external machines.

Set `SYMPHONY_LIVE_SSH_WORKER_HOSTS` if you want `make e2e` to target real SSH hosts instead.

The live test creates a temporary Linear project and issue, writes a temporary `WORKFLOW.md`, runs
a real agent turn, verifies the workspace side effect, requires Codex to comment on and close the
Linear issue, then marks the project completed so the run remains visible in Linear.

Run the opt-in GitHub Issues live test with a disposable/scratch repository:

```bash
cd elixir
export SYMPHONY_LIVE_GITHUB_REPO=owner/scratch-repo
export GITHUB_TOKEN=...
SYMPHONY_RUN_GITHUB_LIVE_E2E=1 mix test test/symphony_elixir/github_live_e2e_test.exs
```

Run the opt-in Jira Cloud live test against a disposable project whose credential can browse,
create, comment on, transition, and delete issues:

```bash
cd elixir
export JIRA_BASE_URL=https://your-site.atlassian.net
export JIRA_EMAIL=...
export JIRA_API_TOKEN=...
export SYMPHONY_LIVE_JIRA_PROJECT_KEY=TEST
SYMPHONY_RUN_JIRA_LIVE_E2E=1 mix test test/symphony_elixir/jira_live_e2e_test.exs
```

Run the opt-in Asana live E2E against disposable Asana resources:

```bash
cd elixir
export ASANA_PAT=...
export SYMPHONY_LIVE_ASANA_WORKSPACE_GID=...
# Required only when the workspace is an organization:
# export SYMPHONY_LIVE_ASANA_TEAM_GID=...
SYMPHONY_RUN_ASANA_LIVE_E2E=1 mix test test/symphony_elixir/asana_live_e2e_test.exs
```

Run the opt-in GitLab live E2E against a disposable project:

```bash
cd elixir
export GITLAB_PAT=...
export SYMPHONY_LIVE_GITLAB_PROJECT_ID=...
SYMPHONY_RUN_GITLAB_LIVE_E2E=1 mix test test/symphony_elixir/gitlab_live_e2e_test.exs
```

## FAQ

### Why Elixir?

Elixir is built on Erlang/BEAM/OTP, which is great for supervising long-running processes. It has an
active ecosystem of tools and libraries. It also supports hot code reloading without stopping
actively running subagents, which is very useful during development.

### What's the easiest way to set this up for my own codebase?

Launch `codex` in your repo, give it the URL to the Symphony repo, and ask it to set things up for
you.

## License

This project is licensed under the [Apache License 2.0](../LICENSE).

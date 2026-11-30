# Symphony v5 delivery review

Baseline `d48b51e57f853e262f07bb1a761b34e93f8bcc14` on `main`. The approved requirements and acceptance cases are in [PLAN.md](PLAN.md). The review targets include both the tracked diff and the new deliverables. The original article's recorded digest matched the repository comparison.

Round 1 identified implementation and evidence failures in two independent read-only reviews. The Code Reviewer used the installed `review-agent` skill. The implementation below reflects the author's verified fixes for that round. The final review result is recorded in the [build log](build-log.md).

| Finding | Priority and acceptance | Disposition and verification |
| --- | --- | --- |
| CR-001 / EX-001 | P1, AC-02 and AC-04 | Confirmed terminal disposition and snapshot persist across reload. Earlier candidate failed `confirmed terminal cleanup uses its original workspace when tracker scope changes during after_run`. The current candidate passes it. |
| CR-002 | P1, AC-04 | A block caused by a live reservation clears after its owner releases the reservation. Earlier candidate failed `a reopened issue can dispatch when live terminal cleanup releases its reservation`. The current candidate passes it. |
| CR-003 / EX-007 | P1, AC-04 | The ready runner waits for its monitored scheduler or shutdown. Earlier candidate failed `a scoped worker waits for the real hook to stop before after_run and terminal cleanup` with a simulated delayed acknowledgement. The current candidate passes it. |
| CR-004 / EX-003 | P1, AC-02 | The dispatch handoff carries the previous retry metadata. Earlier candidate failed `an invalid reload between worker spawn and admission preserves the retry workspace`. The current candidate passes it. |
| CR-005 | P1, AC-02 | A same-revision last-good terminal result still applies after an invalid save. Earlier candidate failed `an invalid reload still applies the last good terminal result during final retry revalidation`. The current candidate passes it. |
| CR-006 / EX-006 | P1, AC-04 | The host returns creation status from the same guarded acquisition. The runner cleans the actual locked path in `a terminal stop uses the locked remote workspace even when preparation output was delayed`. |
| CR-007 | P1, AC-04 | Jira claim identity normalizes project key case. Earlier candidate failed `Jira project key casing keeps the same durable tracker scope`. The current candidate passes it. |
| CR-008 | P2, AC-04 | The remote `before_remove` hook shares local disposition semantics. The delayed preparation fixture verifies remote `after_run` and `before_remove` order. |
| CR-009 | P1, AC-04 | App Server startup closes the tracked port on returned and raised errors. `remote control uses confirmed results and rejects a missing receipt` exercises the finalization guard on an outstanding tracked command. |
| CR-010 | P2, AC-04 | The whole hook enters the confirmed canonical workspace before executing. Verified by `a managed multiline hook runs only after entering its canonical workspace`. |
| CR-011 / EX-005 | P2, AC-05 | Hook ports capture stderr. App Server fixture ports separate it. `remote control uses confirmed results and rejects a missing receipt` includes a diagnostic written solely to stderr. |
| CR-012 | P2, AC-05 | Managed port metadata omits the supervisor PID. Existing unmanaged port metadata remains available. Verified by code inspection and App Server suite. |
| CR-013 / EX-002 | P2, AC-06 | Corrected the Jira profile and added exact provider and tool fields. Source contracts are listed in [phase 05](context/phase-05.md). |
| CR-014 | P3, AC-03 | The original missing kind error is preserved and exercised in `config defaults and validation checks`. |
| CR-015 | P2, AC-04 | Managed ports use a single idempotent close function after receipt verification. The managed command and App Server suites cover normal exit and timeout paths. |
| CR-016 | P3, AC-01 | The validator rejects Windows stream syntax, covered in `test_rejects_absolute_unc_and_traversing_paths`. |
| EX-004 | P2, AC-02 | Real tracker and worker scheduling fixtures cover the acceptance combinations listed in [phase 02](context/phase-02.md). |

## Round 2 findings

The second candidate passed `make all` with 325 tests, zero failures, six opt-in skips,
100% measured coverage and zero Dialyzer errors. Windows passed 147 tests. The reviewers
found the following edge cases, reproduced on that candidate. The revised focused suites
passed 83 tests, including the five failure reproductions.

| Finding | Priority and acceptance | Disposition and verification |
| --- | --- | --- |
| CR-017 | P1, AC-04 | The canonical App Server cwd must equal the path held by the runner. Verified by `managed App Server startup rejects a sibling that replaced its claimed workspace`. |
| CR-018 | P1, AC-04 | Final hooks and their cleanup can finish within the existing OTP shutdown deadline. Verified by `OTP shutdown lets after_run finish before releasing a partial workspace`. |
| CR-019 | P1, AC-02 and AC-04 | Terminal cleanup uses the previous recorded host and path if the newly dispatched retry stopped before preparing a workspace. Verified by `early terminal cleanup keeps the previous retry workspace and host`. |
| CR-020 | P2, AC-04 | The receipt parser accepts one framed matching record alongside SSH banner lines. Verified by `remote exit receipts allow login banners and reject duplicate receipt records`. |
| EX-008 | P1, AC-04 | The managed runner can interrupt an in-flight host task and still confirm its App Server process group exit. Verified by `a stop interrupts a blocked host tool and proves App Server exit`. |

The execution review replayed the next-phase lookup from the six completed phase records and
the incomplete TASK-06 record. The documentation-only proposed product change was rejected
again. The candidate poll now has a separate replay test, `a workflow revision change during
the candidate poll suppresses dispatch`. The Asana and Memory profiles include the additional
environment and default behavior, and the fingerprint command is in [phase 06](context/phase-06.md).

## Conformance evidence

| SPEC | Offline evidence |
| --- | --- |
| §17.1 | Workflow, schema and typed configuration using `core_test.exs` and `workspace_and_config_test.exs`. |
| §17.2 | Canonical workspace, hooks and ownership using `managed_attempt_test.exs` and `workspace_and_config_test.exs`. |
| §17.3 | Provider fixtures and the six documented adapter profiles. |
| §17.4 | Orchestrator, retry and reconciliation using `core_test.exs`, `orchestrator_status_test.exs` and `managed_attempt_test.exs`. |
| §17.5 | App Server protocol, tools, credential boundary and SSH port fixtures. |
| §§17.6–17.7 | Existing observability, CLI and OTP service tests in the full suite. |
| §17.8 and §18.3 | Live integration pending separate authorization and environment. Six opt-in Elixir tests are skipped offline. |
| §§18.1–18.2 | The v5 change map, test gates and known limits are recorded in this review and the [build log](build-log.md). |

## Round 3 verdict

The final offline acceptance is **PASS**, with no outstanding blocking findings on
`sha256:b2d9ebd5a24b481946c8d8abd2a09f6141d878841d8124fc6ae8578f96e86ae1`. The code reviewer confirmed the round-two fixes and the final OTP 28 Task monitor
cleanup. The execution reviewer verified REQ-00 through REQ-06 and independently reproduced the
candidate fingerprint. The final Windows result and evidence validation close REQ-07.

| Approved acceptance | Final evidence |
| --- | --- |
| AC-00 and AC-01 | Isolated baseline, matching article hash, Python 6/6, exact validation of 38 paths and documentation-only negative case. |
| AC-02 and AC-03 | Candidate-list and retry races, pinned snapshot, state limit normalization and signed stall settings in the 209-test focused gate. |
| AC-04 and AC-05 | Managed local and remote process proof, cleanup order, orphan retention, restart isolation, dynamic tool cancellation, and stdout/stderr separation. |
| AC-06 | Source-checked profiles for all six configured tracker kinds. |
| AC-07 | Elixir `make all` at 332 tests with 0 failures, 6 opt-in skips, 100% measured coverage and 0 Dialyzer errors. Windows 147/147, Python 6/6, path validation and Git diff checks passed. |

The final digest excludes the append-only build log and supporting review and phase notes.
The check and environment records can be replayed from [phase 06](context/phase-06.md) and
[the build log](build-log.md). Live verification remains pending under SPEC §17.8.

## Evidence recheck on 2026-11-30

The current working tree matches the round-three candidate
`sha256:b2d9ebd5a24b481946c8d8abd2a09f6141d878841d8124fc6ae8578f96e86ae1`
over the 29 paths in its manifest. The full set of 38 changed paths matches the approved
allowlist and the original article digest matches the baseline. The three rounds of
independent review and the recorded Elixir and Windows results apply to this candidate.

Python passed six tests. The evidence validator and Git diff check exited 0. The
documentation-only check rejected the proposed orchestrator change with exit 1.
All eight required acceptance cases remain verified. The ledger contains 22 verified
findings after grouping duplicate reports, with no unresolved blocking findings.

SPEC §17.8 live integration remains pending a separately authorized environment.
The existing dependency advisories remain relevant to deployment review. See
[phase 00](context/phase-00.md) and [the build log](build-log.md).

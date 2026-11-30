# Symphony build log

## 2026-11-29T21:29:35+08:00 | TASK-00 | In progress

- Candidate: d48b51e57f853e262f07bb1a761b34e93f8bcc14
- Command: docker pull elixir:1.19.5-otp-28
- Result: Exit 0. Manifest sha256:d170fadffd75b36146ff40b6e8d5cc881c59d136ae5a2c34a1b394ec33b6cffa. Container confirmed Elixir 1.19.5 and OTP 28, with Hex and Rebar installed. Baseline make all is running against the isolated copy.
- Evidence: harness/context/phase-00.md

## 2026-11-29T21:29:35+08:00 | TASK-01 | In progress

- Candidate: d48b51e57f853e262f07bb1a761b34e93f8bcc14
- Command: python -B -m unittest discover -s harness -p 'test_*.py'
- Result: Exit 1 before validator creation. The CLI tests observed the missing entry point.
- Evidence: harness/test_validate_harness.py

## 2026-11-29T22:33:14+08:00 | TASK-00 | Complete

- Candidate: d48b51e57f853e262f07bb1a761b34e93f8bcc14
- Command: make all
- Result: Unmodified baseline exited 0 on rerun. It ran 299 tests with 0 failures and 6 live skips, 100.00% measured coverage and 0 Dialyzer errors. The first timing failure and image digest remain in phase 00.
- Evidence: harness/context/phase-00.md

## 2026-11-29T22:33:14+08:00 | TASK-01 | Complete

- Candidate: sha256:e3e7018bacfb681eeed19d14e8ed5d2e983c585de168dff383b1f4a65e3853b6
- Command: python.exe -B -m unittest discover -s harness -p 'test_*.py' -v
- Result: Exit 0 with 6 passing tests. Exact changed-path validation exited 0 for 38 paths, excluding the unchanged pre-existing article by SHA-256. A new-conversation reviewer attempted the documentation-only negative case and observed exit 1.
- Evidence: harness/context/phase-01.md

## 2026-11-29T22:33:14+08:00 | TASK-02 | Complete

- Candidate: sha256:e3e7018bacfb681eeed19d14e8ed5d2e983c585de168dff383b1f4a65e3853b6
- Command: mix test test/symphony_elixir/managed_attempt_test.exs test/symphony_elixir/core_test.exs test/symphony_elixir/orchestrator_status_test.exs test/symphony_elixir/workspace_and_config_test.exs test/symphony_elixir/app_server_test.exs test/symphony_elixir/ssh_test.exs --seed 0
- Result: The scoped suite exited 0 with 202 tests. Round-one regressions for terminal revalidation, admission handoff and Jira case failed on the previous candidate and passed on the revised candidate.
- Evidence: harness/context/phase-02.md

## 2026-11-29T22:33:14+08:00 | TASK-04 | Complete

- Candidate: sha256:e3e7018bacfb681eeed19d14e8ed5d2e983c585de168dff383b1f4a65e3853b6
- Command: mix test test/symphony_elixir/managed_attempt_test.exs test/symphony_elixir/core_test.exs test/symphony_elixir/orchestrator_status_test.exs test/symphony_elixir/workspace_and_config_test.exs test/symphony_elixir/app_server_test.exs test/symphony_elixir/ssh_test.exs --seed 0
- Result: The scoped suite exited 0 with 202 tests. SSH protocol stderr previously caused a turn failure. Both descriptor fixtures now finish, and managed hooks capture their stderr.
- Evidence: harness/context/phase-04.md

## 2026-11-29T22:33:14+08:00 | TASK-03 | Complete

- Candidate: sha256:e3e7018bacfb681eeed19d14e8ed5d2e983c585de168dff383b1f4a65e3853b6
- Command: mix test test/symphony_elixir/managed_attempt_test.exs test/symphony_elixir/core_test.exs test/symphony_elixir/orchestrator_status_test.exs test/symphony_elixir/workspace_and_config_test.exs test/symphony_elixir/app_server_test.exs test/symphony_elixir/ssh_test.exs --seed 0
- Result: The scoped suite exited 0 with 202 tests. Six selected tests failed on the pre-fix candidate. The revised suite passed those cases, scoped SSH restart and orphan tests, delayed terminal preparation, hook and cleanup ordering, and the existing FIFO restart.
- Evidence: harness/context/phase-03.md

## 2026-11-29T22:33:14+08:00 | TASK-05 | Complete

- Candidate: sha256:e3e7018bacfb681eeed19d14e8ed5d2e983c585de168dff383b1f4a65e3853b6
- Command: git -c core.autocrlf=false diff --check HEAD
- Result: Exit 0. Compared provider-profile keys, routing, native references, tool schemas and result shapes with each adapter's implementation. The first-round Jira corrections and REST tool details are recorded in phase 05.
- Evidence: harness/context/phase-05.md

## 2026-11-29T22:33:14+08:00 | TASK-06 | In progress

- Candidate: sha256:e3e7018bacfb681eeed19d14e8ed5d2e983c585de168dff383b1f4a65e3853b6
- Command: make all
- Result: Final verification candidate formatted and synced to the workspace. Six scoped Elixir suites passed with 202 tests on the round-one fixes. Windows npm.cmd test exited 0 with 147 passing tests. Final full-gate and review results follow.
- Evidence: harness/context/phase-06.md

## 2026-11-29T22:53:32+08:00 | TASK-06 | Complete

- Candidate: sha256:b2d9ebd5a24b481946c8d8abd2a09f6141d878841d8124fc6ae8578f96e86ae1
- Command: mix test test/symphony_elixir/managed_attempt_test.exs test/symphony_elixir/core_test.exs test/symphony_elixir/orchestrator_status_test.exs test/symphony_elixir/workspace_and_config_test.exs test/symphony_elixir/app_server_test.exs test/symphony_elixir/ssh_test.exs --seed 0
- Result: Exit 0, 209 tests with 0 failures on the final candidate. On the second-round candidate all 5 selected new lifecycle regressions failed. The revised tests and final byte comparison verified their fixes.
- Evidence: harness/review.md

## 2026-11-29T22:53:32+08:00 | TASK-06 | Complete

- Candidate: sha256:b2d9ebd5a24b481946c8d8abd2a09f6141d878841d8124fc6ae8578f96e86ae1
- Command: make all
- Result: Exit 0 on Elixir 1.19.5 and OTP 28. Build, format and lint passed. ExUnit ran 332 tests with 0 failures and 6 opt-in skips. Measured coverage was 100.00%, and Dialyzer reported 0 errors. All 23 changed Elixir files matched the tested container bytes.
- Evidence: harness/context/phase-06.md

## 2026-11-29T22:53:32+08:00 | TASK-06 | Complete

- Candidate: sha256:b2d9ebd5a24b481946c8d8abd2a09f6141d878841d8124fc6ae8578f96e86ae1
- Command: npm.cmd test, python.exe -B -m unittest discover -s harness -p 'test_*.py', python.exe -B harness/validate_harness.py --repo ., git -c core.autocrlf=false diff --check HEAD
- Result: Exit 0 for each check. Windows passed 147 tests and Python passed 6. Exact path validation passed for 38 paths, and the user's original article hash matched the baseline. A fresh independent replay rejected the documentation-only product change with exit 1 and selected the next approved phase before completion. The ordinal candidate digest matched across the isolated command contexts and independent review.
- Evidence: harness/review.md

## 2026-11-30T08:10:37+08:00 | TASK-06 | Complete

- Candidate: sha256:b2d9ebd5a24b481946c8d8abd2a09f6141d878841d8124fc6ae8578f96e86ae1
- Command: python.exe -B -m unittest discover -s harness -p 'test_*.py', python.exe -B harness/validate_harness.py --repo ., git -c core.autocrlf=false diff --check d48b51e57f853e262f07bb1a761b34e93f8bcc14
- Result: Exit 0 for each command. Recomputed the published digest over 29 files and matched all 38 changed paths to the approved allowlist. Six Python tests passed. The documentation-only negative case again exited 1. The previous independent reviews and their Elixir and Windows results match this snapshot.
- Evidence: harness/review.md

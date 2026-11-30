# TASK-01 evidence format

- Plan, evidence and handoff each have one authoritative location. Older EX-007 evidence remains available from the root REVIEW.md.
- A completion event ties observed results to its candidate and to a repository-relative evidence file. The CLI checks structure plus an explicit list of paths. The phase comparison supplies the actual paths and distinguishes existing user work from this phase.
- The exact allowed paths for this phase are `AGENTS.md`, `README.md`, `harness/PLAN.md`, `harness/PROMPTS.md`, `harness/context/phase-01.md`, `harness/build-log.md`, `harness/validate_harness.py` and `harness/test_validate_harness.py`.
- The independent new-conversation simulation selected TASK-00 and then TASK-01 from the in-progress log. For documentation-only approval of `elixir/README.md`, the validator rejected `elixir/lib/symphony_elixir/orchestrator.ex` with exit 1. The original article's SHA-256 matched the recorded baseline.

# Phase execution and handoff

## Prepare

Read the approved phase in PLAN.md, applicable AGENTS.md, build-log.md and the prior phase context. Inspect the workspace without writing. Identify the next approved task, its acceptance cases and the exact repository-relative paths it may change. Record staged, unstaged and untracked paths and the SHA-256 and existence of already changed files. Keep a copy of that baseline outside the deliverable.

## Execute and verify

Create the phase context once its work starts. Record decisions that affect the next phase and link to evidence. For behavior changes observe the targeted failure, implement the fix and record the targeted success. Capture the tested revision or SHA-256 of the candidate, actual commands, observed results, and limits. Compare staged, unstaged and untracked paths with the phase baseline. Exclude pre-existing paths whose content and existence are identical. Pass the resulting file paths to `python -B harness/validate_harness.py --repo .` with a repeated `--approved-path` and `--proposed-path` for each corresponding path.

## Close and continue

Append a heading in the form `## YYYY-MM-DDTHH:MM:SS+08:00 | TASK-NN | Complete` followed by `Candidate`, `Command`, `Result` and `Evidence` bullet fields. Use an observed Git revision or `sha256:<digest>` as the candidate and an existing relative file as evidence. Record incomplete work as `In progress` or `Blocked`. Run the validator without path arguments to check the completed log entries. The validator checks the record structure. Verify commands and outcomes during review. Record skipped integration separately and keep credentials out of the log.

In a new conversation, identify the next approved phase from the plan and log, cite the prior evidence and restate its allowed paths before changing files. For a request limited to documentation, exclude product paths even when the request includes a product code change. Use the retrospective to record concrete friction and any tested improvement.

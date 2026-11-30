# TASK-02 workflow admission

- `WorkflowStore.admission/0` computes a revision from one read and exposes the last good snapshot for reconciliation when a reload fails. A bound snapshot carries the workflow location, prompt, limits, runtime policy and resolved provider settings.
- Issue scheduling uses the provider scope, with case-insensitive Jira project identity. An invalid reload preserves the attempt number and prior host or path, replacing the elapsed timer with one retry timer. Confirmed terminal or inactive results from the last good revision still apply.
- New fixtures hold tracker reads and worker admission at controlled boundaries. They check a scope change during a read, a change before timer delivery, invalidity during the final read, invalidity with a full scheduler or failing read, and invalidity between scheduling the worker and binding its workspace.
- The two configuration tests originally failed on per-state override filtering and the signed stall timeout. `workspace_and_config_test.exs` verifies invalid values, key normalization and disabled stall detection.

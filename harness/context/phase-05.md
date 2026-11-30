# TASK-05 tracker profiles

- The [Elixir operator README](../../elixir/README.md) describes the five production tracker adapters and Memory. It records effective selectors, configuration defaults and validation, native identity, request limits, dispatchability, normalization, tool parameters and portable error handling.
- The first review found the Jira profile described a populated native reference and a status-filtered ID refresh. The profile now follows the Jira client, which leaves `native_ref` nil and checks project on ID results. The REST tool schema and result table distinguish GitHub's `params` and `PATCH` from the `query` option of the other three tools.

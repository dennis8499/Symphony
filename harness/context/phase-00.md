# TASK-00 test environment

- The approved work starts at d48b51e57f853e262f07bb1a761b34e93f8bcc14. The original locally supplied article is outside the phase and its digest is recorded in the plan.
- Linux validation uses the official Elixir 1.19.5 image with OTP 28. The source mount is read-only and checks run on an independent copy.
- Image manifest `sha256:d170fadffd75b36146ff40b6e8d5cc881c59d136ae5a2c34a1b394ec33b6cffa` supplied Elixir 1.19.5 and OTP 28. Bash, Git and GNU Make were present. Hex and Rebar installed in the container. The baseline used the repository's existing lockfile.
- The first unmodified `make all` run failed on observation time in `abnormal worker exit increments retry attempt progressively`. The unmodified rerun passed with 299 tests, 6 opt-in skips, 100% measured coverage and zero Dialyzer errors. The candidate tests measure delay from the scheduling interval to avoid dependence on observation latency.
- Hex printed advisory warnings for existing locked dependencies during baseline setup. The validation container exposes no ports and the scope of the approved plan targets service contracts and development workflows.

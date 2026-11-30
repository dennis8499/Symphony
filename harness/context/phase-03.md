# TASK-03 cancellation and workspace ownership

- A scoped issue reservation beside the effective log and a nonce-bound lock on the actual worker host protect both the issue and canonical workspace. Host-side preparation records whether it created the directory while holding both guards.
- The supervised runner tracks its hook and App Server ports, verifies its process group exit and owns `after_run`. It awaits disposition while monitoring the scheduler. Confirmed terminal cleanup keeps the accepted scope and workspace through reload. An unconfirmed result retains the claims.
- The restart fixture terminates the BEAM owner while an SSH fixture keeps the remote process alive. It verifies that startup cleanup and dispatch cannot reuse the issue on the alternate host or root, that a peer still runs and that a late process exit leaves the original claim intact.
- Related cases cover slow scheduler response, delayed remote preparation output, reopened issues, symlink rejection, partial initialization, the existing FIFO restart and the terminal hook order. First-round review findings and their follow-up are in [the delivery review](../review.md).

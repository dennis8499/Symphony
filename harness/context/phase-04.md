# TASK-04 app-server diagnostics

- App Server ports use stdout for JSON Lines and leave diagnostics on the host's stderr. Workspace hook ports capture both descriptors for their existing bounded log output.
- The SSH regression originally consumed a valid-looking `turn/failed` JSON object from stderr. The local and SSH fixture sessions now complete from stdout while emitting both text and JSON diagnostics on stderr.
- Startup failure and normal stop use the same receipt check before the owner can run cleanup hooks or release its claims.

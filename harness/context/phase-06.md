# TASK-06 delivery evidence

- The final [build log](../build-log.md) records the observed candidate fingerprint, commands, counters, test outcomes and independent review status. The [review record](../review.md) carries the conformance matrix and findings.
- The fingerprint covers the changed implementation, configuration, test and harness files in sorted repository-relative order. The build log, phase notes and review record are supporting evidence outside that fingerprint.
- The test environment and original article fingerprint are in [the approved plan](../PLAN.md) and [phase 00](phase-00.md). The two product entry points were exercised using their own offline suites. The real GitLab, SSH and Codex integration in SPEC §17.8 requires a separately authorized isolation environment and is pending.

Reproduce the candidate fingerprint from the repository root using PowerShell. Each manifest line includes the SHA-256 of the file bytes and its Git path.

```powershell
$base = 'd48b51e57f853e262f07bb1a761b34e93f8bcc14'
$article = 'iterating-development-workflows-with-codex.md'
[string[]]$paths = (@(git -c core.autocrlf=false diff --name-only $base) + @(git ls-files --others --exclude-standard)) |
  Where-Object { $_ -cne $article -and $_ -cnotmatch '^harness/(build-log\.md|review\.md|context/)' } |
  Sort-Object -Unique -CaseSensitive
[System.Array]::Sort($paths, [System.StringComparer]::Ordinal)
$manifest = foreach ($path in $paths) {
  '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant(), $path
}
$bytes = [System.Text.Encoding]::UTF8.GetBytes(($manifest -join "`n") + "`n")
$sha256 = [System.Security.Cryptography.SHA256]::Create()
try {
  ([System.BitConverter]::ToString($sha256.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
} finally {
  $sha256.Dispose()
}
```

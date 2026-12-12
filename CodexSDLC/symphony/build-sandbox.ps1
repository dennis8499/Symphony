# Invoked only by Symphony's sandboxed command runner, never by the hook.
[CmdletBinding()]
param([Parameter(Mandatory = $true, Position = 0)][string]$Request)
$ErrorActionPreference = 'Stop'
try {
    if (-not [IO.Path]::IsPathRooted($Request)) { throw 'Invalid request path' }
    $file = Get-Item -LiteralPath $Request -Force
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -gt 1024 * 1024) {
        throw 'Invalid request file'
    }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $payload = [IO.File]::ReadAllText($file.FullName, $utf8)
    if (-not $payload) { throw 'Missing hook event' }
    $global:LASTEXITCODE = -1
    # The normal debounce stamp is placed in the system temp directory,
    # which is intentionally not writable in Symphony's sandbox.
    & (Join-Path $PSScriptRoot 'build-check.ps1') -Payload $payload -DebounceSeconds 0
    if ($LASTEXITCODE -eq 0) { exit 0 }
    exit 2
} catch {
    [Console]::Error.WriteLine('[Symphony] The sandboxed build check could not run.')
    exit 2
}

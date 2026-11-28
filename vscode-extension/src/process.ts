import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';

const launchScript = Buffer.from(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $source = $env:SYMPHONY_SUPERVISOR_SOURCE
    $executable = $env:SYMPHONY_SUPERVISOR_EXECUTABLE
    $ownerId = [uint32]::Parse($env:SYMPHONY_SUPERVISOR_OWNER)
    [string[]] $arguments = ConvertFrom-Json -InputObject $env:SYMPHONY_SUPERVISOR_ARGV
    Remove-Item Env:\\SYMPHONY_SUPERVISOR_SOURCE, Env:\\SYMPHONY_SUPERVISOR_EXECUTABLE, Env:\\SYMPHONY_SUPERVISOR_OWNER, Env:\\SYMPHONY_SUPERVISOR_ARGV
    if (![IO.Path]::IsPathRooted($executable)) {
        $executable = (Get-Command -Name $executable -CommandType Application | Select-Object -First 1).Source
    }
    if ([IO.Path]::GetExtension($executable) -ine '.exe') { throw 'A native Windows executable is required.' }
    Add-Type -Path $source
    exit [SymphonyCodexProcess]::Run($executable, $arguments, $ownerId)
} catch {
    [Console]::Error.WriteLine('SYMPHONY_SUPERVISOR_FAILURE')
    exit 1
}
`, 'utf16le').toString('base64');

/** Start a native process with piped stdio and a Windows Job tied to this extension host. */
export function spawnSupervised(executable: string, args: readonly string[], cwd?: string,
  env: NodeJS.ProcessEnv = process.env): ChildProcessWithoutNullStreams {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', launchScript], {
    cwd,
    env: {
      ...env,
      SYMPHONY_SUPERVISOR_SOURCE: join(__dirname, '..', 'resources', 'CodexProcess.cs'),
      SYMPHONY_SUPERVISOR_EXECUTABLE: executable,
      SYMPHONY_SUPERVISOR_OWNER: String(process.pid),
      SYMPHONY_SUPERVISOR_ARGV: JSON.stringify(args),
    },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

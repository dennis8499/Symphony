# A trusted hook forwards an opaque event to Symphony's sandboxed build broker.
# This process intentionally never loads commands or scripts from the checkout.
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$maxPayloadBytes = 1024 * 1024
$maxResponseBytes = 4 * 1024 * 1024
$client = $null
$stream = $null
$inputBytes = $null
$responseBytes = $null
try {
    $port = 0
    if (-not [int]::TryParse($env:SYMPHONY_SDLC_BUILD_PORT, [ref]$port) -or $port -lt 1 -or $port -gt 65535 -or
        $env:SYMPHONY_SDLC_BUILD_TOKEN -cnotmatch '^[a-f0-9]{64}$') {
        throw 'Invalid broker configuration'
    }

    $inputBytes = [IO.MemoryStream]::new()
    $buffer = [byte[]]::new(8192)
    $stdin = [Console]::OpenStandardInput()
    while (($count = $stdin.Read($buffer, 0, $buffer.Length)) -gt 0) {
        if ($inputBytes.Length + $count -gt $maxPayloadBytes) { throw 'Hook event is too large' }
        $inputBytes.Write($buffer, 0, $count)
    }
    if ($inputBytes.Length -eq 0) { throw 'Missing hook event' }
    $payload = $utf8.GetString($inputBytes.ToArray())
    $wire = [ordered]@{ token = $env:SYMPHONY_SDLC_BUILD_TOKEN; payload = $payload } | ConvertTo-Json -Depth 3 -Compress
    $request = $utf8.GetBytes($wire + "`n")

    $client = [Net.Sockets.TcpClient]::new()
    $connect = $client.ConnectAsync([Net.IPAddress]::Loopback, $port)
    if (-not $connect.Wait(5000)) { throw 'Build broker connection timed out' }
    [void]$connect.GetAwaiter().GetResult()
    $stream = $client.GetStream()
    $stream.ReadTimeout = 115000
    $stream.WriteTimeout = 5000
    $stream.Write($request, 0, $request.Length)
    $stream.Flush()

    $responseBytes = [IO.MemoryStream]::new()
    $complete = $false
    while (-not $complete) {
        $count = $stream.Read($buffer, 0, $buffer.Length)
        if ($count -le 0) { throw 'Build broker response ended unexpectedly' }
        $length = $count
        for ($i = 0; $i -lt $count; $i++) {
            if ($buffer[$i] -eq 10) { $length = $i; $complete = $true; break }
        }
        if ($responseBytes.Length + $length -gt $maxResponseBytes) { throw 'Build broker response is too large' }
        $responseBytes.Write($buffer, 0, $length)
    }
    if ($responseBytes.Length -eq 0) { throw 'Missing build broker response' }
    $response = $utf8.GetString($responseBytes.ToArray()) | ConvertFrom-Json -ErrorAction Stop
    if (-not $response -or -not $response.PSObject.Properties['exit'] -or
        -not $response.PSObject.Properties['stdout'] -or -not $response.PSObject.Properties['stderr'] -or
        ($response.exit -isnot [int] -and $response.exit -isnot [long]) -or $response.exit -notin @(0, 2) -or
        $response.stdout -isnot [string] -or $response.stderr -isnot [string]) {
        throw 'Invalid build broker response'
    }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::Out.Write($response.stdout)
    [Console]::Error.Write($response.stderr)
    exit $response.exit
} catch {
    [Console]::Error.WriteLine('[Symphony] The sandboxed build check is unavailable; the task cannot continue.')
    exit 2
} finally {
    if ($responseBytes) { $responseBytes.Dispose() }
    if ($inputBytes) { $inputBytes.Dispose() }
    if ($stream) { $stream.Dispose() }
    if ($client) { $client.Dispose() }
}

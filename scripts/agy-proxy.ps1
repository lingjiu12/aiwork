param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$AgyArgs
)

function Get-ActiveProxyUrl {
  if ($env:HTTPS_PROXY) { return $env:HTTPS_PROXY }
  if ($env:HTTP_PROXY) { return $env:HTTP_PROXY }

  # 1. Read Windows System Proxy from Registry
  try {
    $reg = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
    if ($reg.ProxyEnable -eq 1 -and $reg.ProxyServer) {
      $raw = [string]$reg.ProxyServer
      if ($raw -match 'https?=([^;]+)') {
        $addr = $Matches[1]
      } else {
        $addr = ($raw -split ';')[0]
      }
      if ($addr -and $addr -notmatch '^[a-zA-Z]+://') {
        return "http://$addr"
      }
      if ($addr) { return $addr }
    }
  } catch {}

  # 2. Fallback: probe common local proxy ports
  $candidatePorts = @(1088, 1089, 7897, 7890, 10808, 10809, 2080, 1080, 33210)
  foreach ($port in $candidatePorts) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
      $iar = $client.BeginConnect('127.0.0.1', $port, $null, $null)
      if ($iar.AsyncWaitHandle.WaitOne(120, $false) -and $client.Connected) {
        return "http://127.0.0.1:$port"
      }
    } catch {} finally {
      $client.Close()
    }
  }
  return $null
}

$proxyUrl = Get-ActiveProxyUrl
if ($proxyUrl) {
  $env:HTTP_PROXY = $proxyUrl
  $env:HTTPS_PROXY = $proxyUrl
  $env:ALL_PROXY = $proxyUrl
  $env:http_proxy = $proxyUrl
  $env:https_proxy = $proxyUrl
  $env:all_proxy = $proxyUrl
}
$env:NO_PROXY = '127.0.0.1,localhost,::1'
$env:no_proxy = '127.0.0.1,localhost,::1'

$agyExe = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
if (-not (Test-Path $agyExe)) {
  $appCmd = Get-Command -Name 'agy' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $agyExe = if ($appCmd) { $appCmd.Source } else { 'agy.exe' }
}

& $agyExe @AgyArgs
exit $LASTEXITCODE

param(
  [ValidateSet('start', 'restart', 'rebuild', 'stop', 'status')]
  [string]$Mode = 'start',
  [int]$Port = 4388,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $root 'data'
$pidFile = Join-Path $dataDir 'aiwork.pid'
$logFile = Join-Path $dataDir 'aiwork.log'
$errLogFile = Join-Path $dataDir 'aiwork.err.log'
$serverEntry = Join-Path $root 'apps\server\dist\index.js'
$webEntry = Join-Path $root 'apps\web\dist\index.html'
$baseUrl = "http://127.0.0.1:$Port"

function Test-AIWorkHealth {
  try {
    $res = Invoke-RestMethod -Uri "$baseUrl/api/health" -TimeoutSec 2
    return [bool]$res.ok
  } catch {
    return $false
  }
}

function Stop-AIWorkInstance {
  $stopped = $false
  if (Test-AIWorkHealth) {
    Write-Host "[AIWork] 正在优雅关闭运行中的服务 ($baseUrl)..." -ForegroundColor Yellow
    try {
      Invoke-RestMethod -Method Post -Uri "$baseUrl/api/system/shutdown" -ContentType 'application/json' -Body '{"force":true}' -TimeoutSec 3 | Out-Null
      $stopped = $true
    } catch {}
    for ($i = 0; $i -lt 25; $i++) {
      Start-Sleep -Milliseconds 200
      if (-not (Test-AIWorkHealth)) { break }
    }
  }

  if (Test-Path $pidFile) {
    $savedPid = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($savedPid -match '^\d+$') {
      $proc = Get-Process -Id ([int]$savedPid) -ErrorAction SilentlyContinue
      $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$savedPid" -ErrorAction SilentlyContinue
      # A stale PID may now belong to an unrelated Node process.
      if ($proc -and $proc.ProcessName -eq 'node' -and $processInfo.CommandLine -and
          $processInfo.CommandLine.IndexOf($serverEntry, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $stopped = $true
      }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }

  # Fallback: if an older/manual AIWork node instance still holds the port, stop it cleanly
  if (Test-AIWorkHealth) {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
      $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq 'node') {
        Write-Host "[AIWork] 检测到旧版进程 (PID=$($proc.Id)) 仍占用端口 $Port，正在关闭..." -ForegroundColor Yellow
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $stopped = $true
      }
    }
    for ($i = 0; $i -lt 15; $i++) {
      Start-Sleep -Milliseconds 200
      if (-not (Test-AIWorkHealth)) { break }
    }
  }

  if ($stopped) {
    Write-Host "[AIWork] 服务已停止。" -ForegroundColor Green
  } else {
    Write-Host "[AIWork] 当前没有运行中的服务。" -ForegroundColor DarkGray
  }
}

function Build-AIWork {
  Write-Host "[AIWork] 正在编译后端与前端..." -ForegroundColor Cyan
  Push-Location $root
  try {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) {
      throw "构建失败 (exit=$LASTEXITCODE)"
    }
  } finally {
    Pop-Location
  }
}

function Start-AIWorkDaemon {
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

  if ((-not (Test-Path $serverEntry)) -or (-not (Test-Path $webEntry))) {
    Write-Host "[AIWork] 未检测到构建产物，自动执行首次构建..." -ForegroundColor Yellow
    Build-AIWork
  }

  Write-Host "[AIWork] 正在后台启动服务 ($baseUrl)..." -ForegroundColor Cyan
  $env:PORT = "$Port"
  $proc = Start-Process -FilePath 'node' `
    -ArgumentList "`"$serverEntry`"" `
    -WorkingDirectory $root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $logFile `
    -RedirectStandardError $errLogFile `
    -PassThru

  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-AIWorkHealth) {
      Write-Host "[AIWork] 启动成功！PID=$($proc.Id)" -ForegroundColor Green
      Write-Host "  中控台地址: $baseUrl" -ForegroundColor White
      Write-Host "  MCP 总线:   $baseUrl/mcp" -ForegroundColor White
      Write-Host "  运行日志:   $logFile" -ForegroundColor DarkGray
      if (-not $NoBrowser) {
        Start-Process $baseUrl | Out-Null
      }
      return
    }
    if ($proc.HasExited) {
      $err = if (Test-Path $errLogFile) { Get-Content $errLogFile -Raw } else { '' }
      throw "AIWork 启动后立即退出 (exit=$($proc.ExitCode)):`n$err"
    }
  }
  throw "等待 AIWork 健康检查超时，请查看日志：$errLogFile"
}

switch ($Mode) {
  'status' {
    if (Test-AIWorkHealth) {
      $savedPid = if (Test-Path $pidFile) { (Get-Content $pidFile | Select-Object -First 1) } else { 'unknown' }
      Write-Host "[AIWork] 运行中 (PID=$savedPid) -> $baseUrl" -ForegroundColor Green
    } else {
      Write-Host "[AIWork] 未运行 ($baseUrl)" -ForegroundColor Yellow
    }
  }
  'stop' {
    Stop-AIWorkInstance
  }
  'start' {
    if (Test-AIWorkHealth) {
      Write-Host "[AIWork] 服务已在运行 ($baseUrl)，直接打开中控台..." -ForegroundColor Green
      if (-not $NoBrowser) { Start-Process $baseUrl | Out-Null }
    } else {
      Start-AIWorkDaemon
    }
  }
  'restart' {
    Stop-AIWorkInstance
    Start-AIWorkDaemon
  }
  'rebuild' {
    Stop-AIWorkInstance
    Build-AIWork
    Start-AIWorkDaemon
  }
}

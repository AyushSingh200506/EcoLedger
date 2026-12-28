# Launch all 3 EcoLedger services in separate PowerShell windows
$root = $PSScriptRoot

function New-HexSecret {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return -join ($bytes | ForEach-Object { $_.ToString("x2") })
}

function Get-EnvValueFromFile($filePath, $key) {
  if (-not (Test-Path $filePath)) { return $null }
  foreach ($line in Get-Content $filePath) {
    $trimmed = $line.Trim()
    if ($trimmed -eq "" -or $trimmed.StartsWith("#")) { continue }
    $idx = $trimmed.IndexOf("=")
    if ($idx -gt 0) {
      $k = $trimmed.Substring(0, $idx).Trim()
      if ($k -eq $key) {
        return $trimmed.Substring($idx + 1).Trim().Trim('"').Trim("'")
      }
    }
  }
  return $null
}

function Test-PythonImports($exePath, $prefixArgs = @()) {
  if (-not $exePath) { return $false }
  try {
    $null = & $exePath @prefixArgs -c "import fastapi, uvicorn" 2>$null
    return ($LASTEXITCODE -eq 0)
  } catch {
    return $false
  }
}

# 1. Stop before starting if any required port is already listening (never auto-kill processes)
try {
  $activePorts = @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | ForEach-Object { $_.Port })
  $busyPorts = @()
  foreach ($p in @(5000, 8000, 5173)) {
    if ($activePorts -contains $p) {
      $busyPorts += $p
    }
  }
  if ($busyPorts.Count -gt 0) {
    Write-Host ("Port(s) already in use: {0}." -f ($busyPorts -join ", ")) -ForegroundColor Red
    Write-Host "Stop the existing service(s) first. Find the owning PID with:" -ForegroundColor Yellow
    Write-Host "  Get-NetTCPConnection -LocalPort 5000,8000,5173 -State Listen | Select-Object LocalPort, OwningProcess" -ForegroundColor Cyan
    Write-Host "Then run 'Stop-Process -Id <PID>' and retry .\start-dev.ps1." -ForegroundColor Yellow
    exit 1
  }
} catch {
  # Best-effort port probe
}

# 2. Resolve Python interpreter without hitting Windows Store python.exe alias:
#    Order: (a) python-services\.venv if fastapi+uvicorn import cleanly,
#           (b) create/repair .venv via 'py -3 -m venv' and install requirements.txt,
#           (c) 'py -3' directly,
#           (d) fail cleanly without spawning a crashing window.
$pyServicesDir = Join-Path $root "python-services"
$pyVenv = Join-Path $pyServicesDir ".venv\Scripts\python.exe"
$pyReqs = Join-Path $pyServicesDir "requirements.txt"
$pyCmd = $null
$pyArgsPrefix = @()

if ((Test-Path $pyVenv) -and (Test-PythonImports $pyVenv)) {
  $pyCmd = $pyVenv
} else {
  $hasPyLauncher = $null -ne (Get-Command py -ErrorAction SilentlyContinue)
  if ($hasPyLauncher) {
    $null = & py -3 -c "import sys" 2>$null
    if ($LASTEXITCODE -eq 0) {
      Write-Host "Preparing Python virtual environment at $pyServicesDir\.venv ..." -ForegroundColor Yellow
      & py -3 -m venv (Join-Path $pyServicesDir ".venv")
      if ((Test-Path $pyVenv) -and (Test-Path $pyReqs)) {
        & $pyVenv -m pip install -r $pyReqs
      }
      if ((Test-Path $pyVenv) -and (Test-PythonImports $pyVenv)) {
        $pyCmd = $pyVenv
      } elseif (Test-PythonImports "py" @("-3")) {
        $pyCmd = "py"
        $pyArgsPrefix = @("-3")
      }
    }
  }
}

if (-not $pyCmd) {
  Write-Error "Could not find a Python 3 environment with 'fastapi' and 'uvicorn'. Install Python 3 ('py -3') and run 'py -3 -m pip install -r python-services\requirements.txt'."
  exit 1
}

# 3. Load or generate shared dev secrets (process env ALWAYS wins over .env and .dev-secrets.json)
$devSecretsPath = Join-Path $root "backend\.dev-secrets.json"
$devSecrets = @{}
if (Test-Path $devSecretsPath) {
  try {
    $loaded = Get-Content $devSecretsPath -Raw | ConvertFrom-Json
    foreach ($prop in $loaded.PSObject.Properties) {
      $devSecrets[$prop.Name] = [string]$prop.Value
    }
  } catch {
    $devSecrets = @{}
  }
}

$backendEnvPath = Join-Path $root "backend\.env"
$rootEnvPath = Join-Path $root ".env"
$sharedInternalSecret = $env:INTERNAL_SERVICE_SECRET
if (-not $sharedInternalSecret) { $sharedInternalSecret = Get-EnvValueFromFile $backendEnvPath "INTERNAL_SERVICE_SECRET" }
if (-not $sharedInternalSecret) { $sharedInternalSecret = Get-EnvValueFromFile $rootEnvPath "INTERNAL_SERVICE_SECRET" }
if (-not $sharedInternalSecret) { $sharedInternalSecret = $devSecrets["INTERNAL_SERVICE_SECRET"] }
if (-not $sharedInternalSecret -or $sharedInternalSecret.Length -lt 32 -or $sharedInternalSecret.StartsWith("replace-with-")) {
  $sharedInternalSecret = New-HexSecret
  $devSecrets["INTERNAL_SERVICE_SECRET"] = $sharedInternalSecret
}

foreach ($k in @("JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET")) {
  if (-not $devSecrets[$k] -or $devSecrets[$k].Length -lt 32) {
    $devSecrets[$k] = New-HexSecret
  }
}
$devSecretsJson = $devSecrets | ConvertTo-Json
[System.IO.File]::WriteAllText($devSecretsPath, $devSecretsJson, (New-Object System.Text.UTF8Encoding($false)))

$pyPrefixStr = if ($pyArgsPrefix.Count -gt 0) { ($pyArgsPrefix -join " ") + " " } else { "" }

Write-Host "Starting EcoLedger Python FastAPI Service on http://127.0.0.1:8000 ..." -ForegroundColor Green
Start-Process powershell -ArgumentList "-NoExit", "-Command", "`$env:APP_ENV='development'; `$env:INTERNAL_SERVICE_SECRET='$sharedInternalSecret'; cd '$pyServicesDir'; & '$pyCmd' $pyPrefixStr-m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log"

Write-Host "Starting EcoLedger Express Backend on http://localhost:5000 (DEMO_MODE=true) ..." -ForegroundColor Cyan
Start-Process powershell -ArgumentList "-NoExit", "-Command", "`$env:NODE_ENV='development'; `$env:DEMO_MODE='true'; `$env:PORT='5000'; `$env:INTERNAL_SERVICE_SECRET='$sharedInternalSecret'; cd '$root\backend'; npm run dev"

Write-Host "Starting EcoLedger React Frontend on http://localhost:5173 ..." -ForegroundColor Yellow
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$root\frontend'; npm run dev"

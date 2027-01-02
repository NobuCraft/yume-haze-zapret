param(
  [Parameter(Mandatory = $true)][string]$JobFile
)

$ErrorActionPreference = 'Stop'
$job = Get-Content -Raw -LiteralPath $JobFile | ConvertFrom-Json

function Write-Result([bool]$Ok, [string]$Message) {
  $dir = Split-Path -Parent $job.resultFile
  if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $payload = @{ ok = $Ok; error = $Message; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($job.resultFile, $payload)
}

function Write-Log([string]$Message) {
  $logFile = Join-Path (Split-Path -Parent $job.resultFile) 'shell-update-script.log'
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss.fff'), $Message
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Wait-ForProcess([int]$ProcessId) {
  if ($ProcessId -le 0) { return }
  for ($i = 0; $i -lt 300; $i++) {
    $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $p) { return }
    Start-Sleep -Milliseconds 500
  }
  throw 'Текущее приложение не завершилось за 150 секунд'
}

function Copy-Directory([string]$Source, [string]$Destination) {
  if (-not (Test-Path -LiteralPath $Source -PathType Container)) { throw "Резервная папка не найдена: $Source" }
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  & robocopy $Source $Destination /MIR /R:2 /W:1 /NFL /NDL /NP | Out-Null
  # Robocopy uses 0..7 for successful copies, including /MIR.
  if ($LASTEXITCODE -ge 8) { throw "robocopy завершился с кодом $LASTEXITCODE" }
}

function Replace-Portable([string]$Payload, [string]$Current) {
  $temporary = $Current + '.preupdate'
  if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
  Move-Item -LiteralPath $Current -Destination $temporary
  try {
    Copy-Item -LiteralPath $Payload -Destination $Current -Force
    if (-not (Test-Path -LiteralPath $Current -PathType Leaf)) { throw 'Новый EXE не появился после копирования' }
  } catch {
    if (Test-Path -LiteralPath $temporary) { Move-Item -LiteralPath $temporary -Destination $Current -Force }
    throw
  }
  if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
}

function Restart-App([string]$RestartPath) {
  if (-not (Test-Path -LiteralPath $RestartPath -PathType Leaf)) {
    Write-Log "Не найден EXE для перезапуска: $RestartPath"
    return
  }
  try {
    Write-Log "Запуск приложения: $RestartPath"
    Start-Process -FilePath $RestartPath
  } catch {
    Write-Log "Ошибка перезапуска: $($_.Exception.Message)"
  }
}

try {
  Write-Log "=== Запуск updater, действие: $($job.action), режим: $($job.mode) ==="
  Write-Log "payload: $($job.payloadPath)"
  Write-Log "installDir: $($job.installDir)"
  Write-Log "currentPath: $($job.currentPath)"
  Write-Log "restartPath: $($job.restartPath)"
  Write-Log "targetVersion: $($job.targetVersion)"

  # Re-check the staged bytes immediately before use; the signed manifest was
  # verified by the app before this external job was created.
  if ($job.action -eq 'update' -or $job.mode -eq 'portable') {
    if (-not $job.payloadPath -or -not $job.payloadSha256 -or -not (Test-Path -LiteralPath $job.payloadPath -PathType Leaf)) { throw 'Payload или ожидаемый SHA-256 отсутствует' }
    $actualHash = (Get-FileHash -LiteralPath $job.payloadPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Log "SHA-256 payload: $actualHash"
    if ($actualHash -ne ([string]$job.payloadSha256).ToLowerInvariant()) { throw 'SHA-256 payload изменился после проверки; установка отменена' }
  } elseif ($job.action -eq 'rollback' -and $job.mode -eq 'installed') {
    $backupExe = Join-Path $job.payloadDir (Split-Path -Leaf $job.currentPath)
    $actualHash = (Get-FileHash -LiteralPath $backupExe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne ([string]$job.payloadSha256).ToLowerInvariant()) { throw 'SHA-256 EXE резервной копии не совпал; откат отменён' }
  }

  Write-Log "Ожидание завершения процесса $($job.pid)…"
  Wait-ForProcess ([int]$job.pid)
  Write-Log "Процесс завершился"

  if ($job.action -eq 'update') {
    if ($job.mode -eq 'portable') {
      Replace-Portable $job.payloadPath $job.currentPath
    } else {
      # NSIS installer. /D= must be the LAST switch and the path may contain
      # spaces — build a single argument string so Start-Process does not
      # re-quote the /D= fragment and break NSIS parsing.
      $installDir = [string]$job.installDir
      Write-Log "NSIS installer: $($job.payloadPath)"
      Write-Log "installDir: $installDir"
      $installArg = "/S /D=`"$installDir`""
      Write-Log "NSIS args: $installArg"
      $installer = Start-Process -FilePath $job.payloadPath -ArgumentList $installArg -Wait -PassThru
      Write-Log "NSIS exit code: $($installer.ExitCode)"
      if ($installer.ExitCode -ne 0) { throw "NSIS installer завершился с кодом $($installer.ExitCode)" }
      if (-not (Test-Path -LiteralPath $job.currentPath -PathType Leaf)) { throw 'После установки текущий EXE не найден' }
      Write-Log "NSIS установка завершена"
    }
  } else {
    if ($job.mode -eq 'portable') {
      Replace-Portable $job.payloadPath $job.currentPath
    } else {
      Copy-Directory $job.payloadDir $job.installDir
    }
  }

  Write-Result $true ''
  Write-Log "Успешное завершение. Перезапущаем приложение."
  Restart-App $job.restartPath
  exit 0
} catch {
  $failure = $_.Exception.Message
  Write-Log "ОШИБКА: $failure"
  # Best effort rollback. The original error is retained in result.json even if
  # Windows denies access to the installation directory.
  try {
    if ($job.mode -eq 'portable' -and $job.backupPath -and (Test-Path -LiteralPath $job.backupPath)) {
      Copy-Item -LiteralPath $job.backupPath -Destination $job.currentPath -Force
      Write-Log "Откат portable выполнен"
    } elseif ($job.mode -eq 'installed' -and $job.backupPath -and (Test-Path -LiteralPath $job.backupPath)) {
      Copy-Directory $job.backupPath $job.installDir
      Write-Log "Откат installed выполнен"
    }
  } catch {
    Write-Log "Ошибка отката: $($_.Exception.Message)"
  }
  Write-Result $false $failure
  # Always restart the app so the user sees the UI and the error state.
  Write-Log "Перезапускаем приложение после ошибки"
  Restart-App $job.restartPath
  exit 1
}

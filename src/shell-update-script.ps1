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

try {
  # Re-check the staged bytes immediately before use; the signed manifest was
  # verified by the app before this external job was created.
  if ($job.action -eq 'update' -or $job.mode -eq 'portable') {
    if (-not $job.payloadPath -or -not $job.payloadSha256 -or -not (Test-Path -LiteralPath $job.payloadPath -PathType Leaf)) { throw 'Payload или ожидаемый SHA-256 отсутствует' }
    $actualHash = (Get-FileHash -LiteralPath $job.payloadPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne ([string]$job.payloadSha256).ToLowerInvariant()) { throw 'SHA-256 payload изменился после проверки; установка отменена' }
  } elseif ($job.action -eq 'rollback' -and $job.mode -eq 'installed') {
    $backupExe = Join-Path $job.payloadDir (Split-Path -Leaf $job.currentPath)
    $actualHash = (Get-FileHash -LiteralPath $backupExe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne ([string]$job.payloadSha256).ToLowerInvariant()) { throw 'SHA-256 EXE резервной копии не совпал; откат отменён' }
  }
  Wait-ForProcess ([int]$job.pid)

  if ($job.action -eq 'update') {
    if ($job.mode -eq 'portable') {
      Replace-Portable $job.payloadPath $job.currentPath
    } else {
      # The signed NSIS package installs the complete application, not just its EXE.
      # NSIS requires /D= as the last switch, otherwise custom install paths
      # may silently be ignored and the current installation would remain old.
      $installArg = '/D=' + [string]$job.installDir
      $installer = Start-Process -FilePath $job.payloadPath -ArgumentList @('/S', $installArg) -Wait -PassThru
      if ($installer.ExitCode -ne 0) { throw "NSIS installer завершился с кодом $($installer.ExitCode)" }
      if (-not (Test-Path -LiteralPath $job.currentPath -PathType Leaf)) { throw 'После установки текущий EXE не найден' }
    }
  } else {
    if ($job.mode -eq 'portable') {
      Replace-Portable $job.payloadPath $job.currentPath
    } else {
      Copy-Directory $job.payloadDir $job.installDir
    }
  }

  if (-not (Test-Path -LiteralPath $job.restartPath -PathType Leaf)) { throw "Не найден исполняемый файл для запуска: $($job.restartPath)" }
  Write-Result $true ''
  Start-Process -FilePath $job.restartPath
  exit 0
} catch {
  $failure = $_.Exception.Message
  # Best effort rollback. The original error is retained in result.json even if
  # Windows denies access to the installation directory.
  try {
    if ($job.mode -eq 'portable' -and $job.backupPath -and (Test-Path -LiteralPath $job.backupPath)) {
      Copy-Item -LiteralPath $job.backupPath -Destination $job.currentPath -Force
    } elseif ($job.mode -eq 'installed' -and $job.backupPath -and (Test-Path -LiteralPath $job.backupPath)) {
      Copy-Directory $job.backupPath $job.installDir
    }
  } catch {
    # The user can still use the explicit rollback command after inspecting the log.
  }
  Write-Result $false $failure
  exit 1
}

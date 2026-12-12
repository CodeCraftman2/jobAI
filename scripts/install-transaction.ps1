# Termax installer transaction (called by scripts/post-install-nsis.nsh).
#
# The installer must leave either the new version or exactly what was there
# before, never a half-installed app. electron-builder's install step copies
# files into the install folder in place and stops with NSIS "Quit" on some
# errors (no rollback hook runs then), and a killed installer or power loss
# runs no hook at all. So the install is a transaction with a journal:
#
#   begin    Journal what is about to change (registry key, RunOnce entry),
#            snapshot the app's registry keys and shortcuts, then move the
#            existing install aside (<dir>.termax-backup) so the new files
#            go into an empty folder.
#   track    Journal one more change before it is made (pointer file, data
#            folder, OLLAMA_ORIGINS).
#   commit   The install finished: delete the backup and the journal.
#   recover  Undo everything the journal lists and put the backup back.
#            Run by the installer on failure, by the next installer run, and
#            at the next sign-in (RunOnce) if the installer was killed.
#
# Also: set-origins / unset-origins add or remove JobFill's entry in the
# user's OLLAMA_ORIGINS, so the JobFill extension may call a local Ollama.
#
# Exit codes: 0 ok, 2 bad arguments, 3 install folder holds other files,
# 4 the existing install could not be moved aside (in use), 5 recovery
# could not finish (the journal is kept and recovery runs again later).
# ASCII only: Windows PowerShell 5.1 reads scripts without a BOM as ANSI.

param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('begin', 'track', 'commit', 'recover', 'set-origins', 'unset-origins')]
  [string]$Mode,
  [string]$Dir = '',
  [string]$AppExe = '',
  [string]$InstallKey = '',
  [string]$UninstallKey = '',
  [string]$Shortcuts = '',
  [string]$Name = '',
  [string]$Value = '',
  [string]$JournalKey = 'HKCU:\Software\Termax\Installer',
  [string]$MarkerKey = 'HKCU:\Software\Termax',
  [string]$StateDir = (Join-Path $env:LOCALAPPDATA 'Termax-installer'),
  [string]$EnvKey = 'HKCU:\Environment',
  [switch]$NoRunOnce
)

$ErrorActionPreference = 'Stop'
$RunOnceKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
$RunOnceName = 'TermaxInstallRecovery'
$OriginsEntry = 'chrome-extension://*'

function Say([string]$text) { [Console]::Out.WriteLine($text) }

function Get-Journal {
  if (-not (Test-Path -LiteralPath $JournalKey)) { return $null }
  $j = @{}
  $item = Get-Item -LiteralPath $JournalKey
  foreach ($n in $item.GetValueNames()) { $j[$n] = [string]$item.GetValue($n) }
  return $j
}

function Set-JournalValue([string]$n, [string]$v) {
  if (-not (Test-Path -LiteralPath $JournalKey)) { New-Item -Path $JournalKey -Force | Out-Null }
  New-ItemProperty -LiteralPath $JournalKey -Name $n -Value $v -PropertyType String -Force | Out-Null
}

function Remove-Journal {
  if (Test-Path -LiteralPath $JournalKey) { Remove-Item -LiteralPath $JournalKey -Recurse -Force }
  if (-not $NoRunOnce -and (Test-Path -LiteralPath $RunOnceKey)) {
    Remove-ItemProperty -LiteralPath $RunOnceKey -Name $RunOnceName -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $StateDir) {
    Get-ChildItem -LiteralPath $StateDir -Filter 'snapshot-*' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  }
}

# A folder we may delete or replace wholesale: a full path, not a drive root.
function Assert-SafeDir([string]$path) {
  if (-not $path -or -not [System.IO.Path]::IsPathRooted($path)) { throw "Not a full path: '$path'" }
  $full = [System.IO.Path]::GetFullPath($path).TrimEnd('\')
  if ($full.Length -le 3) { throw "Refusing to use a drive root: '$path'" }
  return $full
}

function Test-EmptyDir([string]$path) {
  return -not (Get-ChildItem -LiteralPath $path -Force -ErrorAction SilentlyContinue | Select-Object -First 1)
}

# A rename of the whole folder, with retries: a virus scanner or the just-closed app can hold
# a file for a moment. Directory.Move is all or nothing (Move-Item may fall back to moving
# file by file, which would leave half an install in each place).
function Move-WithRetry([string]$from, [string]$to) {
  for ($i = 1; $i -le 10; $i++) {
    try { [System.IO.Directory]::Move($from, $to); return $true }
    catch { Start-Sleep -Milliseconds 500 }
  }
  return $false
}

function Remove-Tree([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return $true }
  for ($i = 1; $i -le 5; $i++) {
    try { Remove-Item -LiteralPath $path -Recurse -Force; return $true }
    catch { Start-Sleep -Milliseconds 500 }
  }
  return -not (Test-Path -LiteralPath $path)
}

function Remove-DirIfEmpty([string]$path) {
  if ($path -and (Test-Path -LiteralPath $path) -and (Test-EmptyDir $path)) {
    Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  }
}

function Get-Origins { return [string](Get-ItemProperty -LiteralPath $EnvKey -Name 'OLLAMA_ORIGINS' -ErrorAction SilentlyContinue).OLLAMA_ORIGINS }

# Write the user variable and tell running programs (Explorer, new shells) it changed.
function Set-Origins([string]$v) {
  if ($v) { New-ItemProperty -LiteralPath $EnvKey -Name 'OLLAMA_ORIGINS' -Value $v -PropertyType String -Force | Out-Null }
  else { Remove-ItemProperty -LiteralPath $EnvKey -Name 'OLLAMA_ORIGINS' -ErrorAction SilentlyContinue }
  if ($EnvKey -eq 'HKCU:\Environment') {
    # Same as setx: SetEnvironmentVariable broadcasts WM_SETTINGCHANGE.
    [Environment]::SetEnvironmentVariable('OLLAMA_ORIGINS', $(if ($v) { $v } else { $null }), 'User')
  }
}

function Export-Key([string]$key, [string]$file) {
  if (-not $key) { return '0' }
  if (-not (Test-Path -LiteralPath "HKCU:\$key")) { return '0' }
  # Through cmd: reg.exe reports success on stderr, which PowerShell 5.1 turns into an error.
  & cmd.exe /d /c "reg.exe export `"HKCU\$key`" `"$file`" /y >nul 2>&1"
  if ($LASTEXITCODE -ne 0) { throw "Could not snapshot HKCU\$key" }
  return '1'
}

function Restore-Key([string]$key, [string]$had, [string]$file) {
  if (-not $key) { return }
  if (Test-Path -LiteralPath "HKCU:\$key") { Remove-Item -LiteralPath "HKCU:\$key" -Recurse -Force }
  if ($had -eq '1' -and (Test-Path -LiteralPath $file)) {
    & cmd.exe /d /c "reg.exe import `"$file`" >nul 2>&1"
  }
}

function Invoke-Recover {
  $j = Get-Journal
  if (-not $j -or $j['Pending'] -ne '1') { Say 'nothing to recover'; return 0 }
  if ($j['Stage'] -eq 'committed') {
    # Finished, only the cleanup was cut short.
    if ($j['Backup']) { [void](Remove-Tree $j['Backup']) }
    Remove-Journal
    Say 'committed install cleaned up'
    return 0
  }

  $ok = $true
  # Undo in the reverse order of the install.
  if ($j['OriginsSet'] -eq '1') {
    Set-Origins $(if ($j['OriginsHad'] -eq '1') { $j['OriginsOld'] } else { '' })
    if ($j['OriginsMarker'] -eq '1') { Remove-ItemProperty -LiteralPath $MarkerKey -Name 'OllamaOriginsAdded' -ErrorAction SilentlyContinue }
  }
  if ($j['PointerFile']) {
    Remove-Item -LiteralPath $j['PointerFile'] -Force -ErrorAction SilentlyContinue
    if ($j['PointerDirCreated']) { Remove-DirIfEmpty $j['PointerDirCreated'] }
  }

  $dir = $j['Dir']
  $backup = $j['Backup']
  if ($dir) {
    if ($j['Fresh'] -eq '1') {
      if (-not (Remove-Tree $dir)) { $ok = $false }
    } elseif ($backup -and (Test-Path -LiteralPath $backup)) {
      # The old version was moved aside: drop the partial new one and move it back.
      if (-not (Remove-Tree $dir)) { $ok = $false }
      elseif (-not (Move-WithRetry $backup $dir)) { $ok = $false }
    }
    # Otherwise the old install was never moved: it is still in place.
  }

  if ($ok) {
    Restore-Key $j['InstallKey'] $j['HadInstallKey'] (Join-Path $StateDir 'snapshot-install.reg')
    Restore-Key $j['UninstallKey'] $j['HadUninstallKey'] (Join-Path $StateDir 'snapshot-uninstall.reg')
    $links = @()
    if ($j['Shortcuts']) { $links = @($j['Shortcuts'].Split('|') | Where-Object { $_ }) }
    for ($i = 0; $i -lt $links.Count; $i++) {
      Remove-Item -LiteralPath $links[$i] -Force -ErrorAction SilentlyContinue
      $saved = Join-Path $StateDir "snapshot-link-$i.lnk"
      if (Test-Path -LiteralPath $saved) { Copy-Item -LiteralPath $saved -Destination $links[$i] -Force -ErrorAction SilentlyContinue }
    }
    if ($j['DataDirCreated']) { Remove-DirIfEmpty $j['DataDirCreated'] }
    Remove-Journal
    Say 'rolled back'
    return 0
  }
  Say "could not finish rolling back $dir; it is retried on the next run"
  return 5
}

try {
  switch ($Mode) {
    'begin' {
      if (-not $AppExe) { Say 'AppExe is required'; exit 2 }
      $dir = Assert-SafeDir $Dir
      # A journal left by an earlier installer that was killed: undo it first.
      $r = Invoke-Recover
      if ($r -ne 0) { exit $r }

      $backup = "$dir.termax-backup"
      $fresh = '0'
      if (-not (Test-Path -LiteralPath $dir) -or (Test-EmptyDir $dir)) {
        $fresh = '1'
      } else {
        $ours = Test-Path -LiteralPath (Join-Path $dir $AppExe)
        if (-not $ours -and $InstallKey) {
          $loc = [string](Get-ItemProperty -LiteralPath "HKCU:\$InstallKey" -Name 'InstallLocation' -ErrorAction SilentlyContinue).InstallLocation
          $ours = $loc -and ([System.IO.Path]::GetFullPath($loc).TrimEnd('\') -ieq $dir)
        }
        if (-not $ours) { Say "$dir already holds other files"; exit 3 }
      }

      New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
      Get-ChildItem -LiteralPath $StateDir -Filter 'snapshot-*' -ErrorAction SilentlyContinue | Remove-Item -Force
      $self = Join-Path $StateDir 'install-transaction.ps1'
      if ($PSCommandPath -and ([System.IO.Path]::GetFullPath($PSCommandPath) -ine [System.IO.Path]::GetFullPath($self))) {
        Copy-Item -LiteralPath $PSCommandPath -Destination $self -Force
      }

      $hadInstall = Export-Key $InstallKey (Join-Path $StateDir 'snapshot-install.reg')
      $hadUninstall = Export-Key $UninstallKey (Join-Path $StateDir 'snapshot-uninstall.reg')
      $links = @()
      if ($Shortcuts) { $links = @($Shortcuts.Split('|') | Where-Object { $_ } | Select-Object -Unique) }
      for ($i = 0; $i -lt $links.Count; $i++) {
        if (Test-Path -LiteralPath $links[$i]) { Copy-Item -LiteralPath $links[$i] -Destination (Join-Path $StateDir "snapshot-link-$i.lnk") -Force }
      }

      # Journal first, then change anything: whatever happens next can be undone.
      if (Test-Path -LiteralPath $JournalKey) { Remove-Item -LiteralPath $JournalKey -Recurse -Force }
      Set-JournalValue 'Pending' '1'
      Set-JournalValue 'Stage' 'begun'
      Set-JournalValue 'Dir' $dir
      Set-JournalValue 'Fresh' $fresh
      Set-JournalValue 'Backup' $(if ($fresh -eq '1') { '' } else { $backup })
      Set-JournalValue 'InstallKey' $InstallKey
      Set-JournalValue 'UninstallKey' $UninstallKey
      Set-JournalValue 'HadInstallKey' $hadInstall
      Set-JournalValue 'HadUninstallKey' $hadUninstall
      Set-JournalValue 'Shortcuts' ($links -join '|')
      Set-JournalValue 'StartedAt' ((Get-Date).ToString('o'))
      if (-not $NoRunOnce) {
        if (-not (Test-Path -LiteralPath $RunOnceKey)) { New-Item -Path $RunOnceKey -Force | Out-Null }
        $cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$self`" -Mode recover"
        New-ItemProperty -LiteralPath $RunOnceKey -Name $RunOnceName -Value $cmd -PropertyType String -Force | Out-Null
      }

      if ($fresh -eq '1') {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
      } else {
        # A backup left by an install whose cleanup was cut short.
        if ((Test-Path -LiteralPath $backup) -and -not (Remove-Tree $backup)) { Remove-Journal; Say "Could not remove the old backup $backup"; exit 4 }
        if (-not (Move-WithRetry $dir $backup)) {
          Remove-Journal
          Say "Could not move $dir aside: a file in it is in use"
          exit 4
        }
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
      }
      Set-JournalValue 'Stage' 'swapped'
      Say $(if ($fresh -eq '1') { 'begun: fresh install' } else { "begun: previous install kept at $backup" })
      exit 0
    }
    'track' {
      if (-not $Name) { Say 'Name is required'; exit 2 }
      if (-not (Get-Journal)) { Say 'no install in progress'; exit 0 }
      Set-JournalValue $Name $Value
      exit 0
    }
    'commit' {
      $j = Get-Journal
      if (-not $j) { Say 'nothing to commit'; exit 0 }
      Set-JournalValue 'Stage' 'committed'
      if ($j['Backup']) { [void](Remove-Tree $j['Backup']) }
      Remove-Journal
      Say 'committed'
      exit 0
    }
    'recover' {
      exit (Invoke-Recover)
    }
    'set-origins' {
      $old = Get-Origins
      $entries = @($old.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
      if ($entries -contains '*' -or $entries -contains $OriginsEntry) { Say 'unchanged'; exit 0 }
      $j = Get-Journal
      if ($j) {
        Set-JournalValue 'OriginsHad' $(if ($old) { '1' } else { '0' })
        Set-JournalValue 'OriginsOld' $old
        Set-JournalValue 'OriginsMarker' '1'
        Set-JournalValue 'OriginsSet' '1'
      }
      Set-Origins (($entries + $OriginsEntry) -join ',')
      if (-not (Test-Path -LiteralPath $MarkerKey)) { New-Item -Path $MarkerKey -Force | Out-Null }
      New-ItemProperty -LiteralPath $MarkerKey -Name 'OllamaOriginsAdded' -Value '1' -PropertyType String -Force | Out-Null
      $running = Get-Process -Name 'ollama', 'ollama app' -ErrorAction SilentlyContinue
      Say $(if ($running) { 'added-restart' } else { 'added' })
      exit 0
    }
    'unset-origins' {
      $marker = [string](Get-ItemProperty -LiteralPath $MarkerKey -Name 'OllamaOriginsAdded' -ErrorAction SilentlyContinue).OllamaOriginsAdded
      if ($marker -ne '1') { Say 'not added by Termax'; exit 0 }
      $entries = @((Get-Origins).Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -ne $OriginsEntry })
      Set-Origins ($entries -join ',')
      Remove-ItemProperty -LiteralPath $MarkerKey -Name 'OllamaOriginsAdded' -ErrorAction SilentlyContinue
      Say 'removed'
      exit 0
    }
  }
} catch {
  Say "error: $($_.Exception.Message)"
  exit 1
}

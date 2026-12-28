param(
  [string]$From = "",
  [string]$Tag = "",
  [int]$Port = 5050,
  [int]$HttpsPort = 5443,
  [switch]$NoAutoStart,
  [switch]$NoOpen,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$Repo = if ($env:AIRBRIDGE_REPO) { $env:AIRBRIDGE_REPO } else { "ursishant/airbridge" }
$InstallDir = Join-Path $env:LOCALAPPDATA "AirBridge"
$BinPath = Join-Path $InstallDir "AirBridge.exe"
$DataDir = Join-Path $env:LOCALAPPDATA "AirBridge\data"
$UploadsDir = Join-Path $HOME "Downloads\AirBridge"
$StartMenuShortcut = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\AirBridge.lnk"
$DesktopShortcut = Join-Path $HOME "Desktop\AirBridge.lnk"
$StartupShortcut = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup\AirBridge.lnk"

function Stop-AirBridgeProcess {
  $Procs = @(Get-Process -Name "AirBridge" -ErrorAction SilentlyContinue)
  if ($Procs.Count -eq 0) {
    return
  }
  Write-Host "Stopping running AirBridge process..."
  foreach ($Proc in $Procs) {
    try {
      Stop-Process -Id $Proc.Id -Force -ErrorAction SilentlyContinue
    } catch {}
  }
  $Deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $Deadline) {
    $Remaining = @(Get-Process -Name "AirBridge" -ErrorAction SilentlyContinue)
    if ($Remaining.Count -eq 0) {
      break
    }
    Start-Sleep -Milliseconds 200
  }
  Start-Sleep -Milliseconds 200
}

if ($Uninstall) {
  Stop-AirBridgeProcess
  foreach ($p in @($StartMenuShortcut, $DesktopShortcut, $StartupShortcut, $BinPath)) {
    if (Test-Path $p) { Remove-Item -Force $p }
  }
  Write-Host "Removed AirBridge executable and shortcuts. Saved files in $UploadsDir were kept."
  exit 0
}

New-Item -ItemType Directory -Force -Path $InstallDir, $DataDir, $UploadsDir | Out-Null

if ($From -ne "") {
  if (-not (Test-Path $From)) {
    throw "Binary not found: $From"
  }
  Stop-AirBridgeProcess
  Copy-Item -Force $From $BinPath
} else {
  $ApiUrl = if ($Tag -ne "") {
    "https://api.github.com/repos/$Repo/releases/tags/$Tag"
  } else {
    "https://api.github.com/repos/$Repo/releases"
  }
  $Releases = Invoke-RestMethod -Uri $ApiUrl -Headers @{ "User-Agent" = "AirBridge-Installer" }
  if ($Releases -isnot [System.Array]) { $Releases = @($Releases) }

  $Asset = $null
  $Sums = $null
  foreach ($Rel in $Releases) {
    if ($Rel.draft) { continue }
    $Found = $Rel.assets | Where-Object { $_.name -like "*windows-x64.zip" } | Select-Object -First 1
    if ($Found) {
      $Asset = $Found
      $Sums = $Rel.assets | Where-Object { $_.name -eq "SHA256SUMS.txt" } | Select-Object -First 1
      break
    }
  }
  if (-not $Asset) {
    throw "Could not find a windows-x64.zip asset in GitHub Releases."
  }
  if (-not $Sums) {
    throw "Release is missing SHA256SUMS.txt; refusing to install unverified archive."
  }

  $TmpDir = Join-Path $env:TEMP ("airbridge-install-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
  try {
    $ZipPath = Join-Path $TmpDir $Asset.name
    Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $ZipPath

    $SumsPath = Join-Path $TmpDir "SHA256SUMS.txt"
    Invoke-WebRequest -Uri $Sums.browser_download_url -OutFile $SumsPath

    $Expected = $null
    foreach ($RawLine in @(Get-Content -Path $SumsPath)) {
      if ($null -eq $RawLine) {
        continue
      }
      $Trimmed = $RawLine.Trim()
      if ([string]::IsNullOrWhiteSpace($Trimmed) -or $Trimmed.StartsWith("#")) {
        continue
      }
      if ($Trimmed -match '^(\S+)\s+(.+)$') {
        $CandidateDigest = $Matches[1].ToLowerInvariant()
        $CandidateName = $Matches[2].Trim()
        if ($CandidateName.StartsWith("*")) {
          $CandidateName = $CandidateName.Substring(1)
        }
        if ($CandidateName -eq $Asset.name) {
          $Expected = $CandidateDigest
          break
        }
      }
    }

    if ([string]::IsNullOrEmpty($Expected)) {
      throw "SHA256SUMS.txt does not contain an entry for $($Asset.name)."
    }
    if ($Expected -notmatch '^[0-9a-f]{64}$') {
      throw "Invalid SHA-256 digest for $($Asset.name) in SHA256SUMS.txt."
    }

    $HashInfo = Get-FileHash -Algorithm SHA256 -Path $ZipPath
    if (-not $HashInfo -or [string]::IsNullOrWhiteSpace($HashInfo.Hash)) {
      throw "Failed to compute SHA-256 digest for $($Asset.name)."
    }
    $Actual = $HashInfo.Hash.ToLowerInvariant()
    if ($Actual -notmatch '^[0-9a-f]{64}$') {
      throw "Invalid computed SHA-256 digest for $($Asset.name)."
    }
    if ($Expected -ne $Actual) {
      throw "SHA-256 verification failed for $($Asset.name) (expected $Expected, got $Actual)."
    }
    Write-Host "SHA-256 verified."

    Expand-Archive -Path $ZipPath -DestinationPath $TmpDir -Force
    $Exe = Get-ChildItem -Path $TmpDir -Recurse -Filter "AirBridge-*.exe" | Select-Object -First 1
    if (-not $Exe) {
      throw "Archive did not contain an AirBridge executable."
    }
    Stop-AirBridgeProcess
    Copy-Item -Force $Exe.FullName $BinPath
  } finally {
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
  }
}

$ConfigPath = Join-Path $DataDir "config.json"
$ConfigObj = [ordered]@{
  port       = $Port
  httpsPort  = $HttpsPort
  uploadsDir = $UploadsDir
}
$ConfigJson = ($ConfigObj | ConvertTo-Json -Depth 2) + "`n"
[System.IO.File]::WriteAllText($ConfigPath, $ConfigJson, [System.Text.UTF8Encoding]::new($false))

$Shell = New-Object -ComObject WScript.Shell
foreach ($ShortcutPath in @($StartMenuShortcut, $DesktopShortcut)) {
  $Shortcut = $Shell.CreateShortcut($ShortcutPath)
  $Shortcut.TargetPath = $BinPath
  $Shortcut.WorkingDirectory = $InstallDir
  $Shortcut.Description = "AirBridge Local File Transfer"
  $Shortcut.Save()
}

if (-not $NoAutoStart) {
  $AutoShortcut = $Shell.CreateShortcut($StartupShortcut)
  $AutoShortcut.TargetPath = $env:ComSpec
  $AutoShortcut.Arguments = "/c set `"AUTO_OPEN=false`" && start `"`" /min `"$BinPath`""
  $AutoShortcut.WorkingDirectory = $InstallDir
  $AutoShortcut.IconLocation = "$BinPath,0"
  $AutoShortcut.WindowStyle = 7
  $AutoShortcut.Description = "AirBridge Local File Transfer (Background)"
  $AutoShortcut.Save()
}

Write-Host ""
Write-Host "AirBridge installed to $BinPath"
Write-Host "Config:   $ConfigPath"
Write-Host "Host URL: http://localhost:$Port"
Write-Host "Save Dir: $UploadsDir"
Write-Host "Uninstall: .\install.ps1 -Uninstall"

if (-not $NoOpen) {
  Start-Process -FilePath $BinPath -WindowStyle Minimized
}

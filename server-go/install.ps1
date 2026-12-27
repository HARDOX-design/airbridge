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

if ($Uninstall) {
  Get-Process -Name "AirBridge" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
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

  $TmpDir = Join-Path $env:TEMP ("airbridge-install-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
  try {
    $ZipPath = Join-Path $TmpDir $Asset.name
    Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $ZipPath

    if ($Sums) {
      $SumsPath = Join-Path $TmpDir "SHA256SUMS.txt"
      Invoke-WebRequest -Uri $Sums.browser_download_url -OutFile $SumsPath
      $Line = Get-Content $SumsPath | Where-Object { $_ -match [regex]::Escape($Asset.name) } | Select-Object -First 1
      if ($Line) {
        $Expected = ($Line -split "\s+")[0].ToLower()
        $Actual = (Get-FileHash -Algorithm SHA256 $ZipPath).Hash.ToLower()
        if ($Expected -ne $Actual) {
          throw "SHA-256 verification failed for $($Asset.name)"
        }
      }
    }

    Expand-Archive -Path $ZipPath -DestinationPath $TmpDir -Force
    $Exe = Get-ChildItem -Path $TmpDir -Recurse -Filter "AirBridge-*.exe" | Select-Object -First 1
    if (-not $Exe) {
      throw "Archive did not contain an AirBridge executable."
    }
    Copy-Item -Force $Exe.FullName $BinPath
  } finally {
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
  }
}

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
  $AutoShortcut.TargetPath = $BinPath
  $AutoShortcut.WorkingDirectory = $InstallDir
  $AutoShortcut.WindowStyle = 7
  $AutoShortcut.Save()
}

Write-Host ""
Write-Host "AirBridge installed to $BinPath"
Write-Host "Host URL: http://localhost:$Port"
Write-Host "Save Dir: $UploadsDir"
Write-Host "Uninstall: .\install.ps1 -Uninstall"

if (-not $NoOpen) {
  $env:PORT = "$Port"
  $env:HTTPS_PORT = "$HttpsPort"
  $env:AIRBRIDGE_UPLOADS_DIR = $UploadsDir
  $env:AIRBRIDGE_DATA_DIR = $DataDir
  Start-Process -FilePath $BinPath -WindowStyle Minimized
  Start-Sleep -Seconds 1
  Start-Process "http://localhost:$Port"
}

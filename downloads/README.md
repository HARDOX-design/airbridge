# AirBridge Downloads (No Node.js Required)

Standalone single-file host binaries for **macOS**, **Windows**, and **Linux**. Download the file for your computer, run it, and connect your phones or other laptops by scanning the QR code or opening the displayed LAN IP URL in any browser.

Receiver devices (Android, iOS, tablets, other laptops) do not need any download or install.

Latest release page: https://github.com/ursishant/airbridge/releases/latest

## v1.1.0 Direct Downloads

| Platform | Download | Compressed Size |
|:---|:---|:---:|
| macOS (Apple Silicon M1+) | [AirBridge-v1.1.0-macos-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-v1.1.0-macos-arm64.tar.xz) | ~19 MB |
| macOS (Intel x64) | [AirBridge-v1.1.0-macos-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-v1.1.0-macos-x64.tar.xz) | ~21 MB |
| Windows (64-bit) | [AirBridge-v1.1.0-windows-x64.zip](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-v1.1.0-windows-x64.zip) | ~26 MB |
| Linux (64-bit) | [AirBridge-v1.1.0-linux-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-v1.1.0-linux-x64.tar.xz) | ~23 MB |
| Chrome Extension | [AirBridge-Extension-v1.1.0.zip](https://github.com/ursishant/airbridge/releases/download/v1.1.0/AirBridge-Extension-v1.1.0.zip) | < 1 MB |
| SHA-256 Checksums | [SHA256SUMS.txt](https://github.com/ursishant/airbridge/releases/download/v1.1.0/SHA256SUMS.txt) | < 1 KB |

## How Automatic Updates Work

- Standalone binaries check `releases/latest` on GitHub in the background 3 seconds after launch.
- When a new version tag (for example `v1.2.0`) is published, the binary downloads the matching OS archive and `SHA256SUMS.txt` over HTTPS, verifies the SHA-256 checksum, and installs the update safely.
- Restart AirBridge once the console logs that the update is installed.
- Normal commits to `main` do not trigger updates; updates happen when a new version release tag is published.
- To disable auto-updates, set `AIRBRIDGE_DISABLE_AUTO_UPDATE=1`.

## First-Run Notes

- Binaries are currently unsigned:
  - **macOS:** right-click `AirBridge-macos-arm64` (or `x64`) -> **Open**, then confirm.
  - **Windows:** click **More info** -> **Run anyway** if SmartScreen prompts.
  - **Linux:** run `tar -xJf AirBridge-v1.1.0-linux-x64.tar.xz && chmod +x AirBridge-linux-x64 && ./AirBridge-linux-x64`.
- The default opened URL is your machine's LAN IP (`http://192.168.x.x:5050`) so other devices on the same Wi-Fi can connect immediately.

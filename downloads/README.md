# AirBridge Downloads (No Node.js Required)

Standalone single-file host binaries for **macOS**, **Windows**, and **Linux**. Download the file for your computer, run it, and connect your phones or other laptops by scanning the QR code or opening the displayed LAN IP URL in any browser.

Receiver devices (Android, iOS, tablets, other laptops) do not need any download or install.

Latest release page: https://github.com/ursishant/airbridge/releases/latest

## v1.2.0 Direct Downloads

| Platform | Download | Compressed Size |
|:---|:---|:---:|
| macOS (Apple Silicon M1+) | [AirBridge-v1.2.0-macos-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-macos-arm64.tar.xz) | 19.2 MB |
| macOS (Intel x64) | [AirBridge-v1.2.0-macos-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-macos-x64.tar.xz) | 21.3 MB |
| Windows (64-bit) | [AirBridge-v1.2.0-windows-x64.zip](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-windows-x64.zip) | 26.2 MB |
| Linux (x64) | [AirBridge-v1.2.0-linux-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-linux-x64.tar.xz) | 23.3 MB |
| Linux (ARM64) | [AirBridge-v1.2.0-linux-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-linux-arm64.tar.xz) | 22.5 MB |
| SHA-256 Checksums | [SHA256SUMS.txt](https://github.com/ursishant/airbridge/releases/download/v1.2.0/SHA256SUMS.txt) | < 1 KB |

> **Docker / NAS / Raspberry Pi**: Multi-arch container images (`linux/amd64` and `linux/arm64`) are also published to `ghcr.io/ursishant/airbridge:latest`. Download [`docker-compose.yml`](../docker-compose.yml) and run `docker compose up -d` (upgrade with `docker compose pull && docker compose up -d`).

## How Automatic Updates Work

- Standalone binaries check `releases/latest` on GitHub in the background 3 seconds after launch.
- When a new version tag (for example `v1.2.0`) is published, the binary downloads the matching OS archive and `SHA256SUMS.txt` over HTTPS, verifies the SHA-256 checksum, and installs the update safely.
- Restart AirBridge once the console logs that the update is installed.
- Normal commits to `main` do not trigger updates; updates happen when a new version release tag is published.
- To disable auto-updates, set `AIRBRIDGE_DISABLE_AUTO_UPDATE=1`.

## First-Run Notes

- Binaries are currently unsigned:
  - **macOS (automatic stable installer, recommended):** Verifies `SHA256SUMS.txt`, installs `v1.2.0` to `~/.local/bin/airbridge`, clears `com.apple.quarantine`, applies an ad-hoc signature, and leaves login autostart disabled:
    ```bash
    curl -fsSL https://raw.githubusercontent.com/ursishant/airbridge/v1.2.0/install.sh | bash
    ```
  - **macOS (if Apple shows "could not verify" / unverified developer):**
    1. Try opening AirBridge once, then click **Done**.
    2. Open **System Settings -> Privacy & Security**, scroll to **Security**, and click **Open Anyway**.
    - Or clear the quarantine attribute directly in Terminal:
      ```bash
      # Standalone binary (use AirBridge-macos-x64 on Intel Macs)
      xattr -d com.apple.quarantine ./AirBridge-macos-arm64

      # Or for the app bundle
      xattr -dr com.apple.quarantine /Applications/AirBridge.app
      ```
  - **Windows:** extract `AirBridge-v1.2.0-windows-x64.zip` and click **More info** -> **Run anyway** if SmartScreen prompts.
  - **Linux (x64):** run `tar -xJf AirBridge-v1.2.0-linux-x64.tar.xz && chmod +x AirBridge-linux-x64 && ./AirBridge-linux-x64` (or use `curl -fsSL https://raw.githubusercontent.com/ursishant/airbridge/v1.2.0/install.sh | bash` to install to `~/.local/bin/airbridge`).
  - **Linux (ARM64):** run `tar -xJf AirBridge-v1.2.0-linux-arm64.tar.xz && chmod +x AirBridge-linux-arm64 && ./AirBridge-linux-arm64`.
- **Optional Pure-Go Beta Installer (`go-beta-2`):** To test the experimental Pure-Go engine instead of stable `v1.2.0`, opt in explicitly (add `--autostart` only if you want background login startup):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/ursishant/airbridge/go-beta-2/install.sh | bash -s -- --channel go-beta --tag go-beta-2
  ```
- The default opened URL is your machine's LAN IP (`http://192.168.x.x:5050`) so other devices on the same Wi-Fi can connect immediately.

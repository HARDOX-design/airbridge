# AirBridge: Open-Source AirDrop Alternative & Multi-Device Continuity Bridge

<div align="center">

<img src="docs/screenshots/app-icon.png" width="128" height="128" alt="AirBridge Open-Source AirDrop Alternative App Icon" style="border-radius: 28px; box-shadow: 0 12px 32px rgba(0,0,0,0.4);" />

### High-Speed Offline Local Wi-Fi File Transfer, Folder Beaming & Live Clipboard Sync for Windows, macOS, Android, iOS, and Linux

*Open-source AirDrop, LocalSend, and PairDrop alternative • Zero client app installs • 10GB, 100GB, and 1000GB transfers • Text & image clipboard sync • Optional AES-256-GCM E2EE over HTTPS • 8 languages (incl. RTL)*

[![CI](https://github.com/ursishant/airbridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ursishant/airbridge/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/ursishant/airbridge?label=Release)](https://github.com/ursishant/airbridge/releases/latest)
[![Go Beta](https://img.shields.io/badge/Go_Beta-v2.0.0--beta.2_(3.1--4.5_MB)-00ADD8.svg?logo=go&logoColor=white)](https://github.com/ursishant/airbridge/releases/tag/go-beta-2)
[![Standalone](https://img.shields.io/badge/Standalone-%3C30_MB_(No_Node.js)-0A84FF.svg)](downloads/README.md)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Go](https://img.shields.io/badge/Go-1.25-00ADD8.svg?logo=go&logoColor=white)](server-go/README.md)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Android%20%7C%20iOS%20%7C%20Linux-black.svg)](#getting-started)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg?logo=react&logoColor=black)](https://react.dev/)
[![TailwindCSS](https://img.shields.io/badge/Tailwind_CSS-3-38B2AC.svg?logo=tailwind-css&logoColor=white)](https://tailwindcss.com/)

<br />

[Downloads](downloads/README.md) • [Overview](#overview) • [Capabilities](#core-capabilities) • [Getting Started](#getting-started) • [CLI](#command-line-interface-cli) • [Comparison](#comparison-airbridge-vs-airdrop-localsend-pairdrop--cloud-storage) • [FAQ](#frequently-asked-questions-faq) • [Security](#security-model)

<br />

<!-- Zero-Install Setup Flow Pipeline -->
<div align="center">
  <img src="docs/screenshots/quickstart-steps.svg" alt="AirBridge Zero-Install Setup Pipeline: 01 Start on Laptop -> 02 Scan QR on Phone -> 03 Beam & Sync Instantly" width="100%" />
</div>

<br />

| Dark Mode (Dynamic Island & Center Stage) | Light Mode (Adaptive Dynamic Island) |
|:---:|:---:|
| ![AirBridge Dark Mode UI showing Dynamic Island and local Wi-Fi file dropzone](docs/screenshots/desktop-dark.png) | ![AirBridge Light Mode UI showing adaptive Dynamic Island and file vault](docs/screenshots/desktop-light.png) |

| Dynamic Island (Room Limits & Controls) | Office Wi-Fi Security & PIN Shield |
|:---:|:---:|
| ![AirBridge Expanded Dynamic Island with room capacity limits and permissions](docs/screenshots/dynamic-island-expanded.png) | ![AirBridge Office Wi-Fi Security Shield and 4-digit Room PIN modal](docs/screenshots/office-security-modal.png) |

| Direct LAN Peer Chat (Dark Mode) | Direct LAN Peer Chat (Light Mode) |
|:---:|:---:|
| ![AirBridge Direct LAN Peer Chat in dark mode](docs/screenshots/chat-dark.png) | ![AirBridge Direct LAN Peer Chat in light mode](docs/screenshots/chat-light.png) |

</div>

---

## Overview

In modern office and home environments, teams often work across diverse operating systems: Windows desktop PCs, MacBooks, Android devices, iPhones, and Linux workstations. Transferring large nested folders, sharing code archives, or copying text across devices usually means uploading to slow cloud storage, sending files via chat apps, or struggling with proprietary AirDrop limitations that exclude Windows and Android.

AirBridge solves this friction. It runs a native host daemon on Windows, macOS, or Linux, and connects all local devices over high-speed local Wi-Fi or Ethernet. Devices connect instantly via browser without installing native client apps.

- **Cross-Platform Mesh**: Seamlessly transfer files and text between Windows PCs, MacBooks, Android smartphones, iPhones, and Linux systems.
- **Zero Client App Installation**: Any smartphone, tablet, or desktop connects instantly by scanning a QR code or visiting the local LAN address.
- **High-Speed Local LAN Transfer**: Files stream directly over local gigabit Wi-Fi or Ethernet at wire speed (50 to 100+ MB/s), completely bypassing cloud quotas and external bandwidth caps.
- **Office Room PIN Security**: Office Room Protection is enabled by default. On shared office Wi-Fi, a 6-digit Room PIN ensures only authorized team members can access the shared vault.
- **Full Recursive Folder Beaming**: Drag and drop nested directories (1,000+ files) with full folder hierarchies preserved on disk.
- **Native File Manager Integration**: Reveal beamed files directly in Windows File Explorer (`explorer.exe /select,`), macOS Finder (`open -R`), or Linux file managers.
- **100% Private & Direct**: All traffic remains strictly within your local network. Zero cloud relays, zero third-party telemetry.
- **Zero-Install Standalone Host Binaries (<30 MB)**: Single-file downloads for macOS (Apple Silicon & Intel), Windows, and Linux with no Node.js setup required, built-in SHA-256 auto-updates, and automatic LAN IP startup URLs (`http://<LAN-IP>:5050`).
- **Always-On Background Service**: Includes Windows autostart service (`install-service-windows.bat`) and macOS `launchd` daemon (`install-service.sh`) consuming under 25MB RAM.

---

## Core Capabilities

### 1. Multi-Device LAN File & Folder Sharing
- **Recursive Folder Engine**: Preserves complete directory trees during upload and download.
- **Large File Streaming**: Resumable chunked pipeline transfers 10GB, 100GB, and 1000GB files and folders when the receiving disk has enough free space.
- **Vault Archive & Bulk Deletion**: Grid and list views with file previews, on-demand ZIP archive compilation, single-file downloads, and multi-file bulk deletion with select-all bar.
- **Native OS Reveal**: Click Explorer on Windows or Finder on macOS to highlight files directly in their folder.

### 2. Dynamic Island Hub, Room Limits & Full Customization
- **Theme-Adaptive Floating Dynamic Island**: Smoothly switches between a crisp frosted white capsule in Light Mode and deep obsidian in Dark Mode, expanding into a tabbed control hub (`Overview`, `Room & Limit`, `Customize`) and showing live upload progress and toast notifications.
- **Customizable Room Capacity**: Hosts can rename the room, set an exact people limit (`Unlimited` or `1` to `100` participants) enforced over WebSocket and HTTP, kick devices, and toggle room-wide File Uploads, Clipboard Sync, or Peer Chat permissions in real time.
- **UI Personalization & Fluid Micro-Interactions**: Live accent color switcher, Light/Dark mode, confetti toggle, alert sound mute, drop-zone density, `Cmd+K` / `Ctrl+K` Command Palette, and unified spring animations (`SlidingIndicator` segmented tabs, panel slide/fade transitions, morphing icons, and rotating close controls with `prefers-reduced-motion` support).

### 3. Office Wi-Fi Security, Room PIN & Host Approval Whitelist
- **Subnet Privacy**: Protects your shared files and clipboard from unauthorized devices on shared office or co-working Wi-Fi networks.
- **6-Digit Room PIN & HMAC Sessions**: Constant-time PIN verification (`crypto.timingSafeEqual`) with cryptographic HMAC-signed session cookies (`httpOnly`, `sameSite=strict`) and per-boot host secret validation.
- **Host Approval Whitelist & Targeted Peer Sharing**: Restrict access to manually approved colleagues, isolate individual file transfers to selected peers with download quotas/expiry, and prevent device-ID spoofing across LAN IPs.
- **Progressive Brute-Force Rate Limiting**: Exponential lockout on PIN and WebSocket upgrade endpoints mitigates automated subnet probing.

### 4. Universal Live Clipboard (Text & Images), Peer Chat & Quick Look
- **Instant Text & Image Clipboard Sync**: Text, URLs, code snippets, and screenshots (PNG, JPEG, WebP, GIF) copied on any connected device sync over WebSockets with UTF-8 fidelity, one-tap paste, per-item delete, and history search.
- **Direct LAN Peer Chat**: Switch between Room Broadcast and private 1:1 direct message channels with unread counts, Ring/Ping controls, copyable snippets, and remote URL link cards.
- **Quick Look Previews**: In-browser preview modal for images (with zoom), video, audio, PDFs, and source code/text files, plus sandboxed raw file headers (`nosniff`, `sandbox` CSP for HTML/SVG).
- **8-Language UI with RTL Support**: Localized in English, Spanish, French, German, Hindi, Japanese, Simplified Chinese, and Arabic (RTL).

### 5. Share Links, Guest Uploads, E2EE & Hardware Remote Tools
- **Optional End-to-End Encryption (E2EE)**: Encrypt payloads locally in the browser with `PBKDF2-SHA256` (310,000 iterations) and `AES-256-GCM` before transfer.
- **Integrity-Checked Transfers**: Opt-in `SHA-256` download verification powered by a streaming Web Worker pool and persistent digest cache.
- **Share Links & Guest Upload Dropbox**: Create expiring, PIN-protected share links with download quotas and manifest-bound single-use guest upload approvals.
- **Room Directory, mDNS & HTTPS**: Server-persisted room device directory with shared aliases, `.local` mDNS discovery, and optional self-signed HTTPS/TLS mode.
- **Find My Phone & Battery Telemetry**: Trigger haptic vibration patterns on connected Android devices, ping the host computer, and view real-time host battery status via Windows CIM (`Win32_Battery`) and macOS `pmset`.

---

## Mobile Experience (Android & iOS)

<div align="center">

| Mobile Dark Mode | Mobile Light Mode |
|:---:|:---:|
| <img src="docs/screenshots/mobile-dark.png" width="280" alt="AirBridge mobile dark mode interface on Android and iOS for local Wi-Fi file sharing" /> | <img src="docs/screenshots/mobile-light.png" width="280" alt="AirBridge mobile light mode interface on Android and iOS with QR pairing and clipboard sync" /> |

</div>

---

## Getting Started

### Option 1: Standalone Download (Recommended, No Node.js Required)

Run AirBridge on your host computer without installing Node.js or cloning the repository. Receiver devices (Android, iOS, tablets, other laptops) need zero downloads and connect directly in any browser.

| Platform | Download (`v1.2.0`) | Compressed Size |
|:---|:---|:---:|
| macOS (Apple Silicon M1+) | [AirBridge-v1.2.0-macos-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-macos-arm64.tar.xz) | 19.2 MB |
| macOS (Intel x64) | [AirBridge-v1.2.0-macos-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-macos-x64.tar.xz) | 21.3 MB |
| Linux (x64) | [AirBridge-v1.2.0-linux-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-linux-x64.tar.xz) | 23.3 MB |
| Linux (ARM64) | [AirBridge-v1.2.0-linux-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-linux-arm64.tar.xz) | 22.5 MB |
| Windows (64-bit) | [AirBridge-v1.2.0-windows-x64.zip](https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-windows-x64.zip) | 26.2 MB |
| SHA-256 Checksums | [SHA256SUMS.txt](https://github.com/ursishant/airbridge/releases/download/v1.2.0/SHA256SUMS.txt) | < 1 KB |

- **Default LAN URL**: Opens `https://<LAN-IP>:5443` when HTTPS is enabled so phones and laptops can use secure-context APIs. HTTP on port 5050 remains available as a fallback.
- **Built-in SHA-256 Auto-Updater**: Checks `releases/latest` in the background 3 seconds after startup, verifies the archive against `SHA256SUMS.txt` over HTTPS, and installs new version tags automatically (set `AIRBRIDGE_DISABLE_AUTO_UPDATE=1` to disable).
- **Release Note**: Auto-updates trigger on published version tags. UI commits on `main` after `v1.2.0` are included in the next release tag.
- **ARM64 Linux (Raspberry Pi / ARM servers)**: Native `linux-arm64` standalone binaries are included starting with `v1.2.0`; you can also run the prebuilt multi-arch Docker image in [Option 3: Docker Compose](#option-3-docker-compose-self-hosted-linux--nas--homelab).
- See [downloads/README.md](downloads/README.md) for unsigned binary first-run notes and verification commands.

#### macOS First-Run ("Apple could not verify")

Standalone binaries are currently unsigned, so macOS Gatekeeper may block the first launch:

1. **Automatic stable installer (recommended):** Verifies `SHA256SUMS.txt`, installs `v1.2.0` to `~/.local/bin/airbridge-server`, clears `com.apple.quarantine`, applies an ad-hoc signature, and leaves login autostart disabled:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/ursishant/airbridge/v1.2.0/install.sh | bash
   ```
2. **Without Terminal:** Open AirBridge once and click **Done**, then go to **System Settings -> Privacy & Security**, scroll to **Security**, and click **Open Anyway**.
3. **Terminal (direct download):**
   ```bash
   # Use AirBridge-macos-x64 on Intel Macs
   xattr -d com.apple.quarantine ./AirBridge-macos-arm64
   # Or for the app bundle
   xattr -dr com.apple.quarantine /Applications/AirBridge.app
   ```

#### Experimental Beta: Pure-Go Engine (`go-beta-2` / `v2.0.0-beta.2`)

Try the preview rewrite of the AirBridge backend written in pure Go (`server-go/`, zero external Go dependencies) with the latest React UI embedded in a single binary (`5.8x` to `7.1x` smaller downloads than Node SEA `v1.2.0`). Published as a **pre-release** on tag [`go-beta-2`](https://github.com/ursishant/airbridge/releases/tag/go-beta-2), so `v1.2.0` stays the latest stable release and existing auto-updaters are unaffected.

| Platform | Beta Download (`v2.0.0-beta.2`) | Compressed Size | vs `v1.2.0` |
|:---|:---|:---:|:---:|
| macOS (Apple Silicon M1+) | [AirBridge-v2.0.0-beta.2-macos-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/download/go-beta-2/AirBridge-v2.0.0-beta.2-macos-arm64.tar.xz) | **3.3 MB** | -83.0% |
| macOS (Intel x64) | [AirBridge-v2.0.0-beta.2-macos-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/go-beta-2/AirBridge-v2.0.0-beta.2-macos-x64.tar.xz) | **3.6 MB** | -83.0% |
| Linux (ARM64) | [AirBridge-v2.0.0-beta.2-linux-arm64.tar.xz](https://github.com/ursishant/airbridge/releases/download/go-beta-2/AirBridge-v2.0.0-beta.2-linux-arm64.tar.xz) | **3.1 MB** | -86.0% |
| Linux (x64) | [AirBridge-v2.0.0-beta.2-linux-x64.tar.xz](https://github.com/ursishant/airbridge/releases/download/go-beta-2/AirBridge-v2.0.0-beta.2-linux-x64.tar.xz) | **3.6 MB** | -84.6% |
| Windows (64-bit) | [AirBridge-v2.0.0-beta.2-windows-x64.zip](https://github.com/ursishant/airbridge/releases/download/go-beta-2/AirBridge-v2.0.0-beta.2-windows-x64.zip) | **4.5 MB** | -82.7% |
| SHA-256 Checksums | [SHA256SUMS.txt](https://github.com/ursishant/airbridge/releases/download/go-beta-2/SHA256SUMS.txt) | < 1 KB | |

- **Opt-in Go beta installer (macOS / Linux):** Pass `--channel go-beta --tag go-beta-2` explicitly (installs to `~/.local/bin/airbridge-server`; add `--autostart` only if you want a login background service):
  ```bash
  curl -fsSL https://raw.githubusercontent.com/ursishant/airbridge/go-beta-2/install.sh | bash -s -- --channel go-beta --tag go-beta-2
  ```
- **Run side-by-side without replacing `v1.2.0`**:
  ```bash
  tar -xJf AirBridge-v2.0.0-beta.2-macos-arm64.tar.xz
  PORT=5051 HTTPS_PORT=5444 ./AirBridge-macos-arm64
  ```
- **Beta status**: Core HTTP/HTTPS, WebSockets, Room Directory, clipboard/chat, file vault, thumbnails, streaming ZIP, upload preflight, nested folders, resumable parallel chunks, Office PIN & room settings, diagnostics, network settings, native tray launching, share links & share-request SSE, and auto-updater work; only a few helpers (`POST /api/office/download-token`, `POST /api/host/stage`, `GET /api/battery`, `POST /api/update/apply-restart`, and pure-Go mDNS) are not ported yet. Unsigned beta binaries (macOS may require `xattr -d com.apple.quarantine` on first run). See [server-go/README.md](server-go/README.md) for architecture, API reference, and build instructions.

---

### Option 2: Run from Source (Node.js >= 22)

#### System Requirements
- **Host Operating System**: Windows 10/11 (64-bit), macOS 12+ (Apple Silicon or Intel), or Linux (Ubuntu, Debian, Fedora, Arch).
- **Linux Host Clipboard Tools (Optional)**: Install `wl-clipboard` (Wayland) or `xclip` (X11) for full Linux host text and image clipboard sync (`xsel` supports text only).
- **Node.js**: v22.0 or newer (tested in CI on Node.js 22).
- **Network**: All devices connected to the same local Wi-Fi router, office LAN switch, or mobile hotspot.

---

#### Step 1: Installation

```bash
# Clone the repository
git clone https://github.com/ursishant/airbridge.git
cd airbridge

# Install dependencies and build production frontend
npm run setup
```

---

#### Step 2: Running AirBridge

#### On Windows

**Option A: 24/7 Background Service (Recommended)**
```cmd
install-service-windows.bat
```
- Automatically registers AirBridge in the Windows Startup folder.
- Runs silently in the background consuming under 25MB RAM.
- To uninstall: run `uninstall-service-windows.bat`.

**Option B: Interactive Launcher (Command Prompt or PowerShell)**
```cmd
start.bat
```
Or with PowerShell:
```powershell
.\start.ps1
```

#### On macOS & Linux

**Option A: 24/7 Background Daemon (macOS)**
```bash
./install-service.sh
```
- Runs via native macOS `launchd`.
- To uninstall: run `./uninstall-service.sh`.

**Option B: Interactive Launcher**
```bash
./start.sh
```
Or directly:
```bash
npm start
```

---

### Option 3: Docker Compose (Self-Hosted Linux / NAS / Homelab)

Run AirBridge in an isolated, non-root container without installing Node.js or cloning the repository. Prebuilt multi-arch images (`linux/amd64` and `linux/arm64`) are published on **GitHub Container Registry** (`ghcr.io/ursishant/airbridge`) and **Docker Hub** (`ursishant/airbridge`), making Docker a convenient one-command install path for **ARM64 Linux** hosts (such as Raspberry Pi and ARM NAS devices) as well as x86_64 servers.

#### Quick Start (Prebuilt Multi-Arch Image)

Download [`docker-compose.yml`](docker-compose.yml) (or paste it directly into Portainer, Synology Container Manager, or Unraid) and start the stack:

```bash
# Download docker-compose.yml without cloning the repository
curl -fsSLO https://raw.githubusercontent.com/ursishant/airbridge/v1.2.0/docker-compose.yml

# Pull the matching amd64/arm64 image and start AirBridge in the background
docker compose up -d
```

AirBridge listens on `http://<HOST-IP>:5050` (HTTP) and `https://<HOST-IP>:5443` (self-signed HTTPS). Check container health with `docker compose ps`.

> **Image tags & local builds:** `docker-compose.yml` pulls `ghcr.io/ursishant/airbridge:latest` by default (Docker Hub `ursishant/airbridge:latest` and version tags such as `v1.2.0` or `v1.2` are also published on each release). To build locally from a cloned repository instead, comment out `image:` and uncomment `build: .` in `docker-compose.yml`.

When using Docker's default bridge networking, set `AIRBRIDGE_PUBLIC_URL` (and optionally `AIRBRIDGE_ALLOWED_ORIGINS` as a comma-separated list of extra origins, without wildcards) in `docker-compose.yml` so browser origin checks, WebSocket upgrades, pairing QR codes, and self-signed TLS certificate SANs use your host LAN IP instead of the container's bridge IP:

```yaml
environment:
  - AIRBRIDGE_PUBLIC_URL=http://192.168.1.50:5050
  - AIRBRIDGE_ALLOWED_ORIGINS=https://192.168.1.50:5443
```

#### Persistent Volumes

`docker-compose.yml` mounts three persistent volumes so uploads, room configuration, and self-signed TLS certificates survive container restarts and upgrades:

| Container Path | Environment Variable | Purpose |
|:---|:---|:---|
| `/data/uploads` | `AIRBRIDGE_UPLOADS_DIR` | Uploaded files and folders |
| `/data/config` | `AIRBRIDGE_DATA_DIR` | Room settings, device directory, and clipboard state |
| `/data/ssl` | `AIRBRIDGE_SSL_DIR` | Generated self-signed TLS certificate (`cert.pem`, `key.pem`) |

By default, Docker named volumes (`airbridge_uploads`, `airbridge_config`, `airbridge_ssl`) are used. If you switch to host bind mounts in `docker-compose.yml` (for example `./data/uploads:/data/uploads`), ensure the host directories are writable by UID/GID `1000` (the container's `node` user).

#### Upgrading

Pull the latest prebuilt image and recreate the container without losing your stored files, settings, or TLS certificate:

```bash
docker compose pull
docker compose up -d
```

#### Optional: Host Networking for mDNS (`.local`) Discovery on Linux

Docker bridge networking isolates multicast UDP traffic (`5353/udp`) and displays the container's bridge IP instead of your LAN IP. On Linux hosts, you can enable `.local` mDNS discovery and automatic LAN IP detection by editing `docker-compose.yml`:

1. Uncomment `network_mode: host`.
2. Comment out `hostname:` and the `ports:` section.
3. Restart with `docker compose up -d`.

#### Optional: Reverse Proxy

If you run AirBridge behind Nginx, Caddy, or Traefik, set `AIRBRIDGE_PUBLIC_URL` to your external HTTPS origin alongside `AIRBRIDGE_TRUST_PROXY=1` (and `DISABLE_HTTPS=1` if your proxy terminates TLS) in `docker-compose.yml`. Manage host-only settings from `http://localhost:5050` on the host machine; proxied public URLs are treated as remote clients and do not receive host privileges. You can also set `AIRBRIDGE_ALLOWED_ORIGINS` if you expose additional exact origins:

```yaml
environment:
  - AIRBRIDGE_TRUST_PROXY=1
  - DISABLE_HTTPS=1
  - AIRBRIDGE_PUBLIC_URL=https://airbridge.example.com
  # Optional additional exact origins (comma-separated, no wildcards):
  # - AIRBRIDGE_ALLOWED_ORIGINS=https://files.example.com
```

---

#### Step 3: Pairing Devices in the Office

1. On your host computer, open `http://localhost:5050` and view the pairing QR code.
2. Scan the QR code with any mobile camera (Android Camera, Google Lens, or iOS Camera).
3. For other office laptops or desktop PCs, enter the host computer's displayed LAN IP (e.g., `http://192.168.1.X:5050`) in any modern web browser.
4. Office Room PIN protection is on by default. Peers enter the 6-digit PIN shown on the host (or join automatically via the camera QR scan).

### Command-Line Interface (CLI)

AirBridge separates the standalone host server binary from the terminal transfer CLI so both can live on your `PATH` without conflict:

- **Standalone host server (`airbridge-server`):** Installed to `~/.local/bin/airbridge-server` by `install.sh` (or `server-go/install.sh`). Run `airbridge-server`, `airbridge-server --hidden`, or `airbridge-server --no-tray` to start the local server (`airbridge-server --help` lists supported server options).
- **Terminal transfer CLI (`airbridge`):** Provided by `bin/airbridge.js` (requires Node.js >= 22 from a cloned repository) for bidirectional transfers, live clipboard sync, and peer discovery against local or remote AirBridge hosts.

#### Installing the `airbridge` CLI

Link `bin/airbridge.js` onto your `PATH` from a repository checkout:

```bash
git clone https://github.com/ursishant/airbridge.git
cd airbridge
npm link
```

You can also run the CLI without linking globally via `node bin/airbridge.js <command>` (for example, `node bin/airbridge.js discover`).

#### CLI Usage

```bash
# Discover AirBridge servers on the local network via mDNS (_airbridge._tcp.local)
airbridge discover
airbridge discover --json --timeout 2000

# Save and reuse named host profiles (stored in ~/.config/airbridge/hosts.json)
airbridge hosts add studio --url http://192.168.1.20:5050
airbridge hosts default studio
airbridge hosts list

# Or pass credentials safely via environment variables (avoids exposing --pin in process lists)
export AIRBRIDGE_URL=http://192.168.1.20:5050
export AIRBRIDGE_PIN=1234

# Send files or folders and remember the remote host under an alias after success
airbridge send ./report.pdf ./slides --remember studio
airbridge send ./report.pdf --host-alias studio --device dev_abc123

# List shared files and folders
airbridge ls --host-alias studio

# Download a file, folder, or all shared items (with optional --zip or --overwrite)
airbridge get report.csv --out ./downloads --host-alias studio
airbridge get project --zip --out ./downloads
airbridge get --all --out ./downloads

# Stream a shared file directly to stdout
airbridge get report.csv --stdout | head -n 20

# Push or read synced clipboard text
airbridge clipboard "https://example.com" --host-alias studio
airbridge clipboard --get   # or: airbridge paste

# List connected peer IDs for targeted transfers
airbridge peers --host-alias studio

# Generate shell completions (Bash, Zsh, Fish)
airbridge completions bash > ~/.local/share/bash-completion/completions/airbridge
airbridge completions zsh > ~/.zsh/completions/_airbridge
airbridge completions fish > ~/.config/fish/completions/airbridge.fish
```

#### Shell Completions

AirBridge can generate static tab-completion scripts offline for Bash, Zsh, and Fish:

- **Bash**:
  ```bash
  # Persist for future shells (requires bash-completion)
  mkdir -p ~/.local/share/bash-completion/completions
  airbridge completions bash > ~/.local/share/bash-completion/completions/airbridge

  # Or load in your current shell / ~/.bashrc
  source <(airbridge completions bash)
  ```
- **Zsh**:
  ```zsh
  # Persist on fpath (ensure ~/.zsh/completions is in fpath before compinit)
  mkdir -p ~/.zsh/completions
  airbridge completions zsh > ~/.zsh/completions/_airbridge

  # Or evaluate directly in ~/.zshrc
  eval "$(airbridge completions zsh)"
  ```
- **Fish**:
  ```fish
  mkdir -p ~/.config/fish/completions
  airbridge completions fish > ~/.config/fish/completions/airbridge.fish
  ```

> **Note on `airbridge peers`:** Peer discovery opens a short-lived WebSocket connection to read the server `init` device list, filters out the CLI's own temporary `clientId`, and closes the socket immediately. Because it uses an ephemeral WebSocket handshake, it briefly appears as a room join and requires Node.js 22+ (global `WebSocket`) or installed `server/node_modules/ws` on Node.js 20.
>
> **Note on streaming folder uploads:** When `airbridge send` uploads folders over HTTP (remote hosts or local-staging fallback), it streams discovered small files in bounded `POST /api/upload` batches while directory traversal continues. Splitting a folder across multiple batches emits one server upload notification per batch, shows live transferred bytes/speed/file count without an upfront percentage bar or ETA until directory discovery finishes, and means a late directory-walk error (for example, a permission error on a deep subdirectory) leaves earlier completed batches on the server.

---

## How to Uninstall

If you ever wish to stop or completely remove AirBridge from your system:

### 1. Stop & Remove Background Auto-Start Service

- **On macOS**:
  ```bash
  ./uninstall-service.sh
  ```
  *Stops the background daemon, unloads `launchd`, removes `~/Library/LaunchAgents/com.airbridge.server.plist`, and frees port `5050`.*

- **On Windows**:
  ```cmd
  uninstall-service-windows.bat
  ```
  *Removes the startup task from `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup` and stops the background process.*

- **On Linux / Terminal Mode**:
  If running interactively (`./start.sh` or `npm start`), press `Ctrl + C` in your terminal.

### 2. Remove Repository & Saved Data (Optional)

- To remove the cloned project directory:
  ```bash
  rm -rf airbridge
  ```
- To remove received files from disk:
  - **macOS / Linux**: `rm -rf ~/Downloads/AirBridge`
  - **Windows**: Delete the `AirBridge` folder in your `Downloads` directory.

---

## File Storage Locations

- **Windows**: `%USERPROFILE%\Downloads\AirBridge` (or fallback to `./uploads`)
- **macOS**: `~/Downloads/AirBridge`
- **Linux**: `~/Downloads/AirBridge`

---

## System Architecture

```
+-------------------------------------------------------------------+
|                        Local Wi-Fi / LAN                          |
+-------------------------------------------------------------------+
        |                          |                         |
        v                          v                         v
+------------------+      +------------------+      +------------------+
|   Windows PC     |      |    MacBook       |      | Android / iPhone |
|  Host or Client  |      |  Host or Client  |      |   Mobile Client  |
|  (File Explorer) |      | (macOS Finder)   |      |  (Chrome/Safari) |
+------------------+      +------------------+      +------------------+
        |                          |                         |
        +--------------------------+-------------------------+
                                   |
                                   v
        +-------------------------------------------------------------+
        |                 AirBridge High-Speed Core                   |
        |  - Express / Node.js Engine                                 |
        |  - Multi-Client WebSocket Mesh (Unlimited or 1-100 Peers)   |
        |  - Resumable Chunked Streamer (10GB / 100GB / 1000GB)       |
        |  - Office Room PIN Authorization Gate                       |
        |  - Native OS Explorer / Finder Integration                  |
        +-------------------------------------------------------------+
```

- **Frontend**: React 19, TypeScript, Tailwind CSS, Framer Motion, Lucide Icons.
- **Backend**: Node.js, Express, WebSocket (`ws`), Multer, Archiver.
- **Security**: Rate limiting, CWE-22 strict path containment, argument array process execution.

---

## Security Model

1. **Subnet-Level Isolation**: Direct peer-to-peer traffic stays on the local network without routing through public cloud servers.
2. **Office Room PIN & Approval Gate**: Prevents unauthorized devices on shared office subnets from viewing, downloading, or uploading files, backed by constant-time PIN checks and HMAC-signed `httpOnly` session cookies.
3. **Cross-Site WebSocket Hijacking (CSWSH) & Spoofing Defense**: WebSocket upgrades enforce strict origin validation, block untrusted browser origins, reject forged system broadcast events, and bind device IDs to client IPs even when offline.
4. **Path Traversal Containment**: All file operations validate that resolved paths strictly start with the designated uploads directory boundary (`CWE-22`).
5. **Shell Injection Prevention**: All system process invocations (`explorer.exe`, `open`, `xdg-open`, `rundll32.exe`) use isolated argument arrays without shell interpolation.
6. **Brute-Force Rate Limiting**: Exponential lockout on PIN and WebSocket upgrade endpoints mitigates automated subnet guessing attacks.

---

## Comparison: AirBridge vs. AirDrop, LocalSend, PairDrop & Cloud Storage

| Feature | AirBridge (Self-Hosted) | Apple AirDrop | LocalSend | PairDrop / Snapdrop | Cloud Storage (Drive / Dropbox) |
|:---|:---|:---|:---|:---|:---|
| **Cross-Platform Support** | Windows, macOS, Android, iOS, Linux | Apple devices only | Windows, macOS, Android, iOS, Linux | Browser on all OS | All platforms |
| **Client App Required** | None (browser & QR code; optional standalone host & CLI) | Built-in (Apple only) | Native app on every device | None (browser) | App or login required |
| **Works Offline (No Internet)** | Yes (100% local Wi-Fi / LAN) | Yes (peer-to-peer) | Yes (local LAN) | Requires self-hosting for offline | No (requires internet upload) |
| **Folder Hierarchy Preservation** | Yes (1,000+ nested files, streaming ZIP) | Flattened or zipped | Yes | Limited by browser | Yes (after cloud sync) |
| **Shared Office Wi-Fi PIN & Approval** | Yes (6-digit PIN + Host Approval) | Contacts / Everyone only | Optional PIN | Pair rooms | Account-based |
| **Live Text & Image Clipboard Sync** | Yes (real-time WebSocket + search) | Universal Clipboard (Apple only) | Text only | No | No |
| **Peer Chat (Broadcast & 1:1 DM)** | Yes | No | No | No | No |
| **Guest Share Links & Upload Dropbox** | Yes (PIN, quota, expiry) | No | Link share mode | No | Yes |
| **Browser E2EE (AES-256-GCM)** | Yes (optional) | TLS/BLE | TLS | WebRTC DTLS | Vendor-dependent |

---

## Frequently Asked Questions (FAQ)

### How do I transfer files between MacBook, Windows, Android, iPhone, and Linux without cables?
Download the standalone AirBridge binary for your Mac, Windows PC, or Linux host from [downloads/README.md](downloads/README.md) (no Node.js required), or run `npm start` from source. Scan the displayed QR code with your Android phone or iPhone, or open the LAN IP URL (`http://<LAN-IP>:5050`) in any browser. Drag and drop files or folders to transfer immediately over Wi-Fi with no client app install.

### How is AirBridge different from LocalSend, Snapdrop, or PairDrop?
Unlike LocalSend, receiving phones and laptops do not need a native app installed: any browser joins instantly via QR code. Unlike hosted Snapdrop or PairDrop instances, AirBridge runs 100% offline on your own host machine and adds recursive 10GB, 100GB, and 1000GB folder beaming, live text and image clipboard sync, broadcast and 1:1 peer chat, Office Room PIN protection, guest share links, and a terminal CLI.

### Does AirBridge work without an internet connection?
Yes. AirBridge operates 100% locally over your Wi-Fi router, office LAN switch, or mobile hotspot. No files ever leave your local network or touch external cloud servers.

### Can I sync screenshots and images across my clipboard?
Yes. AirBridge syncs both UTF-8 text and clipboard images (PNG, JPEG, WebP, GIF) in real time with history search, preview lightbox, and per-item deletion. On Linux desktop hosts, install `wl-clipboard` (Wayland) or `xclip` (X11) for full host text and image clipboard sync (`xsel` only supports text sync).

### What is the maximum file size AirBridge supports?
AirBridge has no fixed 10GB or 100GB cap. 10GB, 100GB, and 1000GB files and folders transfer when the receiving disk has enough free space. The practical desktop ceiling is about 62.5TB per file because of the chunk limit; 1PB transfers are not supported.

### Is AirBridge safe to use on shared office or co-working Wi-Fi?
Yes. **Office Room Protection** is enabled by default and requires the 6-digit Room PIN shown on the host, plus optional **Host Approval**, before any peer on the same Wi-Fi subnet can access files, chat, or clipboard history. For sensitive transfers, open the HTTPS URL and enable optional browser-side `AES-256-GCM` encryption (`PBKDF2-SHA256`, 310,000 iterations).

---

## iOS Share Sheet Shortcut

Because iOS Safari does not implement the Web Share Target API (`share_target`), iPhone and iPad users can send photos, files, URLs, and text directly to AirBridge from the native iOS Share Sheet using an Apple Shortcut backed by a scoped upload token (so your Room PIN is never stored in Shortcuts):

1. Open AirBridge in **iOS Safari** and tap **Share Sheet** on the install banner to mint a scoped **Shortcut Token** and copy your **Upload URL** (`http://<LAN-IP>:5050/api/shortcut-share` or your HTTPS URL).
2. Open **Apple Shortcuts**, tap **+**, and enable **Show in Share Sheet** for **Images**, **Files**, **URLs**, and **Text**.
3. Add **Get Contents of URL**:
   - **URL**: your copied Upload URL (`/api/shortcut-share`)
   - **Method**: `POST`
   - **Headers**: `X-AirBridge-Shortcut-Token` set to your minted Shortcut Token
   - **Request Body**:
     - For photos/files: **Form** with key `files` (type **File**) set to **Shortcut Input**
     - For links/text: **JSON** with keys `text` and/or `url` set to **Shortcut Input**
4. *(Optional deep-link handoff)* Add **Get Dictionary Value** for key `deepLink` from **Contents of URL**, then add **Open URLs** pointing to `http://<LAN-IP>:5050` + `deepLink` so AirBridge opens directly to the **Files**, **Clipboard**, or **Chat** tab.

> **Security:** Shortcut tokens are scoped exclusively to `POST /api/shortcut-share`, respect Office Room PIN / Host Approval and peer upload permissions, and are immediately invalidated whenever the host rotates Office sessions or revokes the device.

---

## Keyboard Shortcuts

| Key | Function |
|:---|:---|
| `Cmd + K` / `Ctrl + K` | Open Command Palette |
| `Enter` | Send message in Peer Chat |
| `Escape` | Close active modal or collapse Dynamic Island |
| `Ctrl + Enter` / `Cmd + Enter` | Sync clipboard text |

---

## Documentation & Community

- [Standalone Downloads](downloads/README.md) for single-file macOS, Windows, and Linux builds (under 30 MB, no Node.js required)
- [Security Policy](SECURITY.md) for vulnerability reporting and security architecture notes
- [Accessibility Statement](ACCESSIBILITY.md) covering WCAG 2.2 AA contrast, keyboard navigation, and RTL support
- [Contributing Guide](CONTRIBUTING.md) and [Code of Conduct](CODE_OF_CONDUCT.md)
- [GitHub Releases](https://github.com/ursishant/airbridge/releases/latest) for verified standalone binaries and checksums

## Contributing

Contributions and feedback are welcome:

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/improvement`)
3. Commit your changes (`git commit -m 'feat: improve folder streaming'`)
4. Push to the branch (`git push origin feature/improvement`)
5. Open a Pull Request

---

## License

Distributed under the **Apache-2.0 License**. See [LICENSE](LICENSE) for details.

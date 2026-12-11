<p align="center">
  <img src="docs/brand/airbridge-emblem.svg" width="72" alt="">
</p>

<h1 align="center">AirBridge</h1>

<p align="center">
  <strong>Files, folders, clipboard, and chat — across your local network.</strong><br>
  <sub>One host. Browser clients. No cloud account or relay.</sub>
</p>

<p align="center">
  <a href="https://github.com/ursishant/airbridge/actions/workflows/ci.yml"><img src="https://github.com/ursishant/airbridge/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://github.com/ursishant/airbridge/actions/workflows/codeql.yml"><img src="https://github.com/ursishant/airbridge/actions/workflows/codeql.yml/badge.svg?branch=main" alt="CodeQL status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="Apache 2.0 license"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#optional-macos-browser-extension">Browser extension</a> ·
  <a href="#privacy-and-security">Privacy &amp; security</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/desktop-dark.png">
    <img src="docs/screenshots/desktop-light.png" width="100%" alt="AirBridge transfer dashboard on a desktop">
  </picture>
</p>

<p align="center"><sub>Start AirBridge on one computer. Join from the devices already in your hands.</sub></p>

---

## A small bridge between your devices

AirBridge is a self-hosted local network app. One computer runs the server and stores incoming files. Phones and other computers connect through a browser to transfer files, share clipboard text, chat, and manage the room.

It is designed for the simple handoff: move something from one screen to another without making a cloud account or installing an app on every device.

| **Move** | **Keep in sync** | **Coordinate** |
| --- | --- | --- |
| Send files and folders; keep their folder structure. | Share clipboard text and recent history. | Chat with devices in the room and see who's connected. |

Hosts can also set room permissions, limit the number of participants, require a Room PIN or host approval, and share selected files with limits.

## How it works

```mermaid
flowchart LR
    Phone["Phone<br/>browser"]
    Host["Host computer<br/>AirBridge server + file storage"]
    Laptop["Laptop<br/>browser"]

    Phone <--> Host
    Laptop <--> Host
```

The host and connected devices communicate over the same Wi-Fi or LAN. The host is the server; transfers are not relayed through an AirBridge cloud service.

## Quick start

### You need

- A host computer running Windows, macOS, or Linux.
- Node.js 20.19+ or 22.12+ and npm.
- A modern browser on each connected device.
- A local network that lets the devices reach the host.

Internet access is needed to download npm dependencies. After setup, AirBridge can be used on the local network without internet access.

### 1. Install

```bash
git clone https://github.com/ursishant/airbridge.git
cd airbridge
npm run setup
```

The setup command installs the server and frontend dependencies and builds the browser app.

### 2. Start the host

```bash
npm start
```

Open http://localhost:5050 on the host computer. The terminal also prints the local network address and a QR code.

On Windows, you can also start with start.bat or start.ps1. On macOS or Linux, use ./start.sh.

### 3. Join from another device

Scan the QR code, or open the host's printed local URL in a browser on a phone or computer connected to the same network.

The host listens on port 5050 by default. Keep it awake and connected while other devices are using AirBridge.

## Optional macOS browser extension

The extension adds a toolbar popup with a custom **On / Off** switch for the AirBridge server. Install it on the host Mac; phones and other computers still join in their browsers.

> [!NOTE]
> The native messaging helper currently supports macOS. The extension can be loaded in Chrome 116+ and compatible Chromium browsers. The installer registers the helper with Chrome and with installed Edge, Brave, or Chromium browsers.

1. Install dependencies and build AirBridge from the repository folder:

   ```bash
   npm run setup
   ```

2. Install the native host helper:

   ```bash
   bash extension/install-host-macos.command
   ```

3. In Chrome, open chrome://extensions, enable **Developer mode**, choose **Load unpacked**, and select the repository's extension/ folder.
4. Click the AirBridge toolbar icon. Turn the switch on to start the server and open the dashboard; turn it off to stop the extension-managed server.

If the extension was already loaded, reload it on chrome://extensions after setting up the helper. Keep the repository folder in the same location because the helper uses that path to launch the server. If you start AirBridge separately from a terminal or service script, stop it from that launcher.

The extension is currently distributed as an unpacked folder, not through the Chrome Web Store. After changing frontend code, rebuild its dashboard with npm run build:extension and reload the extension.

## The everyday details

### Your files

Incoming files are stored on the host in:

- macOS and Linux: ~/Downloads/AirBridge
- Windows: %USERPROFILE%\Downloads\AirBridge

Set AIRBRIDGE_UPLOADS_DIR before starting the server to choose another folder. Files downloaded by a peer go to that device's browser download location.

There is no low fixed per-file upload cap. The practical limit depends on the host's free space, filesystem, and browser/device support. Uploads use chunks of up to 64 MiB; the server checks available space before each request with a 256 MiB safety margin. Concurrent transfers can still consume free space. Large downloads may be limited by the receiving browser or mobile device.

Temporary upload chunks live in the operating system's temporary folder and are cleaned up automatically if a transfer is abandoned.

### Your room

The host controls the room name, participant limit, and whether uploads, clipboard sharing, and chat are available. Selected files can also be limited to specific devices, an expiry time, or a download count.

On a shared or untrusted network, hosts can enable Room Protection with a PIN and require approval for new devices.

### Your data

Chat and clipboard history are stored on the host in AirBridge application data:

| System | Default location |
| --- | --- |
| macOS | ~/Library/Application Support/AirBridge |
| Windows | %APPDATA%\AirBridge |
| Linux | $XDG_CONFIG_HOME/airbridge, or ~/.config/airbridge |

## Privacy and security

- AirBridge does not need a cloud account or relay; the host and peers communicate over the local network.
- The host server listens on its network interfaces. A device that can reach the host may access the room while protection is off.
- The default local address uses HTTP. A local HTTPS address may also be available when certificate setup succeeds; the generated certificate is self-signed and may prompt a browser warning.
- Keep the host firewall enabled, use AirBridge on networks you trust, and do not expose its port to the public internet.

## Keep AirBridge running

For normal use, leave npm start running in a terminal and press Ctrl+C when you are finished.

| Host | Start at login | Remove |
| --- | --- | --- |
| macOS | ./install-service.sh | ./uninstall-service.sh |
| Windows | install-service-windows.bat | uninstall-service-windows.bat |
| Linux | Run npm start in a terminal | Press Ctrl+C |

## More screens

<details>
<summary>View clipboard, chat, mobile, and security screens</summary>

| Clipboard and chat | Mobile | Room security |
| --- | --- | --- |
| <img src="docs/screenshots/chat-dark.png" width="340" alt="AirBridge chat view"> | <img src="docs/screenshots/mobile-dark.png" width="180" alt="AirBridge mobile view"> | <img src="docs/screenshots/office-security-modal.png" width="340" alt="AirBridge Room Protection settings"> |

</details>

## Development

```bash
npm start
npm run build
npm run build:extension
npm --prefix server test
npm --prefix frontend run lint
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute, [SECURITY.md](SECURITY.md) to report a security issue, and [LICENSE](LICENSE) for the Apache-2.0 terms.

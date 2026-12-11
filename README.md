# AirBridge

Share files, folders, clipboard text, and messages between devices on the same local network. One computer runs the AirBridge server; other devices join from a browser. AirBridge does not require a cloud account or relay.

[![CI](https://github.com/ursishant/airbridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ursishant/airbridge/actions/workflows/ci.yml)
[![CodeQL](https://github.com/ursishant/airbridge/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/ursishant/airbridge/actions/workflows/codeql.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

![AirBridge transfer dashboard](docs/screenshots/desktop-dark.png)

## What AirBridge does

- Transfers files and folders through a browser, with progress, chunked uploads, and retry handling.
- Keeps received files in a shared folder on the host computer; peers download files to their own browser download location.
- Shares clipboard text and chat messages with connected devices in real time.
- Provides room controls for the room name, participant limit, and upload, clipboard, and chat permissions.
- Supports optional Room PIN protection, host approval, and sharing files with selected devices.
- Includes a Tools view for actions such as ringing a connected phone and playing a sound on the host.

AirBridge uses a host-and-browser model: connected devices send requests to the host computer. File transfers and room messages do not pass through an AirBridge cloud service.

## How it works

1. Start AirBridge on one computer.
2. Connect phones and other computers to the same Wi-Fi or LAN.
3. Scan the pairing QR code or open the host's local network address in a browser.

The server listens on port 5050 by default and prints the local address when it starts. The host must stay awake and connected to the network while other devices are using it.

## Quick start

### Requirements

- Windows, macOS, or Linux for the host computer.
- Node.js 20.19+ or 22.12+ and npm.
- A modern browser on each connected device.
- The host and connected devices must be able to reach each other on the local network.

Internet access is needed to install npm dependencies. Once installed, AirBridge can be used on a local network without internet access.

### Install and run

    git clone https://github.com/ursishant/airbridge.git
    cd airbridge
    npm run setup
    npm start

npm run setup installs the server and frontend dependencies and builds the browser app. npm start runs the host server. Open http://localhost:5050 on the host, or use the QR code and local network address printed in the terminal to connect other devices.

Windows users can also run start.bat or start.ps1. macOS and Linux users can run ./start.sh.

### Connect another device

- Scan the QR code shown by AirBridge, or
- Open the host's printed local URL (for example, http://192.168.1.25:5050) on a phone or computer on the same network.

The extension is not needed on connected phones or peer computers.

## Optional Chrome extension for the host

The extension adds a toolbar popup with a custom On/Off switch for the local AirBridge server. Install it on the host computer only; other devices continue to connect through their browser.

The native host helper currently supports macOS. The extension can be loaded in Chrome and compatible Chromium browsers; the setup script registers the helper with Chrome and with installed Edge, Brave, or Chromium browsers.

1. From the repository folder, install dependencies and build the app if you have not already:

       npm run setup

2. Install the macOS native messaging helper:

       bash extension/install-host-macos.command

3. In Chrome, open chrome://extensions, turn on Developer mode, select Load unpacked, and choose the repository's extension/ folder.
4. Click the AirBridge toolbar icon and use the switch to start or stop the extension-managed server. When it is on, use Open dashboard to open AirBridge.

If the extension is already loaded, reload it from chrome://extensions after installing the helper. Keep the repository in its current location; the helper uses that path to launch the server. To rebuild the extension dashboard after frontend changes, run npm run build:extension, then reload the extension.

The extension is currently loaded as an unpacked development extension; it is not distributed through the Chrome Web Store. The extension's switch controls the service it starts. If you started AirBridge separately from a terminal or service script, stop it from that launcher instead.

## Features

| Area | Includes |
| --- | --- |
| Transfer | File and folder uploads, downloads, folder structure preservation, progress, and ZIP downloads |
| Clipboard | Shared clipboard history and sending text between connected devices |
| Chat | Real-time room messages |
| Room controls | Room name, participant limit, and upload, clipboard, and chat permissions |
| Access | Optional Room PIN, host approval, and per-file recipient, expiry, and download limits |
| Tools | Ring a connected phone, play a sound on the host, and open a URL on the host |

Browser and operating-system support varies. Clipboard access, folder selection, large downloads, and device actions depend on the browser and device.

## Files and transfer limits

Received files are stored on the host in:

- macOS and Linux: ~/Downloads/AirBridge
- Windows: %USERPROFILE%\Downloads\AirBridge

Set AIRBRIDGE_UPLOADS_DIR before starting AirBridge to choose a different storage folder.

AirBridge does not impose a small fixed per-file quota. Practical limits depend on free space on the host, the host filesystem, and the sender and receiver browsers. Uploads are sent in chunks; the server accepts chunks up to 64 MiB and checks free space for each request using a 256 MiB safety margin. Concurrent uploads can still consume available storage. Large downloads can be limited by browser or mobile-device behavior.

Temporary chunks are stored in the operating system's temporary folder and abandoned chunks are cleaned up automatically.

## Privacy and security

- AirBridge does not require a cloud account or cloud relay. The host and peers communicate over the local network.
- The server listens on the host's network interfaces. Devices that can reach it may access the room while protection is disabled.
- Room PIN protection is off by default. On a shared or untrusted Wi-Fi network, enable Room Protection and consider requiring host approval for devices.
- The default local address uses HTTP. The server may also provide a local HTTPS address when certificate setup is available; browsers may show a warning for its self-signed certificate.
- Keep the host firewall enabled, allow access only on networks you trust, and do not expose the AirBridge port to the public internet.

Chat and clipboard history are stored in the host's AirBridge application data. The default application data locations are:

- macOS: ~/Library/Application Support/AirBridge
- Windows: %APPDATA%\AirBridge
- Linux: $XDG_CONFIG_HOME/airbridge, or ~/.config/airbridge when XDG_CONFIG_HOME is not set

## Run in the background

These scripts are optional. Running npm start in a terminal is enough for normal use.

| Host | Install/start at login | Remove |
| --- | --- | --- |
| macOS | ./install-service.sh | ./uninstall-service.sh |
| Windows | install-service-windows.bat | uninstall-service-windows.bat |
| Linux | Run npm start in a terminal | Press Ctrl+C |

## Development

    npm start                         # Start the server
    npm run build                     # Build the web app
    npm run build:extension           # Build the extension dashboard
    npm --prefix server test          # Run server tests
    npm --prefix frontend run lint    # Lint the frontend

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [SECURITY.md](SECURITY.md) to report a security issue.

## License

AirBridge is available under the [Apache-2.0 License](LICENSE).

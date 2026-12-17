# AirBridge Standalone

This is an independent Manifest V3 build. It reuses the original project's logo, icon files and directory traversal utility at build time. The installed product has no runtime dependency on that project, a server process, a fixed extension ID or any service for exchanging connection details.

## Use the packaged extension

Choose the AirBridge toolbar icon. On one device create an invite. The second device can open the extension or a standalone guest document. Send it the invitation HTML from the pairing screen, or give it the reusable guest page and share the invitation code separately. An invitation contains temporary connection information. Exchange the reply privately and check the six digits in both windows.

For local testing, extract the versioned ZIP into a separate permanent folder and choose that folder with **Load unpacked** at `chrome://extensions`. Chrome reads that small directory while the unpacked extension is installed. The Web Store handles its own copy on installation. Keep the original installation separate if you use the older host-based rooms.

## Build and test

From the repository root with the frontend dependencies installed and the zip utility available, run `node frontend/standalone/build.mjs`. Outputs are confined to `store/standalone`. The versioned ZIP is the upload. The guest file, screenshots and listing are separate. The source and check runner stay outside the ZIP.

Run `node frontend/standalone/check.mjs` and open the printed local URL in Chrome. This runs a real two-peer WebRTC test, with no external ICE servers. The optional `#transport` URL fragment instead tests the transfer protocol over MessageChannel where UDP is unavailable. That mode cannot verify network pairing.

## Model and limits

- WebRTC exchanges private LAN or mDNS host candidates via the two codes. Each pairing is for one device pair. There is no automatic LAN discovery, persistent shared vault or background clipboard monitor in this build.
- Both browsers must be able to reach each other. Camera scanning needs BarcodeDetector support and user permission. Copy and paste works without a camera. Some mobile browsers cannot open an HTML file as an interactive document.
- Keep the tab open. Chat and manually shared clips are session-only. Each direction supports one active transfer. A recipient can decline before any contents are sent. Files use 16 KiB messages, bounded flow control and an exact length check.
- Save as streams directly where supported. Receive holds up to 256 MiB of downloadable blobs per session. Multi-file transfers use a streaming ZIP with UTF-8 paths and CRCs. Empty directories are not captured by browser file inputs.

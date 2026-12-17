# AirBridge Chrome Web Store listing

**Name:** AirBridge
**Category:** Productivity
**Language:** English
**Short description:** Open AirBridge on your Mac and share files with nearby devices over local Wi-Fi.

## Detailed description

Share files between your Mac, Windows PC, Android phone, iPhone, or Linux device on the same Wi-Fi network. AirBridge opens a local dashboard on the host Mac; other devices join through a browser using the local address or QR code.

- Send files and folders across your local network.
- Share text through clipboard sync, with a pause control for Live Clip.
- Chat with connected devices and manage room access, PIN, and permissions.
- Start or stop the local AirBridge service from the toolbar popup.

**Host setup:** The Chrome extension currently requires a Mac host, Node.js, and a one-time installation of the AirBridge native helper from the open-source project. Download the project at https://github.com/ursishant/airbridge, run `npm run setup`, then run `bash extension/install-host-macos.command YOUR_EXTENSION_ID` with the ID shown in Chrome's extension details. Keep that project folder on the host Mac. Receiving devices use their browsers and do not need the extension. The service stays on your local network; do not expose its port to the public internet.

AirBridge is free and open source. Files and clipboard content travel between devices through your Mac on the local network, without a cloud upload or account.

**Homepage:** https://github.com/ursishant/airbridge
**Support:** https://github.com/ursishant/airbridge/issues
**Privacy policy:** Publish `PRIVACY.md` at a publicly accessible URL, then use that URL in the dashboard. Suggested URL: https://github.com/ursishant/airbridge/blob/main/store/chrome-web-store/PRIVACY.md

## Privacy practices form

**Single purpose:** Start and control a local AirBridge file-sharing session from Chrome and open its dashboard.

**clipboardRead:** Reads clipboard text for user-controlled Live Clip synchronization between devices in the local room.

**clipboardWrite:** Copies selected text received from another device to the host clipboard.

**nativeMessaging:** Communicates with the separately installed macOS native helper to start, stop, and check the local server.

**http://localhost/*:** Connects the extension dashboard to the AirBridge server running on the host computer, currently on port 5050. No remote web-page access is requested.

**Data disclosure:** File contents, clipboard text, messages, and device names can be processed by the user's local AirBridge host to deliver the requested sharing features. They are not sent to the developer by the extension. Review the dashboard's actual data collection checkboxes against the current server behavior before certification. Do not claim that no data is handled merely because it remains local.

**Distribution:** Free; public; English; mature content: no.

## Submission checklist

1. Upload `AirBridge-Chrome-Web-Store-v1.1.0.zip`, which contains `manifest.json` at ZIP root without a `key` field. Google assigns the store extension ID. Record the ID shown in the dashboard after upload.
2. Upload `small-promo.png`, `screenshot-dashboard.png`, and the 128-pixel icon from the extension. The optional `marquee-promo.png` is included.
3. Host the privacy policy at the URL entered in the dashboard and confirm it matches the released server behavior.
4. After the store assigns an ID, run `bash extension/install-host-macos.command YOUR_EXTENSION_ID` from the current project checkout on the host Mac. Re-run it if the ID changes. Verify a clean Mac install with the published extension and the separate helper. A Web Store ZIP cannot install a macOS native messaging host by itself.
5. Complete developer account registration, payment, privacy certification, distribution, and review submission in the Chrome Web Store Developer Dashboard.

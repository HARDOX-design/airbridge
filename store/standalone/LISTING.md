# AirBridge 2.0.0 for the Chrome Web Store

Upload `AirBridge-Standalone-v2.0.0.zip`. Its manifest supplies the name and summary. The `unpacked` directory contains the same release for local testing.

## Store description

Send a folder to another laptop or move text between nearby devices on the same Wi-Fi. AirBridge connects two browsers directly. The Chrome extension includes everything you need to start. No companion app, account or local server is required.

Choose Create invite on one device and Join with code on the other. Exchange the invite and reply by scanning the codes inside AirBridge or by copying them privately. Check that both screens show the same six digits, then confirm on each device.

• Send files and photos in either direction. The recipient chooses what to accept.
• Transfer a folder or multiple files as one ZIP, including nested file paths.
• Share a note, paste clipboard text or chat with the other device.
• Show short text or a link as a QR code for a phone camera without pairing.

Your guest can use a second copy of the extension or open a guest HTML file you export and share. They need a browser that can run local HTML and WebRTC. Some phone file viewers only show a preview. Keep both tabs open during transfers. Networks that isolate devices can prevent pairing.

Where available, choose Save as to stream a large file directly to disk. Receive holds downloads in the session up to a combined 256 MiB. Save your files before closing the tab.

## Dashboard notes

- Name and language · AirBridge, English.
- Distribution · Free, public. Suggested category · Productivity or the closest available tools category.
- Single purpose · Exchange files and text directly between two nearby devices that explicitly pair.
- Permissions · No manifest permissions, host access, content scripts or native messaging. Copy uses a user gesture. The optional scanner asks for camera access only while scanning.
- Remote code · No. All code for the dashboard and exported guest page ships inside this package.
- Data handling · Pairing codes contain temporary connection credentials, local network candidates and fingerprints. A verified peer sees the device name, file offers, accepted file contents, shared text and chat. The scanner processes frames locally. AirBridge operates no storage, relay or analytics endpoint. Reflect the direct exchange with the other device when filling out user data disclosures.
- Homepage · https://github.com/ursishant/airbridge
- Support · https://github.com/ursishant/airbridge/issues
- Privacy · Publish the accompanying `PRIVACY.md` at a public URL and verify that URL before submitting. The previous extension policy describes a different build.

## Reviewer steps

1. Select the toolbar icon. Choose Get the guest page and download it. Open the HTML in a second Chrome window on the same machine or a compatible browser on another device on the same Wi-Fi.
2. Select Create invite in the extension. In the guest window select Join with code, paste the invite, and select Join.
3. Copy the reply back to the first window, select Connect and confirm the matching six digits in both windows.
4. Choose Files in one window and approve with Receive in the other. Use Download to save the result. Try Clipboard and Chat in the other direction.
5. Disconnect. No login, command line, helper installation or test credentials are needed.

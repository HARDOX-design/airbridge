# AirBridge Go Backend (`server-go/`)

Pure-Go rewrite of the AirBridge host server targeting a **single native binary** (`3.1 MB` to `4.5 MB` compressed) with the full React frontend embedded and **zero external Go dependencies** (Go `1.25` standard library only).

This engine ships as the **`go-beta-2` (`v2.0.0-beta.2`) pre-release** and lives side-by-side with the existing Node.js server (`server/`), which remains the default `v1.2.0` release until full parity is verified. See [MIGRATION.md](MIGRATION.md) for phase history and the remaining pre-switchover checklist.

## Why Go?

In the Node.js SEA standalone build (`v1.2.0`), roughly `94%` of the binary (`71.27 MB` out of `75.7 MB` on macOS arm64) is the bundled Node.js runtime, while AirBridge itself is only `4.43 MB`. Moving the host backend to pure Go eliminates the JS runtime overhead without changing the React frontend or the HTTP/WebSocket protocol.

| Target | Node SEA `v1.2.0` | Go Beta 2 (`v2.0.0-beta.2`) | Reduction |
|:---|---:|---:|---:|
| `macos-arm64` | `19.2 MB` | **`3.3 MB`** (`3,424,684 B`) | `-83.0%` (`5.9x` smaller) |
| `macos-x64` | `21.3 MB` | **`3.6 MB`** (`3,792,612 B`) | `-83.0%` (`5.9x` smaller) |
| `linux-arm64` | `22.5 MB` | **`3.1 MB`** (`3,302,104 B`) | `-86.0%` (`7.1x` smaller) |
| `linux-x64` | `23.3 MB` | **`3.6 MB`** (`3,767,244 B`) | `-84.6%` (`6.5x` smaller) |
| `windows-x64` | `26.2 MB` | **`4.5 MB`** (`4,766,678 B`) | `-82.7%` (`5.8x` smaller) |

All beta archives include the latest embedded React UI (all 8 languages) plus `airbridge-go-release.json` and SLSA build provenance attestations.

## Quick Start

### Prerequisites

- **Go**: `1.25` or newer (tested with `go1.27.4` on macOS arm64).
- **Node.js `>= 22`**: Only needed if you want to rebuild the React frontend (`frontend/`).

### Run Side-by-Side (Does Not Touch Port `5050`)

```bash
cd server-go
PORT=5051 HTTPS_PORT=5444 \
  AIRBRIDGE_PUBLIC_DIR=../server/public \
  AIRBRIDGE_UPLOADS_DIR=/tmp/ab-uploads \
  AIRBRIDGE_DATA_DIR=/tmp/ab-data \
  go run ./cmd/airbridge
```

Open `http://localhost:5051` (or the LAN IP printed in the startup banner). If `AIRBRIDGE_PUBLIC_DIR` is omitted and the binary was not built with `-tags embed_ui`, the server still exposes all HTTP/WebSocket APIs and serves a minimal status page at `/`.

### Run Tests & Cross-Platform Vet

```bash
cd server-go
go vet ./...
GOOS=windows GOARCH=amd64 go vet ./...
GOOS=linux GOARCH=amd64 go vet ./...
go test -race -v ./...
```

### Build All 5 Standalone Archives

```bash
# 1. Build the React frontend first (writes to ../server/public)
npm --prefix frontend ci --ignore-scripts
npm --prefix frontend run build

# 2. Cross-compile and package all 5 targets with the UI embedded
cd server-go
VERSION=2.0.0-beta.1 PUBLIC_SRC=../server/public ./scripts/build.sh
```

`scripts/build.sh` copies `PUBLIC_SRC` into `internal/embedui/web/` (ignored by git and deleted on exit via `trap`), builds each target with `CGO_ENABLED=0 -tags embed_ui -trimpath -ldflags="-s -w"`, compresses archives with `XZ_OPT=-9` / `zip -9`, and writes `dist/SHA256SUMS.txt`.

### macOS First-Run (Gatekeeper)

Because standalone binaries are currently unsigned, `server-go/install.sh` removes `com.apple.quarantine` and applies an ad-hoc signature automatically. If you run a downloaded archive directly and macOS displays **"Apple could not verify"**:

1. Click **Done**, open **System Settings -> Privacy & Security**, scroll to **Security**, and click **Open Anyway**.
2. Or remove quarantine in Terminal: `xattr -d com.apple.quarantine ./AirBridge-macos-arm64` (use `AirBridge-macos-x64` on Intel Macs, or `xattr -dr com.apple.quarantine /Applications/AirBridge.app` for the app bundle).

### Menu Bar / Tray Helper (Optional)

On macOS, Windows, and Linux desktops, `cmd/airbridge` automatically launches the lightweight native `airbridge-tray` helper if it is installed next to the `airbridge` binary, in `/Applications/AirBridge.app/Contents/MacOS/airbridge-tray`, in `~/.local/bin/airbridge-tray`, or specified via `AIRBRIDGE_TRAY_PATH`. The menu provides quick status, **Open AirBridge**, **Copy LAN URL**, **Copy Room PIN**, **Clipboard Settings** (`Sync Host Clipboard`, `Exclude Passwords`, `Allow Room Clipboard`), **Launch at Startup**, and **Quit AirBridge**. Disable with `--no-tray` or `AIRBRIDGE_NO_TRAY=1`.

Build the native macOS menu bar helper (~50 KB):

```bash
node tools/tray-helper/build.mjs --target macos-arm64 --out ~/.local/bin/airbridge-tray
```

## Architecture Overview

```mermaid
flowchart LR
  Client["Browser / Mobile / CLI"] -->|HTTP / HTTPS / WS| Server["internal/httpapi"]
  Server --> Security["internal/security<br/>PIN, Approval, Cookies"]
  Server --> Vault["internal/vault<br/>os.Root File Store & ZIP"]
  Server --> Uploads["internal/uploads<br/>Resumable Chunks"]
  Server --> Shares["internal/share<br/>Scoped Links & ABENC2"]
  Server --> Clips["internal/clipimg<br/>Image Clips"]
  Server --> Hub["internal/hub + internal/ws<br/>RFC 6455 Realtime"]
  Hub --> State["internal/state<br/>Chat, Clipboard, Settings"]
  Server --> Persist["internal/persist<br/>Atomic state.json"]
  Main["cmd/airbridge"] --> TLS["internal/tlscert<br/>ECDSA P-256"]
  Main --> Updater["internal/updater<br/>SHA-256 Auto-Update"]
  Main --> Embed["internal/embedui<br/>go:embed web/"]
  Main --> Server
```

### Package Layout

| Path | Responsibility |
|:---|:---|
| `cmd/airbridge/main.go` | Startup orchestration: cleans `.old` updater binary, opens stores, restores `state.json`, binds dual HTTP/HTTPS listeners, schedules 5-min expiry/chunk reaper and 3s delayed update check, handles graceful shutdown. |
| `internal/config` | Loads runtime settings from environment variables and holds build-time `Version` (`-ldflags -X`). |
| `internal/netinfo` | Detects primary LAN IPv4, all interface IPs, hostname, `.local` name, and OS metadata. |
| `internal/vault` | `os.Root`-confined file vault (`List`, `OpenFile`, `Delete`, `SaveStreamRel` with nested directories and `auto_suffix`/`overwrite`/`skip` policies, `Exists`, streaming store-only ZIP, `FolderManifestFiltered`, `StatEntry`, `Rename`). |
| `internal/uploads` | `os.Root`-confined resumable chunk manager (`<dataDir>/chunks`). Streams chunks to disk, merges in order through `io.Pipe` directly into `vault.SaveStreamRel`, and reaps stale uploads after 24h. |
| `internal/diskinfo` | Cross-platform free/available space (`syscall.Statfs` on Unix, `GetDiskFreeSpaceExW` on Windows) reserving a `64 MiB` safety margin. |
| `internal/ws` | Pure-stdlib RFC 6455 server (`maxPayload` `512 KiB`, masking, fragmentation, ping/pong, close frames, UTF-8 validation, Section 1.3 handshake vector tested). |
| `internal/state` | Thread-safe in-memory room state: clipboard (`20` pinned + `50` unpinned), chat (`200` messages with 1:1 isolation and attachment sanitization), and `RoomSettings`. |
| `internal/clipimg` | `os.Root`-confined clipboard image store with magic-byte sniffing (PNG, JPEG, WebP, GIF), `10 MiB` cap, and orphan pruning. |
| `internal/hub` | Realtime WebSocket hub managing presence, `RoomDirectoryEntry` (`deviceId`, `roomAlias`, `isPinned`, `isOnline`), deduplicated `devices_update` broadcasts, clipboard/chat/ring/ping events, and `files_uploaded` notices. |
| `internal/security` | HMAC-SHA256 session cookies, constant-time PIN and host-token checks, versioned Office Room PIN sessions, host approval queue, single-use 6-digit pairing codes, per-IP rate limiting, bounded audit log, and expired targeted-file deny markers. |
| `internal/share` | Share link CRUD, PIN verification, bounded ABENC2 `/encrypted-header` reads (max `65,594` B, zero quota burn), and atomic-quota download handling (`GET`/`HEAD`). |
| `internal/persist` | Atomic `state.json` persistence (`0600`, temp file + rename) across restarts. |
| `internal/tlscert` | Loads or creates an 825-day ECDSA P-256 self-signed cert (`<dataDir>/tls/{cert,key}.pem`) covering `localhost`, hostname/`.local`, and LAN IPv4s, exposing its SHA-256 fingerprint. |
| `internal/updater` | Background auto-updater (`allowedHosts` redirect enforcement, `60s` download timeout, `SHA256SUMS.txt` check, pure-Go `archive/zip` extractor on Windows, `tar -xJf` on Unix, atomic swap, `.old` cleanup). |
| `internal/embedui` | Build-tag switch (`embed_none.go` vs `embed_all.go`) embedding `internal/embedui/web` when compiled with `-tags embed_ui`. |
| `internal/httpapi` | HTTP router, security headers (`nosniff`, `same-origin`), Office PIN middleware, static/SPA handlers (safe with `.cache` parent directories on Linux), and integration tests. |
| `scripts/build.sh` | Reproducible 5-target cross-compiler, archive compressor, and `SHA256SUMS.txt` generator. |

## Environment Variables

| Variable | Default | Description |
|:---|:---|:---|
| `HOST` | `0.0.0.0` | Interface address to bind HTTP and HTTPS listeners. |
| `PORT` | `5050` | HTTP port (`0` selects an ephemeral port). |
| `HTTPS_PORT` | `5443` | HTTPS port (`0` selects an ephemeral port). Binding failure is non-fatal; HTTP keeps running. |
| `AIRBRIDGE_UPLOADS_DIR` | `~/Downloads/AirBridge` | Vault root directory where received files and folders are saved. |
| `AIRBRIDGE_DATA_DIR` | `~/.airbridge` | Persistent state directory (`state.json`, `tls/`, `chunks/`, clipboard images). |
| `AIRBRIDGE_PUBLIC_DIR` | *(empty)* | Serve a built frontend folder from disk instead of the embedded UI bundle. |
| `DISABLE_HTTPS` | *(unset)* | Set to `1` to disable TLS certificate creation and the HTTPS listener. |
| `AIRBRIDGE_DISABLE_AUTO_UPDATE` | *(unset)* | Set to `1` to disable background update checks (auto-updater is only active when built with `-tags embed_ui`). |
| `AUTO_OPEN` | `true` | Automatically opens the host browser URL (`http://localhost:<PORT>`) on startup unless disabled (`false`/`0`). |

## HTTP & WebSocket API Reference

Unmatched `/api/*` requests on any HTTP method return JSON `501` (`{"code":"FEATURE_UNAVAILABLE","error":"This action is not available on this server."}`), so clients degrade cleanly.

When Office Room PIN is enabled, all `/api/*` routes require authorization **except**: `/api/health`, `/api/info`, `/api/update/status`, `/api/office/tls-cert`, `/api/office/verify-pin`, `/api/office/redeem-code`, `/api/office/approval-status`, and `/api/share/*`.

### Core & System

| Method & Path | Access | Notes |
|:---|:---|:---|
| `GET /api/health` | Public | Returns `{"status":"ok","engine":"go","version":"..."}`. |
| `GET /api/info` | Public | Host metadata, LAN IPs, URLs, `httpsPort`/`httpsUrl`/`tlsFingerprint`, disk headroom, `roomSettings`, `officeSecurity`, and host-only token/lists on loopback. |
| `GET /api/update/status` | Public | Current auto-updater state (`disabled`, `idle`, `checking`, `up_to_date`, `downloading`, `ready`, `error`). |
| `POST /api/update/check` | Host only | Triggers an immediate update check against `releases/latest`. |
| `POST /api/update/apply-restart` | Host only | Restarts a standalone AirBridge build to apply a downloaded update in-place. |
| `GET /api/office/tls-cert` | Public | Downloads the self-signed public cert (`airbridge-cert.pem`). Never returns `key.pem`. |
| `GET /api/diagnostics`, `POST /api/diagnostics/open-firewall` | Host only | Returns host network/firewall diagnostics and opens host firewall rules. |
| `GET\|POST /api/network-settings`, `POST /api/network-settings/restart`, `POST /api/network-settings/stop` | Host only | Reads/updates port & adapter settings and restarts or stops the host server. |
| `GET\|POST /api/network-settings/autostart` | Host only | Reads or toggles OS login autostart registration. |
| `POST /api/vault/destination`, `POST /api/vault/pick-folder` | Host only | Updates the vault folder path or opens the native OS folder picker. |
| `POST /api/open-in-finder`, `POST /api/open-url` | Host only | Reveals a vault file in the OS file manager or opens a URL in the host browser. |

### Files, Folders & Streaming ZIP

| Method & Path | Notes |
|:---|:---|
| `GET /api/files` | Lists vault root contents (or direct children of `?dir={rel_path}` including empty folders) safely inside `os.Root`. |
| `GET /api/files/*`, `/api/files-ranged/*`, `/api/files-raw/*` | Serves files with full HTTP `Range` (`206`) support; `?download=1` sets `Content-Disposition: attachment`. |
| `GET /api/thumbnails/*` | Serves generated image thumbnails for vault entries. |
| `DELETE /api/files/*`, `POST /api/files/delete` | Deletes a non-symlink file or directory inside the vault. |
| `POST /api/files/stat` | Returns metadata for up to `500` vault paths. |
| `POST /api/files/rename` | Renames a vault entry safely inside `os.Root`. |
| `POST /api/files/mkdir` | Creates a subfolder at Vault root or inside a nested directory safely inside `os.Root`. |
| `POST /api/files/move` | Moves a file or folder between Vault directories safely inside `os.Root`, migrating targeted rules and active share links. |
| `POST\|DELETE /api/files/bulk-delete` | Deletes multiple paths deepest-first. |
| `GET /api/folder-manifest`, `GET /api/folder-manifest/*` | Returns recursive folder manifest with `folderName`, `totalBytes`, and `files`. |
| `GET /api/download-zip`, `GET /api/download-folder/*`, `POST /api/download-batch-zip` | Streams store-only ZIP archives directly to the client (batch capped at `500` paths). |

### Uploads

| Method & Path | Notes |
|:---|:---|
| `POST /api/upload-preflight` | Checks `AllowUploads`, disk headroom (`507` if insufficient), and vault collisions; returns `status: "approved"`, `sessionId`, `collisionCount`, and per-file collision flags. |
| `GET /api/upload-preflight/{sessionId}/status`, `POST /api/upload-preflight/{sessionId}/preview`, `POST /api/upload-preflight/{sessionId}/decision` | Checks preflight status, stages preview metadata, and records host approve/reject decisions. |
| `POST /api/upload` | Streams multipart uploads preserving nested folders via `paths` JSON array; honors `collisionPolicy` (`auto_suffix`, `overwrite`, `skip`). |
| `POST /api/upload-snap` | Single-file camera snap upload (`file` multipart field). |
| `POST /api/upload-parallel` | Resumable chunked upload (`fileId` up to `128` chars, `chunkIndex`, `totalChunks`, `relativePath`/`filename`, `chunk`). Final response includes `completed: true`, `success: true`, and `file: {name, relativePath, size}`. |
| `GET /api/upload-parallel/{fileId}/status` | Returns `200` with `exists: false` when not started yet, or full progress/completed state. |
| `POST /api/upload-parallel/{fileId}/pause` | Marks an active chunk transfer paused. |
| `POST /api/upload-parallel/abort`, `DELETE /api/upload-parallel/{fileId}` | Aborts and deletes staged chunks. |
| `POST /api/direct-pipe/offer`, `POST /api/direct-pipe/{pipeId}/upload`, `GET /api/direct-pipe/{pipeId}/download`, `POST /api/direct-pipe/{pipeId}/decline` | Zero-disk peer-to-peer direct pipe streaming between connected devices. |

### Clipboard & Chat

| Method & Path | Notes |
|:---|:---|
| `GET /api/chat` | Returns broadcast + 1:1 messages visible to `X-Device-Id` / `?deviceId=`. |
| `POST /api/chat/clear` | Host-only; clears broadcast chat history. |
| `GET /api/clipboard`, `POST /api/clipboard` | Lists or adds text clips (max `256 KiB`, `50` unpinned + `20` pinned). |
| `GET\|PATCH /api/clipboard/host-sync` | Host-only; reads or updates native OS host clipboard sync settings. |
| `POST /api/clipboard/image`, `GET /api/clipboard/image/{id}`, `POST /api/clipboard/image/{id}/copy-host` | Stores/serves PNG, JPEG, WebP, or GIF clips (magic-byte sniffed, max `10 MiB`) and copies an image clip to the host OS clipboard. |
| `PATCH /api/clipboard/{id}/pin` | Pins or unpins a clip (`409 CLIPBOARD_PIN_LIMIT` above `20`). |
| `POST /api/clipboard/delete-batch`, `DELETE /api/clipboard/{id}` | Deletes one or more clips (and their image files) if host or owner. |
| `POST /api/clipboard/clear` | Host-only; optionally preserves pinned clips (`includePinned`). |

### Office Security, Room Directory & Share Links

| Method & Path | Notes |
|:---|:---|
| `GET /api/office/room-directory` | Lists merged live + historical devices with `deviceId`, `roomAlias`, `isPinned`, `isOnline`, `battery`, and `lastSeenAt`. |
| `PATCH\|DELETE /api/office/room-directory/{deviceId}` | Host-only; updates `roomAlias`/`isPinned` or removes a stale device. |
| `POST /api/office/room-settings` | Host-only; updates room name, participant cap, and upload/clipboard/chat permissions. |
| `POST /api/office/configure` | Host-only; configures Office PIN and approval requirement. |
| `POST /api/office/verify-pin` | Rate-limited constant-time PIN check; issues HMAC-SHA256 session cookie. |
| `GET /api/office/approval-status`, `POST /api/office/approve-device`, `POST /api/office/kick-device` | Host approval queue and peer removal. |
| `POST /api/office/pairing-code`, `POST /api/office/redeem-code` | Single-use 6-digit pairing codes. |
| `POST /api/office/join-ticket`, `POST /api/office/redeem-ticket`, `GET /api/office/pairing-events` | Short-lived QR join tickets and SSE pairing event stream. |
| `GET /api/office/security-audit` | Host-only bounded audit event log. |
| `POST\|GET /api/share-links`, `GET\|PATCH\|DELETE /api/share-links/{id}`, `POST /api/share-links/{id}/requests/{requestId}/decision` | Manage scoped share links (expiry, PIN, download quota) and approve/deny guest access requests. |
| `GET /api/share/{token}/meta`, `POST /api/share/{token}/verify` | Public share metadata and PIN verification. |
| `GET /api/share/{token}/encrypted-header` | Bounded ABENC2 header fetch (max `65,594` B, `30/min` limit, zero quota burn). |
| `GET\|HEAD /api/share/{token}/download`, `GET\|HEAD /api/share/{token}/preview` | Atomic-quota file download and inline preview. |
| `GET /api/share/{token}/events`, `POST /api/share/{token}/request-access`, `GET /api/share/{token}/request-status/{requestId}`, `POST /api/share/{token}/upload` | Share-request SSE stream, guest access requests, and guest upload dropbox. |

### WebSocket Protocol (`/ws` or `/`)

Accepts `?id=`, `?deviceId=`, or `X-Device-Id` for persistent device IDs and `?name=` for display name.

- **Server to client**: `init` (includes `clientId`, `deviceInfo`, `devices`, `roomDirectory`, `chatHistory`, `clipboardHistory`, `serverInfo`, `isHost`, `roomSettings`, `officeSecurity`), `devices_update` (deduplicated), `chat_message`, `chat_message_rejected`, `chat_cleared`, `clipboard_sync`, `clipboard_pin`, `clipboard_delete`, `clipboard_cleared`, `files_uploaded`, `office_security_updated`, `toast`.
- **Client to server** (fields wrapped in `payload`): `identify`, `battery_update`, `clipboard_sync`, `send_message` (broadcast or 1:1 via `targetId`), `clear_chat`, `delete_clipboard_item`, `clear_clipboard`, `ring_device`, `ping_host` / `ping_mac`.

## Security Model

- **Filesystem confinement**: `vault`, `uploads`, and `clipimg` open their root directories via Go's `os.Root`, blocking `..` traversal, dotfiles, and symlink escapes at the OS boundary.
- **Transport & auth**: Self-signed ECDSA P-256 TLS 1.2+ (`<dataDir>/tls/`, `key.pem` mode `0600`), constant-time PIN/host-token comparisons, HMAC-SHA256 cookies, versioned session rotation on PIN change, and per-IP rate limits.
- **Updates**: Auto-updater only allows HTTPS requests and redirects to `api.github.com`, `github.com`, `objects.githubusercontent.com`, and `release-assets.githubusercontent.com`, caps metadata/download sizes, enforces a `60s` download timeout, verifies `SHA256SUMS.txt` before extracting, and swaps binaries atomically.
- **Static assets**: Blocks dot-prefixed segments inside `publicDir` / embedded FS while allowing dot-prefixed parent directories such as `~/.cache/airbridge/...` on Linux.
- **Host detection**: Loopback and the host machine's own interface addresses are treated as host. Requests carrying `X-Airbridge-Simulated-Peer` or forwarded-client headers are treated as non-host peers.

## Not Ported Yet (Contributions Welcome)

Before replacing the Node.js `v1.2.0` release workflow, these remaining deltas from `server/` still need Go implementations:

- **Office/host helpers**: `POST /api/office/download-token`.
- **Desktop/settings helpers**: `POST /api/host/stage`, `GET /api/battery`.
- **Optional**: Pure-Go mDNS responder (`_http._tcp.local`).

## Contributing a Route

1. Check the matching handler in `server/routes/*.js` so JSON keys, status codes, and host/PIN rules match the React frontend exactly.
2. Add the handler in `server-go/internal/httpapi/` (keep non-HTTP logic inside the relevant `internal/` package, keeping zero external Go dependencies).
3. Add a test covering success, auth rejection, and edge cases in `server-go/internal/httpapi/*_test.go`.
4. Verify before opening a PR:
   ```bash
   cd server-go
   go vet ./...
   GOOS=windows GOARCH=amd64 go vet ./...
   GOOS=linux GOARCH=amd64 go vet ./...
   go test -race ./...
   ```
5. Do not modify `.github/workflows/release.yml` or `server/` unless explicitly part of a switchover PR.

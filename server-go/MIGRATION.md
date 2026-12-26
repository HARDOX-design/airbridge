# AirBridge Go Backend Migration (`server-go/`)

This directory houses a clean, isolated Go rewrite of the AirBridge host server using the **strangler-fig** pattern so existing users, CI jobs, and `v1.2.0` Node SEA releases remain completely unaffected until full feature parity is verified.

## Zero-Impact Guarantee

- `server/`, `frontend/`, `bin/`, `scripts/`, `tools/`, `docs/`, and `.github/workflows/` are untouched.
- `server-go/` has its own `go.mod` (Go `1.25`, pure stdlib in Phase 1).
- Node.js continues to build and ship releases until Phase 5 parity checks pass and a separate switchover is approved.

## Real Measured Size Comparison (Phase 5, Full React UI Embedded)

Measured on macOS arm64 (`go1.27.4`, `CGO_ENABLED=0`, `-tags embed_ui -trimpath -ldflags="-s -w"`, `XZ_OPT=-9` / `zip -9`) embedding the built `1.8 MB` React `server/public` bundle from the local checkout (note: `origin/main` `v1.2.0` has smaller `icon-512.png`/`icon-192.png` icons, so a fresh `v1.2.0` bundle is slightly smaller):

| Target | Node SEA `v1.2.0` (compressed) | Go Phase 5 (compressed) | Go Phase 5 (raw binary) | Reduction |
|---|---:|---:|---:|---:|
| `macos-arm64` | `19.2 MB` (`20,133,304 B`) | `3.0 MB` (`3,144,708 B`) | `9.8 MB` (`10,262,466 B`) | `-84.4%` (`6.4x` smaller) |
| `macos-x64` | `21.3 MB` (`22,310,804 B`) | `3.3 MB` (`3,507,424 B`) | `10.4 MB` (`10,916,432 B`) | `-84.3%` (`6.4x` smaller) |
| `linux-arm64` | `22.5 MB` (`23,581,124 B`) | `2.9 MB` (`3,036,760 B`) | `9.6 MB` (`10,027,168 B`) | `-87.1%` (`7.8x` smaller) |
| `linux-x64` | `23.3 MB` (`24,474,980 B`) | `3.3 MB` (`3,480,628 B`) | `10.2 MB` (`10,739,872 B`) | `-85.8%` (`7.0x` smaller) |
| `windows-x64` | `26.2 MB` (`27,513,710 B`) | `4.3 MB` (`4,469,288 B`) | `10.5 MB` (`11,008,000 B`) | `-83.8%` (`6.2x` smaller) |

All five binaries use zero external Go dependencies (pure Go `1.25` standard library).

## Build All 5 Standalone Archives

```bash
cd server-go
PUBLIC_SRC=/path/to/server/public ./scripts/build.sh
```

`scripts/build.sh` stages `PUBLIC_SRC` into `internal/embedui/web/` (ignored by git and removed on exit via `trap`), cross-compiles all 5 targets, compresses each archive, and writes `SHA256SUMS.txt`.

## Run Side-by-Side (Does Not Touch Port 5050)

```bash
cd server-go
go test -race ./...
PORT=5051 HTTPS_PORT=5444 AIRBRIDGE_PUBLIC_DIR=../server/public go run ./cmd/airbridge
```

## Migration Phases

- [x] **Phase 1 (Foundation & Core Vault)**
  - `internal/config`: Env-var compatible settings (`PORT`, `HOST`, `AIRBRIDGE_UPLOADS_DIR`, `AIRBRIDGE_DATA_DIR`, `AIRBRIDGE_PUBLIC_DIR`, `AUTO_OPEN`, `DISABLE_HTTPS`).
  - `internal/netinfo`: Cross-platform LAN IPv4 discovery and sanitized host metadata.
  - `internal/vault`: `os.Root`-confined file store (blocks traversal, dotfiles, and symlink escapes; collision auto-suffixing; streaming uploads).
  - `internal/httpapi`: `GET /api/health`, `GET /api/info`, `GET /api/update/status`, `GET /api/files`, `POST /api/upload`, `GET /api/files/*`, `GET /api/files-ranged/*` (full HTTP `Range`), `DELETE /api/files/*`, and SPA static serving (compatible with `.cache`-prefixed parent dirs on Linux).
- [x] **Phase 2 (Realtime & Collaboration)**
  - `internal/ws`: Pure-stdlib RFC 6455 WebSocket server (`maxPayload` 512 KiB, masking, fragmentation, ping/pong, close, UTF-8 validation).
  - `internal/state`: Thread-safe room state (`clipboard` max 20 pinned + 50 unpinned, `chat` max 200 with private 1:1 isolation and attachment sanitization).
  - `internal/clipimg`: `os.Root`-confined clipboard image store (magic-byte sniffing for PNG/JPEG/WebP/GIF, max 10 MiB, pruning).
  - `internal/hub`: Device presence, `init`, `identify`, `battery_update`, `clipboard_sync`, broadcast & 1:1 `send_message` (with offline `chat_message_rejected`), `ring_device`, `ping_host`, `clear_chat`, `delete_clipboard_item`, `clear_clipboard`, and `files_uploaded` broadcasts.
  - HTTP routes: `GET /api/chat`, `POST /api/chat/clear`, `GET/POST /api/clipboard`, `POST /api/clipboard/image`, `GET /api/clipboard/image/{id}`, `PATCH /api/clipboard/{id}/pin`, `DELETE /api/clipboard/{id}`, `POST /api/clipboard/clear`.
- [x] **Phase 3 (High-Throughput Transfers & Media)**
  - `internal/uploads`: `os.Root`-confined resumable parallel chunk manager (`POST /api/upload-parallel`, `GET /status`, `POST /pause`, `POST /abort`, `DELETE /{fileId}`, streaming merge via `io.Pipe`, `ReapExpired`).
  - `internal/vault` (`phase3.go`): Streaming store-only ZIP (`GET /api/download-zip`, `GET /api/download-folder/*`, `POST /api/download-batch-zip`), `GET /api/folder-manifest*`, `POST /api/files/stat`, `POST /api/files/rename`, `POST /api/files/delete`, `POST|DELETE /api/files/bulk-delete` (deepest-first).
  - `internal/diskinfo`: Cross-platform disk headroom (`syscall.Statfs` on macOS/Linux, `GetDiskFreeSpaceExW` on Windows) wired into `/api/info`.
  - Remaining optional item for later pass: thumbnails generation.
- [x] **Phase 4 (Security & Share Links)**
  - `internal/security`: HMAC-SHA256 cookies, constant-time PIN & host token verification, Office Room PIN sessions (versioned rotation), Host Approval queue, single-use 6-digit pairing codes, per-IP rate limiting, bounded security audit log, and expired targeted-file deny markers.
  - `internal/share`: Share link CRUD (`POST/GET/PATCH/DELETE /api/share-links*`), public `/api/share/{token}/meta`, `/verify`, bounded ABENC2 `/encrypted-header` (max `65594` bytes, `30/min` rate limit, zero quota burn), and atomic-quota `/download` (`GET`/`HEAD`).
  - `internal/persist`: Atomic `state.json` persistence (`0600`, temp file + rename) across restarts with 5-minute background expiry + chunk reaper loop.
- [x] **Phase 5 (TLS, Auto-Updater, Embedded UI & 5-Target Packaging)**
  - `internal/tlscert`: Self-signed ECDSA P-256 cert provisioning (`<dataDir>/tls/{cert,key}.pem`, 825 days, SANs for `localhost`, hostname/`.local`, and IPv4s) with SHA-256 fingerprint, dual HTTP/HTTPS listeners (`HTTPS_PORT`, default `5443`, non-fatal fallback if busy), and pre-PIN `GET /api/office/tls-cert`.
  - `internal/updater`: Pure-stdlib auto-updater (`allowedHosts`, redirect checks, 60s download timeout fixing `v1.1.0`'s 10s timeout, `SHA256SUMS.txt` verification, pure-Go `archive/zip` extraction on Windows + `tar -xJf` on Unix, atomic swap + `.old` cleanup, `AIRBRIDGE_DISABLE_AUTO_UPDATE=1`, `POST /api/update/check` host-only, `GET /api/update/status`).
  - `internal/embedui` & `scripts/build.sh`: Build-taggable `//go:embed all:web` (`-tags embed_ui`) with immutable `/assets/*`, `no-cache` SPA/SW/manifest headers, dotfile `404` blocking, and reproducible 5-target packaging + `SHA256SUMS.txt`.
- [ ] **Pre-Switchover Parity Gate (Before Replacing Node Releases)**
  - Verified live via headless Chrome (Playwright) against Go on `:5051` / `:5444` serving the built React UI: zero console errors, zero page errors, zero 4xx/5xx responses, RFC 6455 WebSocket vector verified, clipboard/chat tabs live, `/api/files-raw/*` `200`, `Room Directory` online/offline rendering matches Node, and small (`12 KB`), nested folder (`paths`), `snap`, and `17 MB` parallel chunk uploads (`completed: true` + `file` payload) all succeed with `HAS_FAILED=false`.
  - Remaining route deltas found by audit (not yet ported):
    - Office/host helpers: `POST /api/office/room-settings`, `POST /api/office/download-token`, `POST /api/office/join-ticket`, `POST /api/office/redeem-ticket`, `GET /api/office/pairing-events`.
    - Desktop/settings helpers: `GET /api/thumbnails/*`, `POST /api/clipboard/image/:id/copy-host`, `POST /api/open-in-finder`, `POST /api/open-url`, `POST /api/vault/destination`, `POST /api/host/stage`, `GET /api/battery`, `GET /api/diagnostics`, `POST /api/diagnostics/open-firewall`, `GET/POST /api/network-settings*`, `POST /api/update/apply-restart`.
    - Receive-review & share-request SSE: `/api/upload-preflight/:sessionId/preview`, `/api/upload-preflight/:sessionId/decision`, `/api/share-links/:id/requests/:requestId/decision`, `/api/share/:token/events`, `/api/share/:token/request*`, `/api/share/:token/preview`.
  - Optional: pure-Go mDNS responder (`_http._tcp.local` / `.local`) and spawning existing native tray helper binaries.
  - Switch `.github/workflows/release.yml` only after the remaining required routes and full Playwright parity suite pass.

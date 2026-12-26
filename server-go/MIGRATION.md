# AirBridge Go Backend Migration (`server-go/`)

This directory houses a clean, isolated Go rewrite of the AirBridge host server using the **strangler-fig** pattern so existing users, CI jobs, and `v1.2.0` Node SEA releases remain completely unaffected until full feature parity is verified.

## Zero-Impact Guarantee

- `server/`, `frontend/`, `bin/`, `scripts/`, `tools/`, `docs/`, and `.github/workflows/` are untouched.
- `server-go/` has its own `go.mod` (Go `1.25`, pure stdlib in Phase 1).
- Node.js continues to build and ship releases until Phase 5 parity checks pass and a separate switchover is approved.

## Real Measured Size Comparison (Phase 1, no frontend embedded yet)

Measured on macOS arm64 (`go1.27.4`, `-trimpath -ldflags="-s -w"`, `XZ_OPT=-9` / `zip -9`):

| Target | Node SEA `v1.2.0` (compressed) | Go Phase 1 (compressed) | Go Phase 1 (raw binary) |
|---|---:|---:|---:|
| `macos-arm64` | `19.2 MB` (`89 MB` raw) | `1.9 MB` | `6.2 MB` |
| `macos-x64` | `21.3 MB` | `2.2 MB` | `6.7 MB` |
| `linux-arm64` | `22.5 MB` | `1.8 MB` | `6.1 MB` |
| `linux-x64` | `23.3 MB` | `2.2 MB` | `6.5 MB` |
| `windows-x64` | `26.2 MB` | `2.8 MB` | `6.7 MB` |

Expected finished Go binary once React `server/public` (`1.8 MB` uncompressed, `~0.5 MB` compressed), WebSockets, TLS, ZIP streaming, mDNS, and tray helper are added: roughly `~2.5-3.5 MB` compressed (`~8-10 MB` raw) vs `19.2-26.2 MB` compressed (`89 MB` raw) for Node SEA.

## Run Side-by-Side (Does Not Touch Port 5050)

```bash
cd server-go
go test -race ./...
PORT=5051 AIRBRIDGE_PUBLIC_DIR=../server/public go run ./cmd/airbridge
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
- [ ] **Phase 3 (High-Throughput Transfers & Media)**
  - Resumable chunked/parallel uploads, preflight collision modal APIs, chunk reaper.
  - Streaming ZIP downloads (`archive/zip` / fast store/deflate) & folder manifests.
  - Thumbnails, disk space info, rename, bulk delete, reveal in file manager.
- [ ] **Phase 4 (Security & Share Links)**
  - Device identity HMAC cookies, Office Room PIN sessions, Host Approval SSE, audit log, per-IP rate limiting, CORS/origin hardening.
  - Share links (send/receive/bundle, expiry, quota, ABENC2 header-prefix preflight endpoint).
  - `stateStore` JSON persistence & expired targeted-file deny markers.
- [ ] **Phase 5 (Desktop Integration, Packaging & Parity Switchover)**
  - Self-signed TLS cert provisioning (`crypto/x509` + `crypto/tls`) & dual HTTP/HTTPS listeners.
  - Pure-Go mDNS responder (`_http._tcp.local` / `.local`).
  - `//go:embed` React `server/public` + spawn existing native tray helper binaries.
  - Auto-updater (`SHA256SUMS.txt` verification, extended download timeout, atomic binary swap).
  - Full Playwright + API contract parity suite passing before switching releases.

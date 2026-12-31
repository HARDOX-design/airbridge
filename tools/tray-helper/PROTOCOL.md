# AirBridge Native Tray Helper Protocol (v2)

This document defines the shared NDJSON stdio contract between AirBridge desktop server engines (`server/lib/trayController.js` for Node.js and `server-go/internal/tray/tray.go` for Go) and the native `airbridge-tray` helper binaries (macOS, Windows, and Linux).

The machine-readable JSON Schema and canonical constants live in [`common/tray-contract.schema.json`](./common/tray-contract.schema.json).

## 1. Transport

- Framing: newline-delimited JSON (`\n`-terminated UTF-8 objects), one message per line.
- Server -> Helper (`stdin`): `update`, `quit`.
- Helper -> Server (`stdout`): `ready`, `action`, `unavailable`.

## 2. Capability Negotiation & Backward Compatibility

On startup, once the native tray icon is created, the helper emits a `ready` event:

```json
{
  "type": "ready",
  "backend": "nsstatusbar",
  "protocolVersion": 2,
  "capabilities": { "submenu": true }
}
```

Legacy v1 helpers emit only:

```json
{ "type": "ready", "backend": "nsstatusbar" }
```

Server engines determine submenu support as follows:

1. Before `ready` is received, submenu support defaults to `false`.
2. When `ready` includes `capabilities.submenu === true` (or `protocolVersion >= 2` without `capabilities.submenu === false`), the server enables submenu mode, clears its deduplication cache, and pushes a v2 menu update.
3. Otherwise, the server stays in flat mode so legacy binaries continue to receive valid flat menus without crashing or dropping controls.

## 3. Menu Item Types & Bounds

| Limit                             | Value | C Constant (`tray_protocol.h`) |
| --------------------------------- | ----- | ------------------------------ |
| Protocol version                  | `2`   | `TRAY_PROTOCOL_VERSION`        |
| Max top-level items               | `64`  | `MAX_MENU_ITEMS`               |
| Max items per submenu             | `16`  | `MAX_SUBMENU_ITEMS`            |
| Max total submenu child items     | `128` | `MAX_SUBMENU_TOTAL_ITEMS`      |
| Max action ID bytes (UTF-8)       | `63`  | `MAX_ID_LEN - 1`               |
| Max tooltip / label bytes (UTF-8) | `255` | `MAX_TEXT_LEN - 1`             |
| Max peer display name runes       | `48`  | —                              |
| Max visible peers (flat mode)     | `3`   | —                              |
| Max visible peers (submenu mode)  | `12`  | —                              |
| Max submenu nesting depth         | `1`   | —                              |

Supported menu item `type` values:

- `item`: standard menu item (`id`, `label`, `enabled`).
- `checkbox`: checkable toggle item (`id`, `label`, `enabled`, `checked`).
- `separator`: visual divider.
- `submenu`: one-level expandable menu (`id`, `label`, `enabled`, `items`). Child items inside `items` MUST be leaf types (`item`, `checkbox`, or `separator`); nested `submenu` entries are forbidden and ignored by helpers.

## 4. Canonical Action IDs

| Action ID                    | Purpose                                                          |
| ---------------------------- | ---------------------------------------------------------------- |
| `open_dashboard`             | Open AirBridge web UI in the default browser                     |
| `copy_lan_url`               | Copy the host LAN URL to the OS clipboard                        |
| `copy_room_pin`              | Copy the Office Mode Room PIN to the OS clipboard                |
| `peer:ring:<id-or-sha>`      | Ring a specific connected mobile peer (`Android`/`iOS`)          |
| `send_clipboard_to_peers`    | Push current host OS clipboard text to connected peers           |
| `toggle_host_clipboard_sync` | Toggle host OS clipboard auto-sync (`checked = !paused`)         |
| `toggle_exclude_passwords`   | Toggle password manager exclusion (`checked = excludePasswords`) |
| `toggle_room_clipboard`      | Toggle room clipboard sharing (`checked = allowClipboard`)       |
| `toggle_autostart`           | Toggle launch-at-startup (`checked = autostartEnabled`)          |
| `restart_server`             | Restart/rebind the AirBridge server                              |
| `quit_airbridge`             | Gracefully stop the AirBridge server                             |

Container IDs:

- `peer:menu:<id-or-sha>`: per-peer submenu container.
- `clipboard_settings_submenu`: `Clipboard Settings` submenu container.

For peer IDs where `peer:ring:<id>` or `peer:menu:<id>` exceeds 63 UTF-8 bytes, both engines deterministically hash the trimmed device ID using the first 8 bytes (16 lowercase hex chars) of SHA-256: `peer:ring:sha:<16hex>` / `peer:menu:sha:<16hex>`.

## 5. Submenu Layout (v2)

- **Per-Peer Submenus**: Each visible connected peer appears as a `submenu` titled with its sanitized display name:
  - Mobile peers (`Android`, `iOS`) with a non-empty ID include `Ring Device` (`peer:ring:<id-or-sha>`) and `Open in AirBridge` (`open_dashboard`).
  - Non-mobile peers include `Open in AirBridge` (`open_dashboard`).
  - When more than 12 peers are connected, an overflow item (`+<N> more in AirBridge...`) opens the dashboard.
- **Clipboard Settings Submenu**: A `submenu` titled `Clipboard Settings` (`clipboard_settings_submenu`) containing:
  1. `Send Clipboard to Peers` (`send_clipboard_to_peers`, enabled iff `connectedPeers > 0 && allowClipboard`)
  2. `separator`
  3. `Sync Host Clipboard` (`toggle_host_clipboard_sync`, `checkbox`)
  4. `Exclude Passwords` (`toggle_exclude_passwords`, `checkbox`)
  5. `Allow Room Clipboard` (`toggle_room_clipboard`, `checkbox`)

## 6. Security & Privacy Guardrails

- Room PIN values MUST NEVER appear in `tooltip`, top-level item labels, submenu titles, or submenu child labels.
- Both engines must redact the active Room PIN from transient feedback messages and peer display names before emitting menu updates.

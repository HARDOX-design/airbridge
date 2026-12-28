package hub

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/ws"
)

// RoomDirectoryEntry matches Node's roomDirectory wire format so online/offline
// status, aliases, and pinned ordering render identically in the React UI.
type RoomDirectoryEntry struct {
	DeviceID      string         `json:"deviceId"`
	RoomAlias     *string        `json:"roomAlias"`
	IsPinned      bool           `json:"isPinned"`
	LastKnownName string         `json:"lastKnownName"`
	OS            string         `json:"os"`
	LastSeenAt    int64          `json:"lastSeenAt"`
	IsOnline      bool           `json:"isOnline"`
	Battery       *state.Battery `json:"battery"`
	IP            string         `json:"ip,omitempty"`
}

type client struct {
	initMu sync.RWMutex
	conn   *ws.Conn
	isHost bool
	info   state.DeviceInfo
}

func (c *client) writeText(b []byte) error {
	c.initMu.RLock()
	defer c.initMu.RUnlock()
	return c.conn.WriteText(b)
}

func (c *client) writeJSON(v any) error {
	c.initMu.RLock()
	defer c.initMu.RUnlock()
	return c.conn.WriteJSON(v)
}

func (c *client) writeClose(code uint16, reason string) error {
	c.initMu.RLock()
	defer c.initMu.RUnlock()
	return c.conn.WriteClose(code, reason)
}

type Hub struct {
	mu               sync.RWMutex
	clients          map[*client]struct{}
	roomDir          map[string]RoomDirectoryEntry
	lastDevices      string
	state            *state.Store
	clips            *clipimg.Store
	onClientsChanged func()
	onPeerClipboard  func(text string)
	onHostClipboard  func(text string)
	onHistoryMutated func()
}

// SetClipboardHooks attaches optional OS clipboard sync and history persistence hooks.
func (h *Hub) SetClipboardHooks(onClientsChanged func(), onPeerClipboard func(text string), onHostClipboard func(text string), onMutated func()) {
	h.mu.Lock()
	h.onClientsChanged = onClientsChanged
	h.onPeerClipboard = onPeerClipboard
	h.onHostClipboard = onHostClipboard
	h.onHistoryMutated = onMutated
	h.mu.Unlock()
}

func (h *Hub) notifyHistoryMutated() {
	h.mu.RLock()
	onMutated := h.onHistoryMutated
	h.mu.RUnlock()
	if onMutated != nil {
		onMutated()
	}
}

func New(st *state.Store, cs *clipimg.Store) *Hub {
	return &Hub{
		clients: make(map[*client]struct{}),
		roomDir: make(map[string]RoomDirectoryEntry),
		state:   st,
		clips:   cs,
	}
}

func (h *Hub) ConnectedCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	seen := make(map[string]struct{}, len(h.clients))
	for c := range h.clients {
		seen[c.info.ID] = struct{}{}
	}
	return len(seen)
}

func (h *Hub) ActiveClientCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

// CloseAllWithEvent broadcasts an optional lifecycle event and closes all active WebSocket connections.
func (h *Hub) CloseAllWithEvent(payload map[string]any, closeCode uint16, reason string) {
	if payload != nil {
		h.Broadcast(payload)
		time.Sleep(40 * time.Millisecond)
	}
	h.mu.RLock()
	targets := make([]*client, 0, len(h.clients))
	for c := range h.clients {
		targets = append(targets, c)
	}
	h.mu.RUnlock()
	for _, c := range targets {
		_ = c.conn.WriteClose(closeCode, reason)
		_ = c.conn.Close()
	}
}

func (h *Hub) liveClientsByIDLocked() map[string]state.DeviceInfo {
	liveByID := make(map[string]state.DeviceInfo, len(h.clients))
	for c := range h.clients {
		prev, exists := liveByID[c.info.ID]
		if !exists || c.info.LastSeen >= prev.LastSeen {
			liveByID[c.info.ID] = c.info
		}
	}
	return liveByID
}

func sortedDevices(byID map[string]state.DeviceInfo) []state.DeviceInfo {
	out := make([]state.DeviceInfo, 0, len(byID))
	for _, d := range byID {
		out = append(out, d)
	}
	slices.SortFunc(out, func(a, b state.DeviceInfo) int { return cmp.Compare(a.ID, b.ID) })
	return out
}

func (h *Hub) Devices() []state.DeviceInfo {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return sortedDevices(h.liveClientsByIDLocked())
}

func (h *Hub) recordRoomDirLocked(info state.DeviceInfo) {
	if info.ID == "" {
		return
	}
	entry := h.roomDir[info.ID]
	entry.DeviceID = info.ID
	if info.Name != "" {
		entry.LastKnownName = info.Name
	} else if entry.LastKnownName == "" {
		entry.LastKnownName = "Office Device"
	}
	if info.OS != "" {
		entry.OS = info.OS
	} else if entry.OS == "" {
		entry.OS = "Browser"
	}
	if info.LastSeen > 0 {
		entry.LastSeenAt = info.LastSeen
	} else if entry.LastSeenAt == 0 {
		entry.LastSeenAt = time.Now().UnixMilli()
	}
	if info.IP != "" {
		entry.IP = info.IP
	}
	h.roomDir[info.ID] = entry
	h.evictRoomDirLocked()
}

const maxRoomDirEntries = 100

func (h *Hub) evictRoomDirLocked() {
	if len(h.roomDir) <= maxRoomDirEntries {
		return
	}
	online := make(map[string]struct{}, len(h.clients))
	for c := range h.clients {
		online[c.info.ID] = struct{}{}
	}
	for len(h.roomDir) > maxRoomDirEntries {
		oldestID := ""
		var oldestAt int64
		for id, entry := range h.roomDir {
			if entry.IsPinned {
				continue
			}
			if _, isOn := online[id]; isOn {
				continue
			}
			if oldestID == "" || entry.LastSeenAt < oldestAt {
				oldestID = id
				oldestAt = entry.LastSeenAt
			}
		}
		if oldestID == "" {
			return
		}
		delete(h.roomDir, oldestID)
	}
}

func officeSecurityEnabled(cfg any) bool {
	raw, err := json.Marshal(cfg)
	if err != nil {
		return false
	}
	var parsed struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return false
	}
	return parsed.Enabled
}

// BroadcastOfficeSecurity sends the Room PIN strictly to host connections while
// broadcasting the sanitized config (without PIN) to all peer connections.
// When Office Mode is enabled or rotated, non-host sockets receive reauthenticate: true
// before being closed cleanly so reconnects must pass HTTP upgrade authentication.
func (h *Hub) BroadcastOfficeSecurity(hostCfg, peerCfg any) {
	shouldReauth := officeSecurityEnabled(peerCfg) || officeSecurityEnabled(hostCfg)
	hostRaw, err1 := json.Marshal(map[string]any{
		"type":           "office_security_updated",
		"officeSecurity": hostCfg,
		"reauthenticate": shouldReauth,
	})
	peerRaw, err2 := json.Marshal(map[string]any{
		"type":           "office_security_updated",
		"officeSecurity": peerCfg,
		"reauthenticate": shouldReauth,
	})
	if err1 != nil || err2 != nil {
		return
	}
	h.mu.RLock()
	targets := make([]*client, 0, len(h.clients))
	for c := range h.clients {
		targets = append(targets, c)
	}
	h.mu.RUnlock()
	for _, c := range targets {
		if c.isHost {
			_ = c.writeText(hostRaw)
		} else {
			_ = c.writeText(peerRaw)
			if shouldReauth {
				_ = c.writeClose(4001, "reauthenticate")
				_ = c.conn.Close()
			}
		}
	}
}

// KickDevice notifies only sockets belonging to devID and closes them cleanly.
func (h *Hub) KickDevice(devID string) {
	raw, err := json.Marshal(map[string]any{"type": "device_kicked", "deviceId": devID})
	if err != nil {
		return
	}
	h.mu.RLock()
	var targets []*client
	for c := range h.clients {
		if c.info.ID == devID {
			targets = append(targets, c)
		}
	}
	h.mu.RUnlock()
	for _, c := range targets {
		_ = c.writeText(raw)
		_ = c.writeClose(1000, "kicked")
		_ = c.conn.Close()
	}
}

// DisconnectNonHostPeers cleanly closes all active non-host peer WebSocket
// connections (e.g. after Office Security is enabled, approval mode changes,
// or the Room PIN is rotated), forcing peers to re-authenticate on reconnect.
func (h *Hub) DisconnectNonHostPeers(reason string) {
	h.mu.RLock()
	var targets []*client
	for c := range h.clients {
		if !c.isHost {
			targets = append(targets, c)
		}
	}
	h.mu.RUnlock()
	for _, c := range targets {
		_ = c.writeClose(4001, reason)
		_ = c.conn.Close()
	}
}

// HasActiveID reports whether a device ID currently has a live WebSocket connection.
func (h *Hub) HasActiveID(id string) bool {
	return h.hasOnlineID(id)
}

// SendToDevice delivers msg strictly to active sockets belonging to targetID.
func (h *Hub) SendToDevice(targetID string, msg any) bool {
	if targetID == "" {
		return false
	}
	raw, err := json.Marshal(msg)
	if err != nil {
		return false
	}
	h.mu.RLock()
	var targets []*client
	for c := range h.clients {
		if c.info.ID == targetID {
			targets = append(targets, c)
		}
	}
	h.mu.RUnlock()
	if len(targets) == 0 {
		return false
	}
	for _, c := range targets {
		_ = c.writeText(raw)
	}
	return true
}

func (h *Hub) RoomDirectory() []RoomDirectoryEntry {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.roomDirectoryLocked()
}

func (h *Hub) roomDirectoryLocked() []RoomDirectoryEntry {
	return h.roomDirectoryWithLiveLocked(h.liveClientsByIDLocked())
}

func (h *Hub) roomDirectoryWithLiveLocked(liveByID map[string]state.DeviceInfo) []RoomDirectoryEntry {
	merged := make([]RoomDirectoryEntry, 0, len(h.roomDir)+len(liveByID))
	seen := make(map[string]struct{}, len(h.roomDir)+len(liveByID))
	for id, entry := range h.roomDir {
		seen[id] = struct{}{}
		live, online := liveByID[id]
		out := entry
		out.DeviceID = id
		out.IsOnline = online
		if online {
			if live.Name != "" {
				out.LastKnownName = live.Name
			}
			if live.OS != "" {
				out.OS = live.OS
			}
			out.LastSeenAt = live.LastSeen
			out.Battery = live.Battery
			if live.IP != "" {
				out.IP = live.IP
			}
		} else {
			out.Battery = nil
		}
		merged = append(merged, out)
	}
	for id, live := range liveByID {
		if _, ok := seen[id]; ok {
			continue
		}
		name := live.Name
		if name == "" {
			name = "Office Device"
		}
		osName := live.OS
		if osName == "" {
			osName = "Browser"
		}
		merged = append(merged, RoomDirectoryEntry{
			DeviceID:      id,
			LastKnownName: name,
			OS:            osName,
			LastSeenAt:    live.LastSeen,
			IsOnline:      true,
			Battery:       live.Battery,
			IP:            live.IP,
		})
	}
	slices.SortFunc(merged, func(a, b RoomDirectoryEntry) int {
		if a.IsPinned != b.IsPinned {
			if a.IsPinned {
				return -1
			}
			return 1
		}
		if a.IsOnline != b.IsOnline {
			if a.IsOnline {
				return -1
			}
			return 1
		}
		if a.IsOnline {
			na := strings.ToLower(a.LastKnownName)
			if a.RoomAlias != nil && *a.RoomAlias != "" {
				na = strings.ToLower(*a.RoomAlias)
			}
			nb := strings.ToLower(b.LastKnownName)
			if b.RoomAlias != nil && *b.RoomAlias != "" {
				nb = strings.ToLower(*b.RoomAlias)
			}
			if c := cmp.Compare(na, nb); c != 0 {
				return c
			}
		}
		if c := cmp.Compare(b.LastSeenAt, a.LastSeenAt); c != 0 {
			return c
		}
		return cmp.Compare(a.DeviceID, b.DeviceID)
	})
	return merged
}

func (h *Hub) UpdateRoomDirectoryEntry(deviceID string, hasAlias bool, alias *string, hasPinned bool, pinned bool) (RoomDirectoryEntry, []RoomDirectoryEntry) {
	h.mu.Lock()
	entry := h.roomDir[deviceID]
	entry.DeviceID = deviceID
	if hasAlias {
		if alias == nil || strings.TrimSpace(*alias) == "" {
			entry.RoomAlias = nil
		} else {
			clean := trimStr(strings.TrimSpace(*alias), 40)
			entry.RoomAlias = &clean
		}
	}
	if hasPinned {
		entry.IsPinned = pinned
	}
	for c := range h.clients {
		if c.info.ID == deviceID {
			if c.info.Name != "" {
				entry.LastKnownName = c.info.Name
			}
			if c.info.OS != "" {
				entry.OS = c.info.OS
			}
			if c.info.IP != "" {
				entry.IP = c.info.IP
			}
			entry.LastSeenAt = c.info.LastSeen
			break
		}
	}
	if entry.LastKnownName == "" {
		entry.LastKnownName = "Office Device"
	}
	if entry.OS == "" {
		entry.OS = "Browser"
	}
	if entry.LastSeenAt == 0 {
		entry.LastSeenAt = time.Now().UnixMilli()
	}
	h.roomDir[deviceID] = entry
	h.lastDevices = ""
	dir := h.roomDirectoryLocked()
	h.mu.Unlock()

	h.BroadcastDevices()
	for _, d := range dir {
		if d.DeviceID == deviceID {
			return d, dir
		}
	}
	return entry, dir
}

func (h *Hub) RemoveRoomDirectoryEntry(deviceID string) []RoomDirectoryEntry {
	h.mu.Lock()
	delete(h.roomDir, deviceID)
	h.lastDevices = ""
	dir := h.roomDirectoryLocked()
	h.mu.Unlock()

	h.BroadcastDevices()
	return dir
}

func (h *Hub) Broadcast(msg any) {
	raw, err := json.Marshal(msg)
	if err != nil {
		return
	}
	h.mu.RLock()
	targets := make([]*client, 0, len(h.clients))
	for c := range h.clients {
		targets = append(targets, c)
	}
	h.mu.RUnlock()

	for _, c := range targets {
		_ = c.writeText(raw)
	}
}

// BroadcastHostOnly delivers msg strictly to connected host WebSocket clients.
func (h *Hub) BroadcastHostOnly(msg any) {
	raw, err := json.Marshal(msg)
	if err != nil {
		return
	}
	h.mu.RLock()
	targets := make([]*client, 0, len(h.clients))
	for c := range h.clients {
		if c.isHost {
			targets = append(targets, c)
		}
	}
	h.mu.RUnlock()

	for _, c := range targets {
		_ = c.writeText(raw)
	}
}

func (h *Hub) BroadcastDevices() {
	h.mu.Lock()
	liveByID := h.liveClientsByIDLocked()
	devs := sortedDevices(liveByID)
	dir := h.roomDirectoryWithLiveLocked(liveByID)
	raw, err := json.Marshal(map[string]any{
		"type":          "devices_update",
		"devices":       devs,
		"roomDirectory": dir,
	})
	if err != nil {
		h.mu.Unlock()
		return
	}
	key := string(raw)
	if key == h.lastDevices {
		h.mu.Unlock()
		return
	}
	h.lastDevices = key
	targets := make([]*client, 0, len(h.clients))
	for c := range h.clients {
		targets = append(targets, c)
	}
	h.mu.Unlock()

	for _, c := range targets {
		_ = c.writeText(raw)
	}
}

func (h *Hub) ServeConn(conn *ws.Conn, initial state.DeviceInfo, isHost bool, serverInfo map[string]any) {
	now := time.Now().UnixMilli()
	if initial.ID == "" {
		initial.ID = state.GenerateID("dev")
	}
	if initial.Name == "" {
		initial.Name = "LAN Device"
	}
	if initial.OS == "" {
		initial.OS = "Browser"
	}
	initial.ConnectedAt = now
	initial.LastSeen = now

	c := &client{
		conn:   conn,
		isHost: isHost,
		info:   initial,
	}

	// Enforce maxParticipants atomically for new non-host peers (host and already-connected device IDs are exempt).
	c.initMu.Lock()
	h.mu.Lock()
	if !isHost {
		maxP := h.state.RoomSettings().MaxParticipants
		if maxP > 0 {
			alreadyConnected := false
			uniqueIDs := make(map[string]struct{}, len(h.clients))
			for existing := range h.clients {
				uniqueIDs[existing.info.ID] = struct{}{}
				if existing.info.ID == initial.ID {
					alreadyConnected = true
				}
			}
			currCount := len(uniqueIDs)
			if !alreadyConnected && currCount >= maxP {
				h.mu.Unlock()
				c.initMu.Unlock()
				if raw, err := json.Marshal(map[string]any{
					"type":            "room_full",
					"maxParticipants": maxP,
					"currentCount":    currCount,
					"message":         fmt.Sprintf("Room is full (%d/%d people joined)", currCount, maxP),
				}); err == nil {
					_ = conn.WriteText(raw)
				}
				_ = conn.WriteClose(4003, "Room is full")
				_ = conn.Close()
				return
			}
		}
	}

	h.clients[c] = struct{}{}
	h.recordRoomDirLocked(c.info)
	dir := h.roomDirectoryLocked()
	onClients := h.onClientsChanged
	h.mu.Unlock()

	devs := h.Devices()
	rs := h.state.RoomSettings()
	officeSec, ok := serverInfo["officeSecurity"]
	if !ok || officeSec == nil {
		officeSec = map[string]any{
			"enabled":           false,
			"requiresAuth":      false,
			"requireApproval":   false,
			"isPendingApproval": false,
		}
	}
	initMsg := map[string]any{
		"type":             "init",
		"clientId":         c.info.ID,
		"deviceInfo":       c.info,
		"devices":          devs,
		"roomDirectory":    dir,
		"chatHistory":      h.state.ChatHistoryFor(c.info.ID),
		"clipboardHistory": h.state.ClipboardForInit(),
		"serverInfo":       serverInfo,
		"isHost":           isHost,
		"roomSettings":     rs,
		"officeSecurity":   officeSec,
	}
	if isHost {
		if tok, ok := serverInfo["hostToken"].(string); ok && tok != "" {
			initMsg["hostToken"] = tok
		}
	}
	_ = conn.WriteJSON(initMsg)
	c.initMu.Unlock()
	if onClients != nil {
		onClients()
	}
	h.BroadcastDevices()

	defer func() {
		h.mu.Lock()
		delete(h.clients, c)
		onClients := h.onClientsChanged
		h.mu.Unlock()
		_ = conn.Close()
		if onClients != nil {
			onClients()
		}
		h.BroadcastDevices()
	}()

	for {
		raw, err := conn.ReadText()
		if err != nil {
			return
		}
		h.handleMessage(c, raw)
	}
}

type wsEnvelope struct {
	Type     string          `json:"type"`
	Payload  json.RawMessage `json:"payload"`
	DeviceID string          `json:"deviceId"`
	ID       string          `json:"id"`
}

func (h *Hub) handleMessage(c *client, raw []byte) {
	var env wsEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return
	}
	switch env.Type {
	case "identify":
		var p struct {
			ID         string         `json:"id"`
			Name       string         `json:"name"`
			OS         string         `json:"os"`
			DeviceType string         `json:"deviceType"`
			Battery    *state.Battery `json:"battery"`
		}
		_ = json.Unmarshal(env.Payload, &p)
		if reqID := strings.TrimSpace(p.ID); reqID != "" && reqID != c.info.ID {
			return
		}
		h.mu.Lock()
		if name := strings.TrimSpace(p.Name); name != "" {
			c.info.Name = trimStr(name, 80)
		}
		if osName := strings.TrimSpace(p.OS); osName != "" {
			c.info.OS = trimStr(osName, 40)
		}
		if dt := strings.TrimSpace(p.DeviceType); dt != "" {
			c.info.DeviceType = trimStr(dt, 40)
		}
		if p.Battery != nil && p.Battery.Level >= 0 && p.Battery.Level <= 100 {
			c.info.Battery = p.Battery
		}
		c.info.LastSeen = time.Now().UnixMilli()
		h.recordRoomDirLocked(c.info)
		h.mu.Unlock()
		h.BroadcastDevices()

	case "battery_update":
		var p struct {
			Battery *state.Battery `json:"battery"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil || p.Battery == nil {
			_ = json.Unmarshal(raw, &p)
		}
		if p.Battery == nil || p.Battery.Level < 0 || p.Battery.Level > 100 {
			return
		}
		h.mu.Lock()
		c.info.Battery = p.Battery
		c.info.LastSeen = time.Now().UnixMilli()
		h.recordRoomDirLocked(c.info)
		h.mu.Unlock()
		h.BroadcastDevices()

	case "clipboard_sync":
		rs := h.state.RoomSettings()
		if !c.isHost && !rs.AllowClipboard {
			_ = c.conn.WriteJSON(map[string]any{
				"type":    "toast",
				"message": "Clipboard sync is disabled by the room host",
			})
			return
		}
		var p struct {
			Text      string `json:"text"`
			From      string `json:"from"`
			Timestamp int64  `json:"timestamp"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil || p.Text == "" || len(p.Text) > state.MaxClipboardBytes {
			return
		}
		from := p.From
		if strings.TrimSpace(from) == "" {
			from = c.info.Name
		}
		item := h.state.NewTextClip(p.Text, from, c.info.ID, p.Timestamp)
		h.state.AddClipboard(item)
		h.mu.RLock()
		onPeer := h.onPeerClipboard
		onHost := h.onHostClipboard
		onMutated := h.onHistoryMutated
		h.mu.RUnlock()
		if !c.isHost && onPeer != nil && strings.TrimSpace(p.Text) != "" {
			onPeer(p.Text)
		} else if c.isHost && onHost != nil {
			onHost(p.Text)
		}
		if onMutated != nil {
			onMutated()
		}
		h.Broadcast(map[string]any{
			"type":    "clipboard_sync",
			"payload": item,
		})

	case "send_message":
		rs := h.state.RoomSettings()
		if !c.isHost && !rs.AllowChat {
			_ = c.conn.WriteJSON(map[string]any{
				"type":    "toast",
				"message": "Peer chat is disabled by the room host",
			})
			return
		}
		var p struct {
			ID          string                 `json:"id"`
			Text        string                 `json:"text"`
			From        string                 `json:"from"`
			TargetID    string                 `json:"targetId"`
			TargetName  string                 `json:"targetName"`
			Timestamp   int64                  `json:"timestamp"`
			Attachments []state.ChatAttachment `json:"attachments"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		text := trimStr(strings.TrimSpace(p.Text), state.MaxChatTextBytes)
		attachments := state.SanitizeChatAttachments(p.Attachments)
		if text == "" && len(attachments) == 0 {
			return
		}
		targetID := trimStr(strings.TrimSpace(p.TargetID), 80)
		targetName := trimStr(strings.TrimSpace(p.TargetName), 80)
		msgID := trimStr(strings.TrimSpace(p.ID), 80)
		if msgID == "" {
			msgID = state.GenerateID("msg")
		}
		from := trimStr(strings.TrimSpace(p.From), 80)
		if from == "" {
			from = c.info.Name
		}
		ts := p.Timestamp
		if ts <= 0 {
			ts = time.Now().UnixMilli()
		}

		if targetID != "" {
			recipients, resolvedName := h.privateTargets(c.info.ID, targetID)
			if targetName == "" {
				targetName = resolvedName
			}
			if !h.hasOnlineID(targetID) && targetID != c.info.ID {
				label := targetName
				if label == "" {
					label = "Recipient"
				}
				_ = c.conn.WriteJSON(map[string]any{
					"type":       "chat_message_rejected",
					"id":         msgID,
					"targetId":   targetID,
					"targetName": targetName,
					"reason":     "peer_offline",
				})
				_ = c.conn.WriteJSON(map[string]any{
					"type":              "toast",
					"toastType":         "error",
					"message":           label + " is offline: private message not sent",
					"rejectedMessageId": msgID,
				})
				return
			}
			chatMsg := state.ChatMessage{
				ID:          msgID,
				Text:        text,
				From:        from,
				FromID:      c.info.ID,
				TargetID:    targetID,
				TargetName:  targetName,
				Timestamp:   ts,
				Attachments: attachments,
			}
			h.state.AddChatMessage(chatMsg)
			h.notifyHistoryMutated()
			rawOut, _ := json.Marshal(map[string]any{"type": "chat_message", "payload": chatMsg})
			for _, rc := range recipients {
				_ = rc.writeText(rawOut)
			}
			return
		}

		chatMsg := state.ChatMessage{
			ID:          msgID,
			Text:        text,
			From:        from,
			FromID:      c.info.ID,
			Timestamp:   ts,
			Attachments: attachments,
		}
		h.state.AddChatMessage(chatMsg)
		h.notifyHistoryMutated()
		h.Broadcast(map[string]any{
			"type":    "chat_message",
			"payload": chatMsg,
		})

	case "clear_chat":
		if !c.isHost {
			_ = c.conn.WriteJSON(map[string]any{
				"type":    "toast",
				"message": "Only the host machine can clear chat history",
			})
			return
		}
		h.state.ClearBroadcastChat()
		h.notifyHistoryMutated()
		h.Broadcast(map[string]any{
			"type":  "chat_cleared",
			"scope": "broadcast",
		})

	case "delete_clipboard_item":
		id := strings.TrimSpace(env.ID)
		if id == "" {
			var p struct {
				ID string `json:"id"`
			}
			_ = json.Unmarshal(env.Payload, &p)
			id = strings.TrimSpace(p.ID)
		}
		removed, err := h.state.DeleteClipboard(id, c.isHost, c.info.ID)
		if err != nil {
			_ = c.conn.WriteJSON(map[string]any{
				"type":    "toast",
				"message": "Could not delete clipboard item",
			})
			return
		}
		if removed.ImageID != "" && h.clips != nil {
			h.clips.DeleteByID(removed.ImageID)
		}
		h.Broadcast(map[string]any{
			"type": "clipboard_delete",
			"id":   removed.ID,
		})
		h.notifyHistoryMutated()

	case "clear_clipboard":
		if !c.isHost {
			_ = c.conn.WriteJSON(map[string]any{
				"type":    "toast",
				"message": "Only the host machine can clear clipboard history",
			})
			return
		}
		var p struct {
			IncludePinned bool `json:"includePinned"`
		}
		_ = json.Unmarshal(env.Payload, &p)
		preserved, remaining := h.state.ClearClipboard(p.IncludePinned)
		if h.clips != nil {
			h.clips.PruneTo(state.ClipboardImageIDs(remaining))
		}
		h.Broadcast(map[string]any{
			"type":            "clipboard_cleared",
			"preservedPinned": preserved,
		})
		h.notifyHistoryMutated()

	case "ring_device":
		var p struct {
			Target         string `json:"target"`
			TargetDeviceID string `json:"targetDeviceId"`
			DeviceID       string `json:"deviceId"`
			TargetID       string `json:"targetId"`
		}
		_ = json.Unmarshal(raw, &p)
		if len(env.Payload) > 0 {
			var sub struct {
				Target         string `json:"target"`
				TargetDeviceID string `json:"targetDeviceId"`
				DeviceID       string `json:"deviceId"`
				TargetID       string `json:"targetId"`
			}
			_ = json.Unmarshal(env.Payload, &sub)
			if p.Target == "" {
				p.Target = sub.Target
			}
			if p.TargetDeviceID == "" {
				p.TargetDeviceID = sub.TargetDeviceID
			}
			if p.DeviceID == "" {
				p.DeviceID = sub.DeviceID
			}
			if p.TargetID == "" {
				p.TargetID = sub.TargetID
			}
		}
		targetName := strings.TrimSpace(p.Target)
		targetID := strings.TrimSpace(p.TargetDeviceID)
		if targetID == "" {
			targetID = strings.TrimSpace(p.TargetID)
		}
		if targetID == "" {
			targetID = strings.TrimSpace(p.DeviceID)
		}
		if targetID == "" {
			targetID = strings.TrimSpace(env.DeviceID)
		}
		h.Broadcast(map[string]any{
			"type":           "ring_device",
			"target":         targetName,
			"targetDeviceId": targetID,
			"deviceId":       targetID,
			"from":           c.info.Name,
			"fromId":         c.info.ID,
			"fromName":       c.info.Name,
		})

	case "ping_host", "ping_mac":
		h.mu.RLock()
		hosts := make([]*client, 0)
		for cl := range h.clients {
			if cl.isHost {
				hosts = append(hosts, cl)
			}
		}
		h.mu.RUnlock()
		msg := map[string]any{
			"type":    "toast",
			"message": c.info.Name + " pinged the host",
		}
		for _, hc := range hosts {
			_ = hc.writeJSON(msg)
		}

	case "direct_signal":
		var p struct {
			TargetID string          `json:"targetId"`
			Signal   json.RawMessage `json:"signal"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return
		}
		targetID := strings.TrimSpace(p.TargetID)
		if targetID == "" || len(p.Signal) == 0 {
			return
		}
		if !h.SendToDevice(targetID, map[string]any{
			"type":     "direct_signal",
			"fromId":   c.info.ID,
			"fromName": c.info.Name,
			"signal":   json.RawMessage(p.Signal),
		}) {
			_ = c.conn.WriteJSON(map[string]any{
				"type":     "direct_signal_error",
				"targetId": targetID,
				"reason":   "peer_offline",
			})
		}
	}
}

func (h *Hub) hasOnlineID(id string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		if c.info.ID == id {
			return true
		}
	}
	return false
}

func (h *Hub) privateTargets(senderID, targetID string) ([]*client, string) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]*client, 0, 2)
	name := ""
	for c := range h.clients {
		if c.info.ID == senderID || c.info.ID == targetID {
			out = append(out, c)
		}
		if c.info.ID == targetID && name == "" {
			name = c.info.Name
		}
	}
	return out, name
}

func trimStr(s string, max int) string {
	if len(s) <= max {
		return s
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

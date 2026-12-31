package hub

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/clipimg"
	"github.com/ursishant/airbridge/server-go/internal/osinput"
	"github.com/ursishant/airbridge/server-go/internal/osmedia"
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

const (
	defaultSendQueueSize         = 64
	defaultPingInterval          = 25 * time.Second
	defaultPongWait              = 60 * time.Second
	defaultWriteTimeout          = 10 * time.Second
	maxOpenURLLength             = 2048
	openURLRateLimitMax          = 5
	openURLRateLimitWindow       = 10 * time.Second
	mediaControlRateLimitMax     = 20
	mediaControlRateLimitWindow  = 10 * time.Second
	inputPointerRateLimitMax     = 75
	inputPointerRateLimitWindow  = time.Second
	inputDiscreteRateLimitMax    = 40
	inputDiscreteRateLimitWindow = time.Second
)

type outboundKind uint8

const (
	outboundText outboundKind = iota
	outboundClose
)

type outboundMsg struct {
	kind      outboundKind
	data      []byte
	closeCode uint16
	reason    string
}

type slidingWindowLimiter struct {
	mu    sync.Mutex
	times []time.Time
}

func (l *slidingWindowLimiter) allow(now time.Time, max int, window time.Duration) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	cutoff := now.Add(-window)
	kept := l.times[:0]
	for _, ts := range l.times {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= max {
		l.times = kept
		return false
	}
	l.times = append(kept, now)
	return true
}

type client struct {
	initMu                sync.RWMutex
	conn                  *ws.Conn
	isHost                bool
	info                  state.DeviceInfo
	send                  chan outboundMsg
	done                  chan struct{}
	closeOnce             sync.Once
	unregOnce             sync.Once
	openURLLimiter        slidingWindowLimiter
	mediaCtrlLimiter      slidingWindowLimiter
	inputPtrMu            sync.Mutex
	inputPtrTimes         []time.Time
	lastInputPtrRateErrAt time.Time
	inputDiscMu           sync.Mutex
	inputDiscTimes        []time.Time
}

func (c *client) allowInputPointerFrame(now time.Time) bool {
	c.inputPtrMu.Lock()
	defer c.inputPtrMu.Unlock()
	cutoff := now.Add(-inputPointerRateLimitWindow)
	kept := c.inputPtrTimes[:0]
	for _, ts := range c.inputPtrTimes {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= inputPointerRateLimitMax {
		c.inputPtrTimes = kept
		return false
	}
	c.inputPtrTimes = append(kept, now)
	return true
}

func (c *client) shouldEmitPointerRateLimitError(now time.Time) bool {
	c.inputPtrMu.Lock()
	defer c.inputPtrMu.Unlock()
	if now.Sub(c.lastInputPtrRateErrAt) < 500*time.Millisecond {
		return false
	}
	c.lastInputPtrRateErrAt = now
	return true
}

func (c *client) allowInputDiscreteEvent(now time.Time) bool {
	c.inputDiscMu.Lock()
	defer c.inputDiscMu.Unlock()
	cutoff := now.Add(-inputDiscreteRateLimitWindow)
	kept := c.inputDiscTimes[:0]
	for _, ts := range c.inputDiscTimes {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= inputDiscreteRateLimitMax {
		c.inputDiscTimes = kept
		return false
	}
	c.inputDiscTimes = append(kept, now)
	return true
}

func validateHandoffURL(raw string) (cleanURL string, reason string, errMsg string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "invalid_url", "No URL provided"
	}
	if len(trimmed) > maxOpenURLLength {
		return "", "url_too_long", fmt.Sprintf("URL exceeds the %d-character limit", maxOpenURLLength)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" {
		return "", "invalid_url", "Invalid URL format"
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "invalid_url", "Only HTTP and HTTPS URLs are permitted"
	}
	if strings.TrimSpace(parsed.Hostname()) == "" {
		return "", "invalid_url", "Invalid URL format"
	}
	return parsed.String(), "", ""
}

func (c *client) close() {
	c.closeOnce.Do(func() {
		if c.done != nil {
			close(c.done)
		}
		if c.conn != nil {
			_ = c.conn.Close()
		}
	})
}

// enqueue pushes msg onto the client's bounded outbound queue without blocking.
// It returns false if the client is closed or its outbound queue is full.
func (c *client) enqueue(msg outboundMsg) bool {
	c.initMu.RLock()
	defer c.initMu.RUnlock()

	if c.send == nil {
		// Fallback for unit tests that register &client{conn: ...} directly without ServeConn.
		if c.conn == nil {
			return true
		}
		switch msg.kind {
		case outboundText:
			return c.conn.WriteText(msg.data) == nil
		case outboundClose:
			_ = c.conn.WriteClose(msg.closeCode, msg.reason)
			_ = c.conn.Close()
			return true
		}
		return true
	}

	select {
	case <-c.done:
		return false
	default:
	}

	select {
	case <-c.done:
		return false
	case c.send <- msg:
		return true
	default:
		return false
	}
}

type Hub struct {
	mu                     sync.RWMutex
	clients                map[*client]struct{}
	roomDir                map[string]RoomDirectoryEntry
	presenceGen            uint64
	lastDevicesMu          sync.Mutex
	lastDevices            string
	lastDevicesGen         uint64
	sendQueueSize          int
	pingInterval           time.Duration
	pongWait               time.Duration
	writeTimeout           time.Duration
	state                  *state.Store
	clips                  *clipimg.Store
	onClientsChanged       func()
	onPeerClipboard        func(text string)
	onHostClipboard        func(text string)
	onHistoryMutated       func()
	mediaCtrl              *osmedia.Controller
	onMediaSettingsChanged func()
	onMediaStateBroadcast  func(osmedia.MediaState)
	inputCtrl              *osinput.Controller
	inputActivityMu        sync.Mutex
	lastInputActivityAt    time.Time
	lastInputActivityDevID string
}

// SetInputController attaches an OS input controller to the hub.
func (h *Hub) SetInputController(ctrl *osinput.Controller) {
	h.mu.Lock()
	h.inputCtrl = ctrl
	h.mu.Unlock()
}

func (h *Hub) activeInputController() *osinput.Controller {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.inputCtrl == nil {
		h.inputCtrl = osinput.New(osinput.Config{})
	}
	return h.inputCtrl
}

// InputCapabilities returns the host's remote input capability descriptor.
func (h *Hub) InputCapabilities() osinput.Capabilities {
	return h.activeInputController().Capabilities()
}

// NotifyInputSettingsChanged shuts down idle input drivers and clears host activity when disabled.
func (h *Hub) NotifyInputSettingsChanged(enabled bool) {
	if !enabled {
		h.activeInputController().Shutdown()
		h.notifyHostRemoteInputActivity(false, "", "", "disabled_by_host", true)
	}
}

func (h *Hub) notifyHostRemoteInputActivity(active bool, deviceID, deviceName, kind string, force bool) {
	now := time.Now()
	h.inputActivityMu.Lock()
	if active && !force && deviceID == h.lastInputActivityDevID && now.Sub(h.lastInputActivityAt) < time.Second {
		h.inputActivityMu.Unlock()
		return
	}
	if active {
		h.lastInputActivityAt = now
		h.lastInputActivityDevID = deviceID
	} else {
		h.lastInputActivityAt = time.Time{}
		h.lastInputActivityDevID = ""
	}
	h.inputActivityMu.Unlock()

	msg := map[string]any{
		"type":      "remote_input_activity",
		"active":    active,
		"timestamp": now.UnixMilli(),
	}
	if deviceID != "" {
		msg["deviceId"] = deviceID
	}
	if deviceName != "" {
		msg["deviceName"] = deviceName
	}
	if kind != "" {
		msg["kind"] = kind
	}
	rawMsg, err := json.Marshal(msg)
	if err != nil {
		return
	}
	h.mu.RLock()
	hosts := make([]*client, 0, len(h.clients))
	for cl := range h.clients {
		if cl.isHost {
			hosts = append(hosts, cl)
		}
	}
	h.mu.RUnlock()
	for _, hc := range hosts {
		h.sendText(hc, rawMsg)
	}
}

// SetMediaHooks attaches an OS media controller and poller callbacks.
func (h *Hub) SetMediaHooks(ctrl *osmedia.Controller, onSettingsChanged func(), onBroadcast func(osmedia.MediaState)) {
	h.mu.Lock()
	h.mediaCtrl = ctrl
	h.onMediaSettingsChanged = onSettingsChanged
	h.onMediaStateBroadcast = onBroadcast
	h.mu.Unlock()
}

// NotifyMediaSettingsChanged wakes the media poller when roomSettings.allowRemoteMediaControl changes.
func (h *Hub) NotifyMediaSettingsChanged() {
	h.mu.RLock()
	cb := h.onMediaSettingsChanged
	h.mu.RUnlock()
	if cb != nil {
		cb()
	}
}

// ActiveMediaController returns the attached OS media controller (or a default instance).
func (h *Hub) ActiveMediaController() *osmedia.Controller {
	return h.activeMediaController()
}

func (h *Hub) activeMediaController() *osmedia.Controller {
	h.mu.RLock()
	ctrl := h.mediaCtrl
	h.mu.RUnlock()
	if ctrl != nil {
		return ctrl
	}
	return osmedia.New(osmedia.Config{})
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
		clients:       make(map[*client]struct{}),
		roomDir:       make(map[string]RoomDirectoryEntry),
		sendQueueSize: defaultSendQueueSize,
		pingInterval:  defaultPingInterval,
		pongWait:      defaultPongWait,
		writeTimeout:  defaultWriteTimeout,
		state:         st,
		clips:         cs,
	}
}

func (h *Hub) unregisterClient(c *client) bool {
	removed := false
	c.unregOnce.Do(func() {
		h.mu.Lock()
		if _, ok := h.clients[c]; ok {
			delete(h.clients, c)
			h.presenceGen++
			removed = true
		}
		onClients := h.onClientsChanged
		h.mu.Unlock()
		if removed && onClients != nil {
			onClients()
		}
	})
	return removed
}

func (h *Hub) evictClient(c *client) {
	c.close()
	h.unregisterClient(c)
}

func (h *Hub) sendText(c *client, raw []byte) bool {
	if !c.enqueue(outboundMsg{kind: outboundText, data: raw}) {
		h.evictClient(c)
		return false
	}
	return true
}

func (h *Hub) sendJSON(c *client, v any) bool {
	raw, err := json.Marshal(v)
	if err != nil {
		return false
	}
	return h.sendText(c, raw)
}

func (h *Hub) sendMediaError(c *client, code, reason, message string) {
	h.sendJSON(c, map[string]any{
		"type":    "media_error",
		"code":    code,
		"reason":  reason,
		"message": message,
	})
}

func (h *Hub) sendClose(c *client, code uint16, reason string) {
	if !c.enqueue(outboundMsg{kind: outboundClose, closeCode: code, reason: reason}) {
		h.evictClient(c)
	}
}

func (h *Hub) resetLastDevices() {
	h.lastDevicesMu.Lock()
	h.lastDevices = ""
	h.lastDevicesMu.Unlock()
}

func (h *Hub) writePump(c *client) {
	defer func() {
		c.close()
		h.unregisterClient(c)
	}()

	var ticker *time.Ticker
	var pingCh <-chan time.Time
	if h.pingInterval > 0 {
		ticker = time.NewTicker(h.pingInterval)
		defer ticker.Stop()
		pingCh = ticker.C
	}

	for {
		select {
		case <-c.done:
			return
		case msg := <-c.send:
			switch msg.kind {
			case outboundText:
				if err := c.conn.WriteText(msg.data); err != nil {
					return
				}
			case outboundClose:
				_ = c.conn.WriteClose(msg.closeCode, msg.reason)
				return
			}
		case <-pingCh:
			if err := c.conn.WritePing(nil); err != nil {
				return
			}
		}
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

func (h *Hub) RemoteConnectedCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	seen := make(map[string]struct{}, len(h.clients))
	for c := range h.clients {
		if c.isHost {
			continue
		}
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
		h.sendClose(c, closeCode, reason)
	}
}

func liveDevicesByID(infos []state.DeviceInfo) map[string]state.DeviceInfo {
	liveByID := make(map[string]state.DeviceInfo, len(infos))
	for _, info := range infos {
		prev, exists := liveByID[info.ID]
		if !exists || info.LastSeen >= prev.LastSeen {
			liveByID[info.ID] = info
		}
	}
	return liveByID
}

func (h *Hub) snapshotPresence() (uint64, []state.DeviceInfo, map[string]RoomDirectoryEntry, []*client) {
	h.mu.RLock()
	gen := h.presenceGen
	infos := make([]state.DeviceInfo, 0, len(h.clients))
	targets := make([]*client, 0, len(h.clients))
	for c := range h.clients {
		infos = append(infos, c.info)
		targets = append(targets, c)
	}
	roomDir := make(map[string]RoomDirectoryEntry, len(h.roomDir))
	for id, entry := range h.roomDir {
		roomDir[id] = entry
	}
	h.mu.RUnlock()
	return gen, infos, roomDir, targets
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
	infos := make([]state.DeviceInfo, 0, len(h.clients))
	for c := range h.clients {
		infos = append(infos, c.info)
	}
	h.mu.RUnlock()
	return sortedDevices(liveDevicesByID(infos))
}

func (h *Hub) RemoteDevices() []state.DeviceInfo {
	h.mu.RLock()
	infos := make([]state.DeviceInfo, 0, len(h.clients))
	for c := range h.clients {
		if c.isHost {
			continue
		}
		infos = append(infos, c.info)
	}
	h.mu.RUnlock()
	return sortedDevices(liveDevicesByID(infos))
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
			h.sendText(c, hostRaw)
		} else {
			if h.sendText(c, peerRaw) && shouldReauth {
				h.sendClose(c, 4001, "reauthenticate")
			} else if shouldReauth {
				h.evictClient(c)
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
		if h.sendText(c, raw) {
			h.sendClose(c, 1000, "kicked")
		}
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
		h.sendClose(c, 4001, reason)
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
	sent := false
	for _, c := range targets {
		if h.sendText(c, raw) {
			sent = true
		}
	}
	return sent
}

func (h *Hub) RoomDirectory() []RoomDirectoryEntry {
	_, infos, roomDir, _ := h.snapshotPresence()
	return buildRoomDirectory(roomDir, liveDevicesByID(infos))
}

func buildRoomDirectory(roomDir map[string]RoomDirectoryEntry, liveByID map[string]state.DeviceInfo) []RoomDirectoryEntry {
	merged := make([]RoomDirectoryEntry, 0, len(roomDir)+len(liveByID))
	seen := make(map[string]struct{}, len(roomDir)+len(liveByID))
	for id, entry := range roomDir {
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
	h.presenceGen++
	h.mu.Unlock()

	h.resetLastDevices()
	dir := h.RoomDirectory()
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
	h.presenceGen++
	h.mu.Unlock()

	h.resetLastDevices()
	dir := h.RoomDirectory()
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
		h.sendText(c, raw)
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
		h.sendText(c, raw)
	}
}

func appendLenStr(b *strings.Builder, s string) {
	b.WriteString(strconv.Itoa(len(s)))
	b.WriteByte(':')
	b.WriteString(s)
	b.WriteByte(';')
}

func appendBattery(b *strings.Builder, bat *state.Battery) {
	if bat == nil {
		b.WriteString("N;")
		return
	}
	b.WriteString("B:")
	b.WriteString(strconv.Itoa(bat.Level))
	if bat.Charging {
		b.WriteString(":1;")
	} else {
		b.WriteString(":0;")
	}
}

// presenceDedupKey computes a deterministic key over meaningful presence fields
// (excluding volatile LastSeen/ConnectedAt/LastSeenAt timestamps) so periodic
// identify and unchanged battery_update messages do not trigger redundant broadcasts.
func presenceDedupKey(devs []state.DeviceInfo, dir []RoomDirectoryEntry) string {
	var b strings.Builder
	b.Grow(len(devs)*64 + len(dir)*80 + 16)
	b.WriteString("D:")
	b.WriteString(strconv.Itoa(len(devs)))
	b.WriteByte('|')
	for _, d := range devs {
		appendLenStr(&b, d.ID)
		appendLenStr(&b, d.Name)
		appendLenStr(&b, d.OS)
		appendLenStr(&b, d.DeviceType)
		appendLenStr(&b, d.IP)
		appendBattery(&b, d.Battery)
	}
	b.WriteString("|R:")
	b.WriteString(strconv.Itoa(len(dir)))
	b.WriteByte('|')
	for _, e := range dir {
		appendLenStr(&b, e.DeviceID)
		if e.RoomAlias == nil {
			b.WriteString("N;")
		} else {
			b.WriteByte('A')
			appendLenStr(&b, *e.RoomAlias)
		}
		if e.IsPinned {
			b.WriteString("1;")
		} else {
			b.WriteString("0;")
		}
		appendLenStr(&b, e.LastKnownName)
		appendLenStr(&b, e.OS)
		if e.IsOnline {
			b.WriteString("1;")
		} else {
			b.WriteString("0;")
		}
		appendBattery(&b, e.Battery)
		appendLenStr(&b, e.IP)
	}
	return b.String()
}

func (h *Hub) BroadcastDevices() {
	gen, infos, roomDir, targets := h.snapshotPresence()
	liveByID := liveDevicesByID(infos)
	devs := sortedDevices(liveByID)
	dir := buildRoomDirectory(roomDir, liveByID)
	key := presenceDedupKey(devs, dir)

	h.lastDevicesMu.Lock()
	if gen < h.lastDevicesGen {
		h.lastDevicesMu.Unlock()
		return
	}
	if key == h.lastDevices {
		h.lastDevicesGen = gen
		h.lastDevicesMu.Unlock()
		return
	}
	h.lastDevices = key
	h.lastDevicesGen = gen
	h.lastDevicesMu.Unlock()

	if len(targets) == 0 {
		return
	}
	raw, err := json.Marshal(map[string]any{
		"type":          "devices_update",
		"devices":       devs,
		"roomDirectory": dir,
	})
	if err != nil {
		return
	}
	for _, c := range targets {
		h.sendText(c, raw)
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

	if h.writeTimeout > 0 {
		conn.SetWriteTimeout(h.writeTimeout)
	}
	if h.pongWait > 0 {
		_ = conn.SetReadDeadline(time.Now().Add(h.pongWait))
		pongWait := h.pongWait
		conn.SetPongHandler(func([]byte) {
			_ = conn.SetReadDeadline(time.Now().Add(pongWait))
		})
	}

	qSize := h.sendQueueSize
	if qSize <= 0 {
		qSize = defaultSendQueueSize
	}
	c := &client{
		conn:   conn,
		isHost: isHost,
		info:   initial,
		send:   make(chan outboundMsg, qSize),
		done:   make(chan struct{}),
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
	h.presenceGen++
	onClients := h.onClientsChanged
	h.mu.Unlock()

	_, infos, roomDirSnap, _ := h.snapshotPresence()
	liveByID := liveDevicesByID(infos)
	devs := sortedDevices(liveByID)
	dir := buildRoomDirectory(roomDirSnap, liveByID)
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
	if initRaw, err := json.Marshal(initMsg); err == nil {
		c.send <- outboundMsg{kind: outboundText, data: initRaw}
	}
	c.initMu.Unlock()

	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		h.writePump(c)
	}()

	defer func() {
		c.close()
		<-writerDone
		h.unregisterClient(c)
		h.BroadcastDevices()
	}()

	if onClients != nil {
		onClients()
	}
	h.BroadcastDevices()

	for {
		raw, err := conn.ReadText()
		if err != nil {
			return
		}
		if h.pongWait > 0 {
			_ = conn.SetReadDeadline(time.Now().Add(h.pongWait))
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

type targetEnvelope struct {
	Target         string `json:"target"`
	TargetDeviceID string `json:"targetDeviceId"`
	TargetID       string `json:"targetId"`
	DeviceID       string `json:"deviceId"`
	URL            string `json:"url"`
}

func decodeTargetEnvelope(raw []byte, env wsEnvelope) (targetEnvelope, string) {
	var p targetEnvelope
	_ = json.Unmarshal(raw, &p)
	if len(env.Payload) > 0 {
		var sub targetEnvelope
		_ = json.Unmarshal(env.Payload, &sub)
		if p.Target == "" {
			p.Target = sub.Target
		}
		if p.TargetDeviceID == "" {
			p.TargetDeviceID = sub.TargetDeviceID
		}
		if p.TargetID == "" {
			p.TargetID = sub.TargetID
		}
		if p.DeviceID == "" {
			p.DeviceID = sub.DeviceID
		}
		if p.URL == "" {
			p.URL = sub.URL
		}
	}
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
	return p, targetID
}

type mediaEnvelopeRaw struct {
	Action string          `json:"action"`
	Volume *float64        `json:"volume"`
	Level  *float64        `json:"level"`
	Muted  json.RawMessage `json:"muted"`
}

type mediaEnvelope struct {
	Action      string
	Volume      *float64
	Muted       *bool
	InvalidMute bool
}

func decodeMediaEnvelope(raw []byte, env wsEnvelope) mediaEnvelope {
	var top mediaEnvelopeRaw
	_ = json.Unmarshal(raw, &top)

	var sub mediaEnvelopeRaw
	if len(env.Payload) > 0 {
		_ = json.Unmarshal(env.Payload, &sub)
	}

	out := mediaEnvelope{
		Action: top.Action,
		Volume: top.Volume,
	}
	if out.Action == "" {
		out.Action = sub.Action
	}
	if out.Volume == nil {
		out.Volume = top.Level
	}
	if out.Volume == nil {
		out.Volume = sub.Volume
	}
	if out.Volume == nil {
		out.Volume = sub.Level
	}

	var mutedRaw json.RawMessage
	if trimmed := strings.TrimSpace(string(top.Muted)); trimmed != "" && trimmed != "null" {
		mutedRaw = top.Muted
	} else if trimmed := strings.TrimSpace(string(sub.Muted)); trimmed != "" && trimmed != "null" {
		mutedRaw = sub.Muted
	}
	if len(mutedRaw) > 0 {
		var b bool
		if err := json.Unmarshal(mutedRaw, &b); err != nil {
			out.InvalidMute = true
		} else {
			out.Muted = &b
		}
	}
	return out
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
		changed := false
		if name := strings.TrimSpace(p.Name); name != "" {
			nextName := trimStr(name, 80)
			if nextName != c.info.Name {
				c.info.Name = nextName
				changed = true
			}
		}
		if osName := strings.TrimSpace(p.OS); osName != "" {
			nextOS := trimStr(osName, 40)
			if nextOS != c.info.OS {
				c.info.OS = nextOS
				changed = true
			}
		}
		if dt := strings.TrimSpace(p.DeviceType); dt != "" {
			c.info.DeviceType = trimStr(dt, 40)
		}
		if p.Battery != nil && p.Battery.Level >= 0 && p.Battery.Level <= 100 {
			c.info.Battery = p.Battery
		}
		c.info.LastSeen = time.Now().UnixMilli()
		h.recordRoomDirLocked(c.info)
		h.presenceGen++
		onClients := h.onClientsChanged
		h.mu.Unlock()
		if changed && onClients != nil {
			onClients()
		}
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
		h.presenceGen++
		h.mu.Unlock()
		h.BroadcastDevices()

	case "clipboard_sync":
		rs := h.state.RoomSettings()
		if !c.isHost && !rs.AllowClipboard {
			h.sendJSON(c, map[string]any{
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
			h.sendJSON(c, map[string]any{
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
				h.sendJSON(c, map[string]any{
					"type":       "chat_message_rejected",
					"id":         msgID,
					"targetId":   targetID,
					"targetName": targetName,
					"reason":     "peer_offline",
				})
				h.sendJSON(c, map[string]any{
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
				h.sendText(rc, rawOut)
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
			h.sendJSON(c, map[string]any{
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
			h.sendJSON(c, map[string]any{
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
			h.sendJSON(c, map[string]any{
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
		p, targetID := decodeTargetEnvelope(raw, env)
		targetName := strings.TrimSpace(p.Target)
		h.Broadcast(map[string]any{
			"type":           "ring_device",
			"target":         targetName,
			"targetDeviceId": targetID,
			"deviceId":       targetID,
			"from":           c.info.Name,
			"fromId":         c.info.ID,
			"fromName":       c.info.Name,
		})

	case "open_url_request":
		p, targetID := decodeTargetEnvelope(raw, env)
		targetID = trimStr(targetID, 80)

		if !c.openURLLimiter.allow(time.Now(), openURLRateLimitMax, openURLRateLimitWindow) {
			errPayload := map[string]any{
				"type":    "open_url_error",
				"reason":  "rate_limited",
				"message": "Too many URL handoff requests. Please wait a moment.",
			}
			if targetID != "" {
				errPayload["targetDeviceId"] = targetID
			}
			h.sendJSON(c, errPayload)
			return
		}

		if targetID == "" {
			h.sendJSON(c, map[string]any{
				"type":    "open_url_error",
				"reason":  "invalid_target",
				"message": "Target device is required",
			})
			return
		}

		cleanURL, reason, errMsg := validateHandoffURL(p.URL)
		if reason != "" {
			h.sendJSON(c, map[string]any{
				"type":           "open_url_error",
				"reason":         reason,
				"targetDeviceId": targetID,
				"message":        errMsg,
			})
			return
		}

		h.mu.RLock()
		senderID := c.info.ID
		senderName := c.info.Name
		h.mu.RUnlock()

		delivered := h.SendToDevice(targetID, map[string]any{
			"type":           "open_url_request",
			"url":            cleanURL,
			"targetDeviceId": targetID,
			"from":           senderName,
			"fromId":         senderID,
			"fromName":       senderName,
			"timestamp":      time.Now().UnixMilli(),
		})
		if !delivered {
			h.sendJSON(c, map[string]any{
				"type":           "open_url_error",
				"reason":         "target_offline",
				"targetDeviceId": targetID,
				"message":        "Target device is offline",
			})
			return
		}

		h.sendJSON(c, map[string]any{
			"type":           "open_url_sent",
			"targetDeviceId": targetID,
			"url":            cleanURL,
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
		rawMsg, err := json.Marshal(map[string]any{
			"type":    "toast",
			"message": c.info.Name + " pinged the host",
		})
		if err != nil {
			return
		}
		for _, hc := range hosts {
			h.sendText(hc, rawMsg)
		}

	case "media_state_request":
		ctrl := h.activeMediaController()
		rs := h.state.RoomSettings()
		if !rs.AllowRemoteMediaControl {
			h.sendJSON(c, map[string]any{
				"type":    "media_state_update",
				"payload": ctrl.DisabledState(),
			})
			return
		}
		st := ctrl.ReadState(context.Background(), true)
		h.sendJSON(c, map[string]any{
			"type":    "media_state_update",
			"payload": st,
		})

	case "media_command", "media_seek", "media_select_player", "volume_set", "volume_mute":
		if !c.mediaCtrlLimiter.allow(time.Now(), mediaControlRateLimitMax, mediaControlRateLimitWindow) {
			h.sendMediaError(c, "RATE_LIMITED", "rate_limited", "Too many media control requests. Please wait a moment.")
			return
		}
		rs := h.state.RoomSettings()
		if !rs.AllowRemoteMediaControl {
			h.sendMediaError(c, "PERMISSION_DENIED", "disabled_by_host", "Remote media control is disabled by the room host")
			return
		}
		ctrl := h.activeMediaController()
		var (
			nextState osmedia.MediaState
			cmdErr    *osmedia.CommandError
		)
		p := decodeMediaEnvelope(raw, env)
		switch env.Type {
		case "media_command":
			nextState, cmdErr = ctrl.ExecuteMediaCommand(context.Background(), p.Action)

		case "media_seek":
			var top struct {
				PositionMs *float64 `json:"positionMs"`
			}
			_ = json.Unmarshal(raw, &top)
			posPtr := top.PositionMs
			if posPtr == nil && len(env.Payload) > 0 {
				var sub struct {
					PositionMs *float64 `json:"positionMs"`
				}
				_ = json.Unmarshal(env.Payload, &sub)
				posPtr = sub.PositionMs
			}
			if posPtr == nil {
				cmdErr = &osmedia.CommandError{
					Code:    "INVALID_ARGUMENT",
					Reason:  "invalid_position",
					Message: "Seek position must be a non-negative number in milliseconds",
				}
			} else {
				nextState, cmdErr = ctrl.Seek(context.Background(), *posPtr)
			}

		case "media_select_player":
			var top map[string]json.RawMessage
			_ = json.Unmarshal(raw, &top)
			var playerRaw json.RawMessage
			hasPlayer := false
			if v, ok := top["player"]; ok && string(v) != "null" {
				playerRaw = v
				hasPlayer = true
			} else if len(env.Payload) > 0 {
				var sub map[string]json.RawMessage
				if err := json.Unmarshal(env.Payload, &sub); err == nil {
					if v, ok := sub["player"]; ok && string(v) != "null" {
						playerRaw = v
						hasPlayer = true
					}
				}
			}
			var playerStr string
			if hasPlayer {
				if err := json.Unmarshal(playerRaw, &playerStr); err != nil {
					cmdErr = &osmedia.CommandError{
						Code:    "INVALID_ARGUMENT",
						Reason:  "invalid_player",
						Message: "Invalid media player identifier",
					}
				}
			}
			if cmdErr == nil {
				nextState, cmdErr = ctrl.SelectPlayer(context.Background(), playerStr)
			}

		case "volume_set":
			if p.Volume == nil {
				cmdErr = &osmedia.CommandError{
					Code:    "INVALID_ARGUMENT",
					Reason:  "invalid_volume",
					Message: "Volume must be a number between 0 and 100",
				}
			} else {
				nextState, cmdErr = ctrl.SetVolume(context.Background(), *p.Volume)
			}

		case "volume_mute":
			if p.InvalidMute {
				cmdErr = &osmedia.CommandError{
					Code:    "INVALID_ARGUMENT",
					Reason:  "invalid_mute",
					Message: "Mute value must be a boolean or omitted to toggle",
				}
			} else {
				nextState, cmdErr = ctrl.SetMute(context.Background(), p.Muted)
			}
		}

		if cmdErr != nil {
			h.sendMediaError(c, cmdErr.Code, cmdErr.Reason, cmdErr.Message)
			return
		}
		h.mu.RLock()
		onBroadcast := h.onMediaStateBroadcast
		h.mu.RUnlock()
		if onBroadcast != nil {
			onBroadcast(nextState)
		}
		h.Broadcast(map[string]any{
			"type":    "media_state_update",
			"payload": nextState,
		})

	case "input_session_end":
		h.notifyHostRemoteInputActivity(false, c.info.ID, c.info.Name, "session_end", true)

	case "input_pointer_delta", "input_mouse_action", "input_keyboard", "presenter_command":
		now := time.Now()
		isPointerFrame := env.Type == "input_pointer_delta"
		allowed := false
		if isPointerFrame {
			allowed = c.allowInputPointerFrame(now)
		} else {
			allowed = c.allowInputDiscreteEvent(now)
		}
		if !allowed {
			if !isPointerFrame || c.shouldEmitPointerRateLimitError(now) {
				h.sendJSON(c, map[string]any{
					"type":    "input_error",
					"code":    "RATE_LIMITED",
					"reason":  "rate_limited",
					"message": "Too many remote input events. Please slow down slightly.",
				})
			}
			return
		}
		rs := h.state.RoomSettings()
		if !rs.AllowRemoteInput {
			h.sendJSON(c, map[string]any{
				"type":    "input_error",
				"code":    "PERMISSION_DENIED",
				"reason":  "disabled_by_host",
				"message": "Remote input is disabled by the room host",
			})
			return
		}
		ctrl := h.activeInputController()
		var cmdErr *osinput.CommandError
		switch env.Type {
		case "input_pointer_delta":
			var top struct {
				DX      *float64 `json:"dx"`
				DY      *float64 `json:"dy"`
				ScrollX *float64 `json:"scrollX"`
				ScrollY *float64 `json:"scrollY"`
			}
			_ = json.Unmarshal(raw, &top)
			if (top.DX == nil || top.DY == nil) && len(env.Payload) > 0 {
				var sub struct {
					DX      *float64 `json:"dx"`
					DY      *float64 `json:"dy"`
					ScrollX *float64 `json:"scrollX"`
					ScrollY *float64 `json:"scrollY"`
				}
				_ = json.Unmarshal(env.Payload, &sub)
				if top.DX == nil {
					top.DX = sub.DX
				}
				if top.DY == nil {
					top.DY = sub.DY
				}
				if top.ScrollX == nil {
					top.ScrollX = sub.ScrollX
				}
				if top.ScrollY == nil {
					top.ScrollY = sub.ScrollY
				}
			}
			if top.DX == nil || top.DY == nil {
				cmdErr = &osinput.CommandError{
					Code:    "INVALID_ARGUMENT",
					Reason:  "invalid_delta",
					Message: "Pointer deltas dx and dy must be finite numbers",
				}
			} else {
				var sx, sy float64
				if top.ScrollX != nil {
					sx = *top.ScrollX
				}
				if top.ScrollY != nil {
					sy = *top.ScrollY
				}
				cmdErr = ctrl.MovePointerDelta(*top.DX, *top.DY, sx, sy)
			}

		case "input_mouse_action":
			var top struct {
				Action  string   `json:"action"`
				Button  string   `json:"button"`
				ScrollX *float64 `json:"scrollX"`
				ScrollY *float64 `json:"scrollY"`
			}
			_ = json.Unmarshal(raw, &top)
			if top.Action == "" && len(env.Payload) > 0 {
				var sub struct {
					Action  string   `json:"action"`
					Button  string   `json:"button"`
					ScrollX *float64 `json:"scrollX"`
					ScrollY *float64 `json:"scrollY"`
				}
				_ = json.Unmarshal(env.Payload, &sub)
				if top.Action == "" {
					top.Action = sub.Action
				}
				if top.Button == "" {
					top.Button = sub.Button
				}
				if top.ScrollX == nil {
					top.ScrollX = sub.ScrollX
				}
				if top.ScrollY == nil {
					top.ScrollY = sub.ScrollY
				}
			}
			var sx, sy float64
			if top.ScrollX != nil {
				sx = *top.ScrollX
			}
			if top.ScrollY != nil {
				sy = *top.ScrollY
			}
			cmdErr = ctrl.MouseAction(top.Action, top.Button, sx, sy)

		case "input_keyboard":
			var top struct {
				Text      string   `json:"text"`
				Key       string   `json:"key"`
				Modifiers []string `json:"modifiers"`
			}
			_ = json.Unmarshal(raw, &top)
			if top.Text == "" && top.Key == "" && len(env.Payload) > 0 {
				var sub struct {
					Text      string   `json:"text"`
					Key       string   `json:"key"`
					Modifiers []string `json:"modifiers"`
				}
				_ = json.Unmarshal(env.Payload, &sub)
				if top.Text == "" {
					top.Text = sub.Text
				}
				if top.Key == "" {
					top.Key = sub.Key
				}
				if len(top.Modifiers) == 0 {
					top.Modifiers = sub.Modifiers
				}
			}
			cmdErr = ctrl.KeyboardInput(top.Text, top.Key, top.Modifiers)

		case "presenter_command":
			var top struct {
				Action string `json:"action"`
			}
			_ = json.Unmarshal(raw, &top)
			if top.Action == "" && len(env.Payload) > 0 {
				var sub struct {
					Action string `json:"action"`
				}
				_ = json.Unmarshal(env.Payload, &sub)
				top.Action = sub.Action
			}
			cmdErr = ctrl.PresenterCommand(top.Action)
		}

		if cmdErr != nil {
			h.sendJSON(c, map[string]any{
				"type":    "input_error",
				"code":    cmdErr.Code,
				"reason":  cmdErr.Reason,
				"message": cmdErr.Message,
			})
			return
		}
		h.notifyHostRemoteInputActivity(true, c.info.ID, c.info.Name, env.Type, false)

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
			h.sendJSON(c, map[string]any{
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

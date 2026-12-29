package persist

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

// Snapshot is the combined in-memory view of persisted control-plane config
// and clipboard/chat history.
type Snapshot struct {
	OfficeSecurity    security.OfficeConfig            `json:"officeSecurity"`
	ApprovedDevices   []string                         `json:"approvedDevices"`
	TargetedFiles     map[string]security.TargetedMeta `json:"targetedFiles"`
	Clipboard         []state.ClipboardItem            `json:"clipboardHistory"`
	Chat              []state.ChatMessage              `json:"chatHistory"`
	ShareLinks        []share.PersistedLink            `json:"shareLinks,omitempty"`
	RoomSettings      *state.RoomSettings              `json:"roomSettings,omitempty"`
	NetworkSettings   *netinfo.NetworkSettings         `json:"networkSettings,omitempty"`
	HostClipboardSync *state.HostClipboardSyncPolicy   `json:"hostClipboardSync,omitempty"`
	VaultDestination  string                           `json:"vaultDestination,omitempty"`
}

// ConfigSnapshot holds small, durability-critical control-plane state persisted
// in config.json.
type ConfigSnapshot struct {
	OfficeSecurity    security.OfficeConfig            `json:"officeSecurity"`
	ApprovedDevices   []string                         `json:"approvedDevices"`
	TargetedFiles     map[string]security.TargetedMeta `json:"targetedFiles"`
	ShareLinks        []share.PersistedLink            `json:"shareLinks,omitempty"`
	RoomSettings      *state.RoomSettings              `json:"roomSettings,omitempty"`
	NetworkSettings   *netinfo.NetworkSettings         `json:"networkSettings,omitempty"`
	HostClipboardSync *state.HostClipboardSyncPolicy   `json:"hostClipboardSync,omitempty"`
	VaultDestination  string                           `json:"vaultDestination,omitempty"`
}

// HistorySnapshot holds high-frequency clipboard and chat history persisted
// in history.json.
type HistorySnapshot struct {
	Clipboard []state.ClipboardItem `json:"clipboardHistory"`
	Chat      []state.ChatMessage   `json:"chatHistory"`
}

// Config extracts the control-plane config domain from a combined Snapshot.
func (s Snapshot) Config() ConfigSnapshot {
	return ConfigSnapshot{
		OfficeSecurity:    s.OfficeSecurity,
		ApprovedDevices:   s.ApprovedDevices,
		TargetedFiles:     s.TargetedFiles,
		ShareLinks:        s.ShareLinks,
		RoomSettings:      s.RoomSettings,
		NetworkSettings:   s.NetworkSettings,
		HostClipboardSync: s.HostClipboardSync,
		VaultDestination:  s.VaultDestination,
	}
}

// History extracts the clipboard and chat history domain from a combined Snapshot.
func (s Snapshot) History() HistorySnapshot {
	return HistorySnapshot{
		Clipboard: s.Clipboard,
		Chat:      s.Chat,
	}
}

// BuildConfigSnapshot assembles the persisted control-plane config snapshot from live stores.
func BuildConfigSnapshot(st *state.Store, sec *security.Manager, sh *share.Store) ConfigSnapshot {
	rs := st.RoomSettings()
	ns := st.NetworkSettings()
	hc := st.HostClipboardSync()
	return ConfigSnapshot{
		OfficeSecurity:    sec.OfficeStatus(),
		ApprovedDevices:   sec.ApprovedList(),
		TargetedFiles:     sec.TargetedSnapshot(),
		ShareLinks:        sh.Snapshot(),
		RoomSettings:      &rs,
		NetworkSettings:   &ns,
		HostClipboardSync: &hc,
		VaultDestination:  st.VaultDestination(),
	}
}

// BuildHistorySnapshot assembles the persisted clipboard and chat history snapshot from live state.
func BuildHistorySnapshot(st *state.Store) HistorySnapshot {
	return HistorySnapshot{
		Clipboard: st.ClipboardHistory(),
		Chat:      st.AllChatHistory(),
	}
}

// StatePath returns the legacy monolithic state.json path.
func StatePath(dataDir string) string {
	return filepath.Join(dataDir, "state.json")
}

// ConfigPath returns the path to the cold control-plane config.json file.
func ConfigPath(dataDir string) string {
	return filepath.Join(dataDir, "config.json")
}

// HistoryPath returns the path to the hot clipboard/chat history.json file.
func HistoryPath(dataDir string) string {
	return filepath.Join(dataDir, "history.json")
}

var persistedConfigKeys = []string{
	"officeSecurity",
	"approvedDevices",
	"targetedFiles",
	"shareLinks",
	"roomSettings",
	"networkSettings",
	"hostClipboardSync",
	"vaultDestination",
}

func hasPersistedConfigKeys(rawMap map[string]json.RawMessage) bool {
	for _, k := range persistedConfigKeys {
		if _, ok := rawMap[k]; ok {
			return true
		}
	}
	return false
}

func normalizeSettingsFromRawMap(
	rawMap map[string]json.RawMessage,
	roomOut **state.RoomSettings,
	netOut **netinfo.NetworkSettings,
	hostClipOut **state.HostClipboardSyncPolicy,
) {
	// Preserve default values for omitted fields in partial Node.js or legacy Go files.
	if rsRaw, ok := rawMap["roomSettings"]; ok && string(rsRaw) != "null" {
		rs := state.DefaultRoomSettings()
		if err := json.Unmarshal(rsRaw, &rs); err == nil {
			norm := state.NormalizeRoomSettings(rs)
			*roomOut = &norm
		}
	}
	if nsRaw, ok := rawMap["networkSettings"]; ok && string(nsRaw) != "null" {
		ns := netinfo.DefaultNetworkSettings()
		if err := json.Unmarshal(nsRaw, &ns); err == nil {
			norm := netinfo.NormalizeNetworkSettings(ns)
			*netOut = &norm
		}
	}
	if hcRaw, ok := rawMap["hostClipboardSync"]; ok && string(hcRaw) != "null" {
		hc := state.DefaultHostClipboardSyncPolicy()
		if err := json.Unmarshal(hcRaw, &hc); err == nil {
			*hostClipOut = &hc
		}
	}
}

func loadConfigFile(dataDir string) (ConfigSnapshot, bool, error) {
	raw, err := os.ReadFile(ConfigPath(dataDir))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ConfigSnapshot{}, false, nil
		}
		return ConfigSnapshot{}, false, err
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil {
		return ConfigSnapshot{}, false, err
	}
	// Ignore bootstrap-only config.json files (e.g. port/uploadsDir from install.ps1)
	// so legacy state.json migration still runs.
	if !hasPersistedConfigKeys(rawMap) {
		return ConfigSnapshot{}, false, nil
	}
	var cfg ConfigSnapshot
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return ConfigSnapshot{}, false, err
	}
	normalizeSettingsFromRawMap(rawMap, &cfg.RoomSettings, &cfg.NetworkSettings, &cfg.HostClipboardSync)
	return cfg, true, nil
}

func loadHistoryFile(dataDir string) (HistorySnapshot, bool, error) {
	raw, err := os.ReadFile(HistoryPath(dataDir))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return HistorySnapshot{}, false, nil
		}
		return HistorySnapshot{}, false, err
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var hist HistorySnapshot
	if err := json.Unmarshal(raw, &hist); err != nil {
		return HistorySnapshot{}, false, err
	}
	return hist, true, nil
}

func loadLegacyStateFile(dataDir string) (Snapshot, bool, error) {
	raw, err := os.ReadFile(StatePath(dataDir))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Snapshot{}, false, nil
		}
		return Snapshot{}, false, err
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil {
		return Snapshot{}, false, err
	}
	var snap Snapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return Snapshot{}, false, err
	}
	normalizeSettingsFromRawMap(rawMap, &snap.RoomSettings, &snap.NetworkSettings, &snap.HostClipboardSync)
	return snap, true, nil
}

// Load reads config.json and history.json when present, falling back to legacy
// state.json for transparent one-time migration without deleting state.json.
func Load(dataDir string) (Snapshot, bool, error) {
	cfgSnap, hasCfg, err := loadConfigFile(dataDir)
	if err != nil {
		return Snapshot{}, false, err
	}
	histSnap, hasHist, err := loadHistoryFile(dataDir)
	if err != nil {
		return Snapshot{}, false, err
	}

	var snap Snapshot
	if hasCfg {
		snap.OfficeSecurity = cfgSnap.OfficeSecurity
		snap.ApprovedDevices = cfgSnap.ApprovedDevices
		snap.TargetedFiles = cfgSnap.TargetedFiles
		snap.ShareLinks = cfgSnap.ShareLinks
		snap.RoomSettings = cfgSnap.RoomSettings
		snap.NetworkSettings = cfgSnap.NetworkSettings
		snap.HostClipboardSync = cfgSnap.HostClipboardSync
		snap.VaultDestination = cfgSnap.VaultDestination
	}
	if hasHist {
		snap.Clipboard = histSnap.Clipboard
		snap.Chat = histSnap.Chat
	}

	if hasCfg && hasHist {
		return snap, true, nil
	}

	legacySnap, hasLegacy, err := loadLegacyStateFile(dataDir)
	if err != nil {
		if hasCfg || hasHist {
			return snap, true, nil
		}
		return Snapshot{}, false, err
	}
	if !hasLegacy {
		return snap, hasCfg || hasHist, nil
	}

	if !hasCfg {
		snap.OfficeSecurity = legacySnap.OfficeSecurity
		snap.ApprovedDevices = legacySnap.ApprovedDevices
		snap.TargetedFiles = legacySnap.TargetedFiles
		snap.ShareLinks = legacySnap.ShareLinks
		snap.RoomSettings = legacySnap.RoomSettings
		snap.NetworkSettings = legacySnap.NetworkSettings
		snap.HostClipboardSync = legacySnap.HostClipboardSync
		snap.VaultDestination = legacySnap.VaultDestination
		_ = SaveConfig(dataDir, snap.Config())
	}
	if !hasHist {
		snap.Clipboard = legacySnap.Clipboard
		snap.Chat = legacySnap.Chat
		_ = SaveHistory(dataDir, snap.History())
	}
	return snap, true, nil
}

func writeJSONAtomic(targetPath, tmpPattern string, v any) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, tmpPattern)
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// SaveConfig writes config.json atomically with compact JSON and 0600 permissions.
func SaveConfig(dataDir string, cfg ConfigSnapshot) error {
	return writeJSONAtomic(ConfigPath(dataDir), "config-*.tmp", cfg)
}

// SaveHistory writes history.json atomically with compact JSON and 0600 permissions.
func SaveHistory(dataDir string, hist HistorySnapshot) error {
	return writeJSONAtomic(HistoryPath(dataDir), "history-*.tmp", hist)
}

// Save writes both config.json and history.json atomically.
func Save(dataDir string, snap Snapshot) error {
	if err := SaveConfig(dataDir, snap.Config()); err != nil {
		return err
	}
	return SaveHistory(dataDir, snap.History())
}

// Writer coalesces concurrent persistence requests for a single domain into
// single-flight atomic disk writes.
type Writer struct {
	mu       sync.Mutex
	cond     *sync.Cond
	wakeCh   chan struct{}
	writeFn  func() error
	debounce time.Duration

	dirty    bool
	writing  bool
	running  bool
	flushReq bool
	gen      uint64
	flushed  uint64
	lastErr  error

	writeCount atomic.Int64
}

// NewWriter creates a coalesced single-flight writer. When debounce > 0, rapid
// MarkDirty calls coalesce for up to debounce before flushing; Flush and SaveNow
// bypass the debounce wait immediately.
func NewWriter(debounce time.Duration, writeFn func() error) *Writer {
	w := &Writer{
		wakeCh:   make(chan struct{}, 1),
		writeFn:  writeFn,
		debounce: debounce,
	}
	w.cond = sync.NewCond(&w.mu)
	return w
}

// MarkDirty schedules an asynchronous coalesced write if one is not already queued.
func (w *Writer) MarkDirty() {
	if w == nil || w.writeFn == nil {
		return
	}
	w.mu.Lock()
	w.gen++
	w.dirty = true
	if !w.running {
		w.running = true
		go w.loop()
	}
	w.mu.Unlock()
}

// Flush synchronously waits for any pending or in-flight writes to complete,
// bypassing any active debounce wait.
func (w *Writer) Flush() error {
	if w == nil || w.writeFn == nil {
		return nil
	}
	w.mu.Lock()
	targetGen := w.gen
	if !w.dirty && !w.writing {
		err := w.lastErr
		w.mu.Unlock()
		return err
	}
	w.flushReq = true
	select {
	case w.wakeCh <- struct{}{}:
	default:
	}
	for w.flushed < targetGen {
		w.cond.Wait()
	}
	err := w.lastErr
	w.mu.Unlock()
	return err
}

// SaveNow marks the domain dirty and synchronously flushes it through the
// single-flight writer so durability is guaranteed before returning.
func (w *Writer) SaveNow() error {
	if w == nil || w.writeFn == nil {
		return nil
	}
	w.mu.Lock()
	w.gen++
	targetGen := w.gen
	w.dirty = true
	w.flushReq = true
	if !w.running {
		w.running = true
		go w.loop()
	} else {
		select {
		case w.wakeCh <- struct{}{}:
		default:
		}
	}
	for w.flushed < targetGen {
		w.cond.Wait()
	}
	err := w.lastErr
	w.mu.Unlock()
	return err
}

// WriteCount returns the total number of completed writeFn invocations.
func (w *Writer) WriteCount() int64 {
	if w == nil {
		return 0
	}
	return w.writeCount.Load()
}

func (w *Writer) loop() {
	for {
		w.mu.Lock()
		if !w.dirty {
			w.running = false
			w.flushReq = false
			w.cond.Broadcast()
			w.mu.Unlock()
			return
		}
		shouldDebounce := w.debounce > 0 && !w.flushReq
		if shouldDebounce {
			select {
			case <-w.wakeCh:
			default:
			}
		}
		w.mu.Unlock()

		if shouldDebounce {
			timer := time.NewTimer(w.debounce)
			select {
			case <-timer.C:
			case <-w.wakeCh:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
			}
		}

		w.mu.Lock()
		if !w.dirty {
			w.running = false
			w.flushReq = false
			w.cond.Broadcast()
			w.mu.Unlock()
			return
		}
		targetGen := w.gen
		w.dirty = false
		w.writing = true
		w.mu.Unlock()

		err := w.writeFn()
		w.writeCount.Add(1)

		w.mu.Lock()
		w.writing = false
		w.flushed = targetGen
		w.lastErr = err
		if !w.dirty {
			w.flushReq = false
		}
		w.cond.Broadcast()
		w.mu.Unlock()
	}
}

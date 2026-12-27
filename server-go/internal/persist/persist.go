package persist

import (
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

type Snapshot struct {
	OfficeSecurity   security.OfficeConfig            `json:"officeSecurity"`
	ApprovedDevices  []string                         `json:"approvedDevices"`
	TargetedFiles    map[string]security.TargetedMeta `json:"targetedFiles"`
	Clipboard        []state.ClipboardItem            `json:"clipboardHistory"`
	Chat             []state.ChatMessage              `json:"chatHistory"`
	ShareLinks       []share.PersistedLink            `json:"shareLinks,omitempty"`
	RoomSettings     *state.RoomSettings              `json:"roomSettings,omitempty"`
	NetworkSettings  *netinfo.NetworkSettings         `json:"networkSettings,omitempty"`
	VaultDestination string                           `json:"vaultDestination,omitempty"`
}

func StatePath(dataDir string) string {
	return filepath.Join(dataDir, "state.json")
}

func Load(dataDir string) (Snapshot, bool, error) {
	p := StatePath(dataDir)
	raw, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return Snapshot{}, false, nil
		}
		return Snapshot{}, false, err
	}
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil {
		return Snapshot{}, false, err
	}
	var snap Snapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return Snapshot{}, false, err
	}
	// Preserve default values for omitted fields in partial Node.js or legacy Go state.json files.
	if rsRaw, ok := rawMap["roomSettings"]; ok && string(rsRaw) != "null" {
		rs := state.DefaultRoomSettings()
		if err := json.Unmarshal(rsRaw, &rs); err == nil {
			norm := state.NormalizeRoomSettings(rs)
			snap.RoomSettings = &norm
		}
	}
	if nsRaw, ok := rawMap["networkSettings"]; ok && string(nsRaw) != "null" {
		ns := netinfo.DefaultNetworkSettings()
		if err := json.Unmarshal(nsRaw, &ns); err == nil {
			norm := netinfo.NormalizeNetworkSettings(ns)
			snap.NetworkSettings = &norm
		}
	}
	return snap, true, nil
}

// Save writes state.json atomically via temp file + chmod 0600 + rename.
func Save(dataDir string, snap Snapshot) error {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dataDir, "state-*.tmp")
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
	if err := os.Rename(tmpPath, StatePath(dataDir)); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

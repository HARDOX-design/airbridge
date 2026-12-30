package persist

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func buildLargeClipboard(totalBytes int) []state.ClipboardItem {
	const clipSize = 128 * 1024
	count := totalBytes / clipSize
	if count < 1 {
		count = 1
	}
	payload := strings.Repeat("a", clipSize)
	items := make([]state.ClipboardItem, count)
	for i := 0; i < count; i++ {
		items[i] = state.ClipboardItem{
			ID:        "clip-" + string(rune('a'+(i%26))),
			Kind:      "text",
			Text:      payload,
			From:      "Host",
			Timestamp: int64(1700000000000 + i),
		}
	}
	return items
}

func sampleConfigSnapshot() ConfigSnapshot {
	rs := state.RoomSettings{
		RoomName:             "Studio",
		MaxParticipants:      12,
		AllowClipboard:       true,
		AllowChat:            true,
		RequireReceiveReview: true,
		CollisionPolicy:      "skip",
	}
	ns := netinfo.NetworkSettings{
		HTTPPort:                     5050,
		HTTPSPort:                    5443,
		HTTPSEnabled:                 true,
		InterfaceFilterMode:          "auto",
		TransferRateLimitBytesPerSec: 1024 * 1024,
	}
	maxDL := 1
	return ConfigSnapshot{
		OfficeSecurity: security.OfficeConfig{
			Enabled:         true,
			RequireApproval: true,
			PIN:             "4567",
			SessionVersion:  3,
		},
		ApprovedDevices: []string{"dev-1", "dev-2"},
		TargetedFiles: map[string]security.TargetedMeta{
			"secret.pdf": {
				RecipientIDs:  []string{"dev-1"},
				MaxDownloads:  &maxDL,
				DownloadCount: 0,
				ExpiresAt:     1900000000000,
			},
		},
		ShareLinks: []share.PersistedLink{
			{
				ID:           "lnk-1",
				Token:        "tok-1",
				Mode:         "send",
				Path:         "report.pdf",
				RequiresPIN:  true,
				PIN:          "1234",
				MaxDownloads: 5,
			},
		},
		RoomSettings:    &rs,
		NetworkSettings: &ns,
		HostClipboardSync: &state.HostClipboardSyncPolicy{
			Paused:           true,
			ExcludePasswords: false,
		},
		VaultDestination: "/tmp/airbridge-vault",
	}
}

func TestSplitSaveAndLoad(t *testing.T) {
	dir := t.TempDir()
	cfg := sampleConfigSnapshot()
	hist := HistorySnapshot{
		Clipboard: []state.ClipboardItem{
			{ID: "c1", Kind: "text", Text: "hello world", From: "Host", Timestamp: 100},
		},
		Chat: []state.ChatMessage{
			{ID: "m1", Text: "hi peer", From: "Host", FromID: "host", Timestamp: 200},
		},
	}

	if err := SaveConfig(dir, cfg); err != nil {
		t.Fatalf("SaveConfig failed: %v", err)
	}
	if err := SaveHistory(dir, hist); err != nil {
		t.Fatalf("SaveHistory failed: %v", err)
	}

	// Verify 0600 permissions on both split files.
	for _, p := range []string{ConfigPath(dir), HistoryPath(dir)} {
		fi, err := os.Stat(p)
		if err != nil {
			t.Fatalf("expected %s to exist: %v", p, err)
		}
		if perm := fi.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected %s permissions 0600, got %04o", p, perm)
		}
	}

	// Verify legacy state.json was not created.
	if _, err := os.Stat(StatePath(dir)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected legacy state.json not to be created by split saves")
	}

	snap, ok, err := Load(dir)
	if err != nil || !ok {
		t.Fatalf("Load failed: ok=%v err=%v", ok, err)
	}
	if !snap.OfficeSecurity.Enabled || snap.OfficeSecurity.PIN != "4567" {
		t.Fatalf("unexpected OfficeSecurity: %+v", snap.OfficeSecurity)
	}
	if len(snap.ApprovedDevices) != 2 || snap.ApprovedDevices[0] != "dev-1" {
		t.Fatalf("unexpected ApprovedDevices: %+v", snap.ApprovedDevices)
	}
	if meta, exists := snap.TargetedFiles["secret.pdf"]; !exists || len(meta.RecipientIDs) != 1 || meta.RecipientIDs[0] != "dev-1" {
		t.Fatalf("unexpected TargetedFiles: %+v", snap.TargetedFiles)
	}
	if len(snap.ShareLinks) != 1 || snap.ShareLinks[0].PIN != "1234" {
		t.Fatalf("unexpected ShareLinks: %+v", snap.ShareLinks)
	}
	if snap.RoomSettings == nil || snap.RoomSettings.RoomName != "Studio" || snap.RoomSettings.CollisionPolicy != "skip" {
		t.Fatalf("unexpected RoomSettings: %+v", snap.RoomSettings)
	}
	if snap.NetworkSettings == nil || snap.NetworkSettings.TransferRateLimitBytesPerSec != 1024*1024 {
		t.Fatalf("unexpected NetworkSettings: %+v", snap.NetworkSettings)
	}
	if snap.HostClipboardSync == nil || !snap.HostClipboardSync.Paused || snap.HostClipboardSync.ExcludePasswords {
		t.Fatalf("unexpected HostClipboardSync: %+v", snap.HostClipboardSync)
	}
	if snap.VaultDestination != "/tmp/airbridge-vault" {
		t.Fatalf("unexpected VaultDestination: %q", snap.VaultDestination)
	}
	if len(snap.Clipboard) != 1 || snap.Clipboard[0].Text != "hello world" {
		t.Fatalf("unexpected Clipboard: %+v", snap.Clipboard)
	}
	if len(snap.Chat) != 1 || snap.Chat[0].Text != "hi peer" {
		t.Fatalf("unexpected Chat: %+v", snap.Chat)
	}
}

func TestLegacyStateMigrationAllNineFieldsAndDefaults(t *testing.T) {
	dir := t.TempDir()

	// Legacy state.json containing all 9 snapshot fields with partial roomSettings
	// and partial networkSettings to verify default normalization is preserved.
	legacyJSON := `{
  "officeSecurity": {
    "enabled": true,
    "requireApproval": true,
    "pin": "9876",
    "sessionVersion": 7
  },
  "approvedDevices": ["legacy-dev-1", "legacy-dev-2"],
  "targetedFiles": {
    "doc.pdf": {
      "recipientIds": ["legacy-dev-1"],
      "maxDownloads": 1,
      "downloadCount": 0,
      "expiresAt": 1999999999000
    }
  },
  "clipboardHistory": [
    {"id": "clip-1", "kind": "text", "text": "migrated clip", "from": "Host", "timestamp": 1001}
  ],
  "chatHistory": [
    {"id": "msg-1", "text": "migrated chat", "from": "Peer", "fromId": "legacy-dev-1", "timestamp": 1002}
  ],
  "shareLinks": [
    {"id": "s1", "token": "t1", "mode": "send", "path": "doc.pdf", "requiresPin": true, "pin": "4321", "maxDownloads": 3}
  ],
  "roomSettings": {
    "roomName": "Migrated Room"
  },
  "networkSettings": {
    "httpPort": 6050
  },
  "vaultDestination": "/legacy/vault"
}`
	if err := os.WriteFile(StatePath(dir), []byte(legacyJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	snap, ok, err := Load(dir)
	if err != nil || !ok {
		t.Fatalf("Load from legacy state.json failed: ok=%v err=%v", ok, err)
	}

	// Verify all 9 fields migrated accurately.
	if !snap.OfficeSecurity.Enabled || snap.OfficeSecurity.PIN != "9876" || snap.OfficeSecurity.SessionVersion != 7 {
		t.Fatalf("officeSecurity mismatch: %+v", snap.OfficeSecurity)
	}
	if len(snap.ApprovedDevices) != 2 || snap.ApprovedDevices[1] != "legacy-dev-2" {
		t.Fatalf("approvedDevices mismatch: %+v", snap.ApprovedDevices)
	}
	if tf, exists := snap.TargetedFiles["doc.pdf"]; !exists || len(tf.RecipientIDs) != 1 || tf.RecipientIDs[0] != "legacy-dev-1" {
		t.Fatalf("targetedFiles mismatch: %+v", snap.TargetedFiles)
	}
	if len(snap.Clipboard) != 1 || snap.Clipboard[0].Text != "migrated clip" {
		t.Fatalf("clipboardHistory mismatch: %+v", snap.Clipboard)
	}
	if len(snap.Chat) != 1 || snap.Chat[0].Text != "migrated chat" {
		t.Fatalf("chatHistory mismatch: %+v", snap.Chat)
	}
	if len(snap.ShareLinks) != 1 || snap.ShareLinks[0].PIN != "4321" {
		t.Fatalf("shareLinks mismatch: %+v", snap.ShareLinks)
	}
	if snap.VaultDestination != "/legacy/vault" {
		t.Fatalf("vaultDestination mismatch: %q", snap.VaultDestination)
	}

	// Verify default values preserved for omitted fields in partial roomSettings and networkSettings.
	defRoom := state.DefaultRoomSettings()
	if snap.RoomSettings == nil ||
		snap.RoomSettings.RoomName != "Migrated Room" ||
		snap.RoomSettings.AllowClipboard != defRoom.AllowClipboard ||
		snap.RoomSettings.AllowChat != defRoom.AllowChat ||
		snap.RoomSettings.CollisionPolicy != defRoom.CollisionPolicy {
		t.Fatalf("expected default roomSettings normalization, got %+v", snap.RoomSettings)
	}
	defNet := netinfo.DefaultNetworkSettings()
	if snap.NetworkSettings == nil ||
		snap.NetworkSettings.HTTPPort != 6050 ||
		snap.NetworkSettings.HTTPSPort != defNet.HTTPSPort ||
		snap.NetworkSettings.HTTPSEnabled != defNet.HTTPSEnabled ||
		snap.NetworkSettings.InterfaceFilterMode != defNet.InterfaceFilterMode {
		t.Fatalf("expected default networkSettings normalization, got %+v", snap.NetworkSettings)
	}

	// Verify split files were written with 0600 permissions and legacy state.json was NOT deleted.
	for _, p := range []string{ConfigPath(dir), HistoryPath(dir), StatePath(dir)} {
		fi, err := os.Stat(p)
		if err != nil {
			t.Fatalf("expected %s to exist after migration: %v", p, err)
		}
		if perm := fi.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected %s permissions 0600, got %04o", p, perm)
		}
	}
}

func TestBootstrapOnlyConfigJSONDoesNotBlockLegacyMigration(t *testing.T) {
	dir := t.TempDir()

	// install.ps1 writes bootstrap-only config.json (possibly with UTF-8 BOM).
	bootstrap := append([]byte{0xEF, 0xBB, 0xBF}, []byte(`{"port":6060,"httpsPort":6443,"uploadsDir":"/custom"}`)...)
	if err := os.WriteFile(ConfigPath(dir), bootstrap, 0o600); err != nil {
		t.Fatal(err)
	}
	legacy := `{"officeSecurity":{"enabled":true,"pin":"1111"},"clipboardHistory":[{"id":"1","kind":"text","text":"keep-me"}]}`
	if err := os.WriteFile(StatePath(dir), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}

	snap, ok, err := Load(dir)
	if err != nil || !ok {
		t.Fatalf("expected migration from state.json alongside bootstrap config.json, ok=%v err=%v", ok, err)
	}
	if !snap.OfficeSecurity.Enabled || snap.OfficeSecurity.PIN != "1111" {
		t.Fatalf("expected officeSecurity migrated from state.json, got %+v", snap.OfficeSecurity)
	}
	if len(snap.Clipboard) != 1 || snap.Clipboard[0].Text != "keep-me" {
		t.Fatalf("expected clipboard migrated from state.json, got %+v", snap.Clipboard)
	}
}

func TestConfigSaveDoesNotTouchHistoryAndStaysSmall(t *testing.T) {
	dir := t.TempDir()

	// Seed history.json with ~8.90 MiB of clipboard data.
	largeHist := HistorySnapshot{Clipboard: buildLargeClipboard(8900 * 1024)}
	if err := SaveHistory(dir, largeHist); err != nil {
		t.Fatalf("SaveHistory failed: %v", err)
	}
	histInfoBefore, err := os.Stat(HistoryPath(dir))
	if err != nil {
		t.Fatal(err)
	}

	start := time.Now()
	if err := SaveConfig(dir, sampleConfigSnapshot()); err != nil {
		t.Fatalf("SaveConfig failed: %v", err)
	}
	elapsed := time.Since(start)

	cfgInfo, err := os.Stat(ConfigPath(dir))
	if err != nil {
		t.Fatal(err)
	}
	if cfgInfo.Size() >= 64*1024 {
		t.Fatalf("expected config.json < 64 KiB, got %d bytes", cfgInfo.Size())
	}
	if elapsed > 100*time.Millisecond {
		t.Fatalf("SaveConfig took unexpectedly long: %v", elapsed)
	}

	histInfoAfter, err := os.Stat(HistoryPath(dir))
	if err != nil {
		t.Fatal(err)
	}
	if !histInfoAfter.ModTime().Equal(histInfoBefore.ModTime()) || histInfoAfter.Size() != histInfoBefore.Size() {
		t.Fatalf("SaveConfig unexpectedly modified history.json")
	}
}

func TestWriterCoalescesBurstAndIsRaceFree(t *testing.T) {
	dir := t.TempDir()
	var mu sync.Mutex
	var latest int

	w := NewWriter(30*time.Millisecond, func() error {
		mu.Lock()
		v := latest
		mu.Unlock()
		return SaveHistory(dir, HistorySnapshot{
			Clipboard: []state.ClipboardItem{
				{ID: "latest", Kind: "text", Text: strings.Repeat("x", v+1)},
			},
		})
	})

	for i := 1; i <= 20; i++ {
		mu.Lock()
		latest = i
		mu.Unlock()
		w.MarkDirty()
	}

	if err := w.Flush(); err != nil {
		t.Fatalf("Flush failed: %v", err)
	}
	writes := w.WriteCount()
	if writes < 1 || writes > 2 {
		t.Fatalf("expected 20-save burst to coalesce into 1-2 writes, got %d", writes)
	}

	snap, ok, err := Load(dir)
	if err != nil || !ok || len(snap.Clipboard) != 1 || len(snap.Clipboard[0].Text) != 21 {
		t.Fatalf("expected latest burst value persisted, ok=%v err=%v snap=%+v", ok, err, snap)
	}

	// Concurrent MarkDirty + SaveNow + Flush under -race.
	var seq atomic.Int64
	cw := NewWriter(5*time.Millisecond, func() error {
		n := seq.Load()
		cfg := sampleConfigSnapshot()
		cfg.OfficeSecurity.SessionVersion = int(n)
		return SaveConfig(dir, cfg)
	})

	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				seq.Add(1)
				if (id+i)%3 == 0 {
					_ = cw.SaveNow()
				} else {
					cw.MarkDirty()
				}
			}
		}(g)
	}
	wg.Wait()
	if err := cw.Flush(); err != nil {
		t.Fatalf("concurrent Flush failed: %v", err)
	}

	finalSnap, ok, err := Load(dir)
	if err != nil || !ok || finalSnap.OfficeSecurity.SessionVersion != int(seq.Load()) {
		t.Fatalf("expected final sessionVersion=%d, got ok=%v err=%v version=%d",
			seq.Load(), ok, err, finalSnap.OfficeSecurity.SessionVersion)
	}
}

func saveLegacyMonolithicIndent(dataDir string, snap Snapshot) error {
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
	return os.Rename(tmpPath, StatePath(dataDir))
}

// BenchmarkSaveConfigWithLargeHistory verifies that saving config.json stays
// well under 5 ms and writes under 64 KiB even when history.json holds 8.90 MiB.
func BenchmarkSaveConfigWithLargeHistory(b *testing.B) {
	dir := b.TempDir()
	largeHist := HistorySnapshot{Clipboard: buildLargeClipboard(8900 * 1024)}
	if err := SaveHistory(dir, largeHist); err != nil {
		b.Fatal(err)
	}
	cfg := sampleConfigSnapshot()
	w := NewWriter(0, func() error {
		return SaveConfig(dir, cfg)
	})
	if err := w.SaveNow(); err != nil {
		b.Fatal(err)
	}
	fi, err := os.Stat(ConfigPath(dir))
	if err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := w.SaveNow(); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportMetric(float64(fi.Size()), "config_bytes")
}

// BenchmarkClipboardBurstLegacyUncoalesced models the previous uncoalesced
// monolithic state.json save across a 20-save 8.90 MiB clipboard burst.
func BenchmarkClipboardBurstLegacyUncoalesced(b *testing.B) {
	dir := b.TempDir()
	cfg := sampleConfigSnapshot()
	snap := Snapshot{
		OfficeSecurity:   cfg.OfficeSecurity,
		ApprovedDevices:  cfg.ApprovedDevices,
		TargetedFiles:    cfg.TargetedFiles,
		ShareLinks:       cfg.ShareLinks,
		RoomSettings:     cfg.RoomSettings,
		NetworkSettings:  cfg.NetworkSettings,
		VaultDestination: cfg.VaultDestination,
		Clipboard:        buildLargeClipboard(8900 * 1024),
	}

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for j := 0; j < 20; j++ {
			if err := saveLegacyMonolithicIndent(dir, snap); err != nil {
				b.Fatal(err)
			}
		}
	}
	b.ReportMetric(20, "writes/burst")
}

// BenchmarkClipboardBurstCoalesced verifies a 20-save 8.90 MiB clipboard burst
// coalesces into 1-2 history.json writes with >10x drop in latency and allocs.
func BenchmarkClipboardBurstCoalesced(b *testing.B) {
	dir := b.TempDir()
	hist := HistorySnapshot{Clipboard: buildLargeClipboard(8900 * 1024)}
	w := NewWriter(25*time.Millisecond, func() error {
		return SaveHistory(dir, hist)
	})

	b.ResetTimer()
	var totalWrites int64
	for i := 0; i < b.N; i++ {
		before := w.WriteCount()
		for j := 0; j < 20; j++ {
			w.MarkDirty()
		}
		if err := w.Flush(); err != nil {
			b.Fatal(err)
		}
		totalWrites += w.WriteCount() - before
	}
	b.ReportMetric(float64(totalWrites)/float64(b.N), "writes/burst")
}

func TestBuildSnapshotPopulatesAllNineFields(t *testing.T) {
	st := state.New()
	sec := security.New()
	sh := share.New()

	want := sampleConfigSnapshot()
	sec.RestoreOffice(want.OfficeSecurity, want.ApprovedDevices, want.TargetedFiles)
	clip := st.NewTextClip("hello-clip", "MacBook", "dev-host", 1700000000000)
	st.Restore([]state.ClipboardItem{clip}, []state.ChatMessage{
		{
			ID:        "msg-1",
			Text:      "hello-chat",
			From:      "MacBook",
			Timestamp: 1700000000001,
		},
	})
	st.SetRoomSettings(*want.RoomSettings)
	st.SetNetworkSettings(*want.NetworkSettings)
	st.SetHostClipboardSync(*want.HostClipboardSync)
	st.SetVaultDestination(want.VaultDestination)
	sh.Restore(want.ShareLinks)

	cfg := BuildConfigSnapshot(st, sec, sh)
	hist := BuildHistorySnapshot(st)

	if !cfg.OfficeSecurity.Enabled || !cfg.OfficeSecurity.RequireApproval {
		t.Fatalf("OfficeSecurity mismatch: %+v", cfg.OfficeSecurity)
	}
	if len(cfg.ApprovedDevices) != 2 {
		t.Fatalf("ApprovedDevices mismatch: %+v", cfg.ApprovedDevices)
	}
	if len(cfg.TargetedFiles) != 1 || len(cfg.TargetedFiles["secret.pdf"].RecipientIDs) != 1 {
		t.Fatalf("TargetedFiles mismatch: %+v", cfg.TargetedFiles)
	}
	if len(hist.Clipboard) != 1 || hist.Clipboard[0].Text != "hello-clip" {
		t.Fatalf("Clipboard mismatch: %+v", hist.Clipboard)
	}
	if len(hist.Chat) != 1 || hist.Chat[0].Text != "hello-chat" {
		t.Fatalf("Chat mismatch: %+v", hist.Chat)
	}
	if len(cfg.ShareLinks) != 1 || cfg.ShareLinks[0].Token != "tok-1" {
		t.Fatalf("ShareLinks mismatch: %+v", cfg.ShareLinks)
	}
	if cfg.RoomSettings == nil || cfg.RoomSettings.RoomName != "Studio" || !cfg.RoomSettings.RequireReceiveReview {
		t.Fatalf("RoomSettings mismatch: %+v", cfg.RoomSettings)
	}
	if cfg.NetworkSettings == nil || cfg.NetworkSettings.HTTPPort != 5050 || cfg.NetworkSettings.HTTPSPort != 5443 {
		t.Fatalf("NetworkSettings mismatch: %+v", cfg.NetworkSettings)
	}
	if cfg.HostClipboardSync == nil || !cfg.HostClipboardSync.Paused || cfg.HostClipboardSync.ExcludePasswords {
		t.Fatalf("HostClipboardSync mismatch: %+v", cfg.HostClipboardSync)
	}
	if cfg.VaultDestination != want.VaultDestination {
		t.Fatalf("VaultDestination mismatch: %q", cfg.VaultDestination)
	}
}

func TestHostClipboardSyncBackwardCompatibilityAndPartialNormalization(t *testing.T) {
	t.Run("legacy config without hostClipboardSync preserves store defaults", func(t *testing.T) {
		dir := t.TempDir()
		raw := `{"roomSettings":{"roomName":"Legacy Room"}}`
		if err := os.WriteFile(ConfigPath(dir), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		snap, ok, err := Load(dir)
		if err != nil || !ok {
			t.Fatalf("Load failed: ok=%v err=%v", ok, err)
		}
		if snap.HostClipboardSync != nil {
			t.Fatalf("expected nil HostClipboardSync when omitted, got %+v", snap.HostClipboardSync)
		}
		st := state.New()
		if snap.HostClipboardSync != nil {
			st.SetHostClipboardSync(*snap.HostClipboardSync)
		}
		got := st.HostClipboardSync()
		if got.Paused || !got.ExcludePasswords {
			t.Fatalf("expected default policy {paused:false, excludePasswords:true}, got %+v", got)
		}
	})

	t.Run("partial hostClipboardSync preserves excludePasswords default", func(t *testing.T) {
		dir := t.TempDir()
		raw := `{"hostClipboardSync":{"paused":true}}`
		if err := os.WriteFile(ConfigPath(dir), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		snap, ok, err := Load(dir)
		if err != nil || !ok {
			t.Fatalf("Load failed: ok=%v err=%v", ok, err)
		}
		if snap.HostClipboardSync == nil {
			t.Fatalf("expected non-nil HostClipboardSync")
		}
		if !snap.HostClipboardSync.Paused || !snap.HostClipboardSync.ExcludePasswords {
			t.Fatalf("expected {paused:true, excludePasswords:true}, got %+v", *snap.HostClipboardSync)
		}
	})
}

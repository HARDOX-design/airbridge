package security

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func intPtr(v int) *int { return &v }

func TestTargetedNormalizationAndPermissions(t *testing.T) {
	m := New()
	m.RestoreOffice(OfficeConfig{}, nil, map[string]TargetedMeta{
		"/docs\\secret.txt": {
			RecipientIDs: []string{"dev_allowed"},
		},
		"./expired.txt": {
			RecipientIDs: []string{"dev_allowed"},
			ExpiresAt:    1000,
		},
		"exhausted.txt": {
			RecipientIDs:  []string{"dev_allowed"},
			MaxDownloads:  intPtr(1),
			DownloadCount: 1,
		},
	})

	// Path variants resolve to the same normalized key.
	for _, variant := range []string{"docs/secret.txt", "/docs/secret.txt", "docs//secret.txt", "./docs/secret.txt", `docs\secret.txt`} {
		if m.IsPermittedForFile(variant, false, "dev_unauthorized") {
			t.Fatalf("expected unauthorized peer denied for %q", variant)
		}
		if !m.IsPermittedForFile(variant, false, "dev_allowed") {
			t.Fatalf("expected allowed peer permitted for %q", variant)
		}
		if !m.IsPermittedForFile(variant, true, "") {
			t.Fatalf("expected host permitted for %q", variant)
		}
	}

	// Expired and exhausted files deny even listed recipients, but allow host.
	if m.IsPermittedForFile("expired.txt", false, "dev_allowed") {
		t.Fatalf("expected expired file denied for peer")
	}
	if !m.IsPermittedForFile("expired.txt", true, "") {
		t.Fatalf("expected expired file permitted for host")
	}
	if m.IsPermittedForFile("exhausted.txt", false, "dev_allowed") {
		t.Fatalf("expected exhausted file denied for peer")
	}
	if !m.IsPermittedForFile("exhausted.txt", true, "") {
		t.Fatalf("expected exhausted file permitted for host")
	}

	// Prefix checks block directory operations for unauthorized peers.
	if m.IsPermittedForPathOrPrefix("docs", false, "dev_unauthorized") {
		t.Fatalf("expected docs prefix denied for unauthorized peer")
	}
	if !m.IsPermittedForPathOrPrefix("docs", false, "dev_allowed") {
		t.Fatalf("expected docs prefix permitted for allowed peer")
	}
	if !m.IsPermittedForPathOrPrefix("docs", true, "") {
		t.Fatalf("expected docs prefix permitted for host")
	}
}

func TestConsumeTargetedDownloadAtomic(t *testing.T) {
	m := New()
	m.SetTargetedFile("once.txt", TargetedMeta{
		RecipientIDs: []string{"dev_allowed"},
		MaxDownloads: intPtr(1),
		ExpiresAt:    time.Now().Add(time.Hour).UnixMilli(),
	})

	// Host download does not consume peer download quota.
	if ok, consumed := m.ConsumeTargetedDownload("once.txt", true, ""); !ok || consumed {
		t.Fatalf("expected host permitted without consuming, got ok=%v consumed=%v", ok, consumed)
	}

	// Concurrent peer downloads: exactly one succeeds.
	var wins atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if ok, consumed := m.ConsumeTargetedDownload("once.txt", false, "dev_allowed"); ok && consumed {
				wins.Add(1)
			}
		}()
	}
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatalf("expected exactly 1 winning download, got %d", wins.Load())
	}
	if m.IsPermittedForFile("once.txt", false, "dev_allowed") {
		t.Fatalf("expected once.txt to be exhausted after 1 download")
	}
	meta, ok := m.GetTargetedFile("once.txt")
	if !ok || meta.DownloadCount != 1 {
		t.Fatalf("expected DownloadCount=1, got ok=%v meta=%#v", ok, meta)
	}
}

func TestRenameAndDeleteTargeted(t *testing.T) {
	m := New()
	m.SetTargetedFile("folder/a.txt", TargetedMeta{RecipientIDs: []string{"dev_allowed"}})
	m.SetTargetedFile("folder/sub/b.txt", TargetedMeta{RecipientIDs: []string{"dev_allowed"}})
	m.SetTargetedFile("single.txt", TargetedMeta{RecipientIDs: []string{"dev_allowed"}})

	if !m.RenameTargeted("single.txt", "single_renamed.txt", false) {
		t.Fatalf("expected file rename to update targeted map")
	}
	if _, ok := m.GetTargetedFile("single.txt"); ok {
		t.Fatalf("old key should be removed after rename")
	}
	if m.IsPermittedForFile("single_renamed.txt", false, "dev_unauthorized") {
		t.Fatalf("renamed file should remain restricted")
	}

	if !m.RenameTargeted("folder", "folder_new", true) {
		t.Fatalf("expected dir rename to update nested targeted keys")
	}
	if _, ok := m.GetTargetedFile("folder/a.txt"); ok {
		t.Fatalf("old nested key should be removed after dir rename")
	}
	if m.IsPermittedForFile("folder_new/a.txt", false, "dev_unauthorized") {
		t.Fatalf("renamed nested file should remain restricted")
	}
	if m.IsPermittedForFile("folder_new/sub/b.txt", false, "dev_unauthorized") {
		t.Fatalf("deeply nested renamed file should remain restricted")
	}

	if !m.DeleteTargeted("folder_new") {
		t.Fatalf("expected dir delete to remove nested targeted keys")
	}
	if _, ok := m.GetTargetedFile("folder_new/a.txt"); ok {
		t.Fatalf("nested key should be deleted")
	}
	if _, ok := m.GetTargetedFile("folder_new/sub/b.txt"); ok {
		t.Fatalf("deeply nested key should be deleted")
	}
	if !m.DeleteTargeted("single_renamed.txt") {
		t.Fatalf("expected file delete to remove targeted key")
	}
	if len(m.TargetedSnapshot()) != 0 {
		t.Fatalf("expected empty targeted map, got %#v", m.TargetedSnapshot())
	}
}

func TestAuditLogNonNilEmptyJSON(t *testing.T) {
	m := New()
	empty := m.AuditLog()
	if empty == nil {
		t.Fatalf("AuditLog() returned nil on fresh Manager, want non-nil empty slice")
	}
	raw, err := json.Marshal(empty)
	if err != nil {
		t.Fatalf("json.Marshal failed: %v", err)
	}
	if string(raw) != "[]" {
		t.Fatalf("json.Marshal(AuditLog()) = %s, want []", string(raw))
	}

	m.LogAudit("pin_ok", "127.0.0.1", "verified")
	copied := m.AuditLog()
	if len(copied) != 1 || copied[0].Action != "pin_ok" {
		t.Fatalf("unexpected AuditLog: %+v", copied)
	}
	copied[0].Action = "mutated"
	if again := m.AuditLog(); again[0].Action != "pin_ok" {
		t.Fatalf("expected AuditLog to return an independent copy, got %+v", again)
	}
}

func TestFilePermitSnapshotParity(t *testing.T) {
	m := New()
	if fn := m.FilePermitSnapshot(true, ""); fn != nil {
		t.Fatal("expected nil snapshot for host")
	}
	if fn := m.FilePermitSnapshot(false, "dev_any"); fn != nil {
		t.Fatal("expected nil snapshot when no targeted files exist")
	}

	m.SetTargetedFile("My Folder/Secret File.txt", TargetedMeta{RecipientIDs: []string{"dev_alice"}})
	m.SetTargetedFile("expired.txt", TargetedMeta{
		RecipientIDs: []string{"dev_alice"},
		ExpiresAt:    time.Now().Add(-time.Minute).UnixMilli(),
	})

	if fn := m.FilePermitSnapshot(true, ""); fn != nil {
		t.Fatal("expected nil snapshot for host even with targeted files")
	}

	aliceFn := m.FilePermitSnapshot(false, "dev_alice")
	if aliceFn == nil {
		t.Fatal("expected non-nil snapshot for alice due to expired.txt")
	}
	bobFn := m.FilePermitSnapshot(false, "dev_bob")
	if bobFn == nil {
		t.Fatal("expected non-nil snapshot for bob")
	}

	cases := []struct {
		devID string
		fn    func(string) bool
		path  string
	}{
		{"dev_alice", aliceFn, "My Folder/Secret File.txt"},
		{"dev_alice", aliceFn, "expired.txt"},
		{"dev_alice", aliceFn, "public.txt"},
		{"dev_bob", bobFn, "My Folder/Secret File.txt"},
		{"dev_bob", bobFn, "/My Folder\\Secret File.txt"},
		{"dev_bob", bobFn, " My Folder/Secret File.txt "},
		{"dev_bob", bobFn, "public file with spaces.txt"},
		{"dev_bob", bobFn, ""},
	}
	for _, tc := range cases {
		want := m.IsPermittedForFile(tc.path, false, tc.devID)
		got := tc.fn(tc.path)
		if got != want {
			t.Errorf("FilePermitSnapshot(%q)(%q) = %v, want %v", tc.devID, tc.path, got, want)
		}
	}
}

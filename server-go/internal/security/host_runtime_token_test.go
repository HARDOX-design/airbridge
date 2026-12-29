package security

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestWriteReadAndRemoveHostRuntimeToken(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "nested-data")
	mgr := New()
	secret := mgr.HostSecret()
	before := time.Now().UnixMilli()

	filePath, err := WriteHostRuntimeToken(dataDir, 5055, secret, 4242)
	if err != nil {
		t.Fatalf("WriteHostRuntimeToken failed: %v", err)
	}
	after := time.Now().UnixMilli()

	wantPath := filepath.Join(dataDir, "host-token-5055.json")
	if filePath != wantPath {
		t.Fatalf("unexpected file path: got %q, want %q", filePath, wantPath)
	}

	if runtime.GOOS != "windows" {
		dirInfo, err := os.Stat(dataDir)
		if err != nil {
			t.Fatalf("stat dataDir failed: %v", err)
		}
		if got := dirInfo.Mode().Perm(); got != 0o700 {
			t.Fatalf("expected dataDir mode 0700, got %04o", got)
		}
		fileInfo, err := os.Stat(filePath)
		if err != nil {
			t.Fatalf("stat token file failed: %v", err)
		}
		if got := fileInfo.Mode().Perm(); got != 0o600 {
			t.Fatalf("expected token file mode 0600, got %04o", got)
		}
	}

	// Verify exact JSON schema and values.
	raw, err := os.ReadFile(filePath)
	if err != nil {
		t.Fatalf("read token file failed: %v", err)
	}
	if len(raw) == 0 || raw[len(raw)-1] != '\n' {
		t.Fatalf("expected trailing newline in token file")
	}

	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal token JSON failed: %v", err)
	}
	if len(parsed) != 5 {
		t.Fatalf("expected exactly 5 JSON fields, got %d: %v", len(parsed), parsed)
	}

	rec, err := ReadHostRuntimeToken(dataDir, 5055)
	if err != nil {
		t.Fatalf("ReadHostRuntimeToken failed: %v", err)
	}
	if rec.Version != 1 {
		t.Fatalf("expected version 1, got %d", rec.Version)
	}
	if rec.PID != 4242 {
		t.Fatalf("expected pid 4242, got %d", rec.PID)
	}
	if rec.Port != 5055 {
		t.Fatalf("expected port 5055, got %d", rec.Port)
	}
	if rec.Token != secret {
		t.Fatalf("expected token %q, got %q", secret, rec.Token)
	}
	if rec.UpdatedAt < before || rec.UpdatedAt > after {
		t.Fatalf("updatedAt %d outside [%d, %d]", rec.UpdatedAt, before, after)
	}

	// Removal with a non-matching PID must not delete the file.
	if RemoveHostRuntimeToken(dataDir, 5055, 9999) {
		t.Fatalf("expected RemoveHostRuntimeToken to refuse mismatched PID")
	}
	if _, err := os.Stat(filePath); err != nil {
		t.Fatalf("token file should still exist after mismatched PID removal: %v", err)
	}

	// Removal with the matching PID deletes the file.
	if !RemoveHostRuntimeToken(dataDir, 5055, 4242) {
		t.Fatalf("expected RemoveHostRuntimeToken to delete matching PID file")
	}
	if _, err := os.Stat(filePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected token file to be removed, stat err=%v", err)
	}

	// Removing again returns false cleanly.
	if RemoveHostRuntimeToken(dataDir, 5055, 4242) {
		t.Fatalf("expected second RemoveHostRuntimeToken to return false")
	}
}

func TestHostRuntimeTokenValidation(t *testing.T) {
	dataDir := t.TempDir()

	if _, err := WriteHostRuntimeToken("", 5050, "abcdef", 100); err == nil {
		t.Fatalf("expected error for empty dataDir")
	}
	if _, err := WriteHostRuntimeToken(dataDir, 0, "abcdef", 100); err == nil {
		t.Fatalf("expected error for port 0")
	}
	if _, err := WriteHostRuntimeToken(dataDir, 70000, "abcdef", 100); err == nil {
		t.Fatalf("expected error for port > 65535")
	}
	if _, err := WriteHostRuntimeToken(dataDir, 5050, "", 100); err == nil {
		t.Fatalf("expected error for empty token")
	}

	// Corrupted JSON without a matching PID must not be deleted.
	corruptPath := filepath.Join(dataDir, "host-token-5051.json")
	if err := os.WriteFile(corruptPath, []byte("{not-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if RemoveHostRuntimeToken(dataDir, 5051, 100) {
		t.Fatalf("expected RemoveHostRuntimeToken to refuse corrupt file without matching PID")
	}
	if _, err := os.Stat(corruptPath); err != nil {
		t.Fatalf("corrupt file should remain untouched: %v", err)
	}
}

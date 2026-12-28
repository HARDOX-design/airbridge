package vault

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestValidateWritableDestinationConfinedInRoot(t *testing.T) {
	base := t.TempDir()

	// Creating a nested subdirectory inside an allowed root succeeds.
	nested := filepath.Join(base, "sub", "vault")
	canon, status, errMsg := ValidateWritableDestination(nested, base)
	if status != http.StatusOK || errMsg != "" {
		t.Fatalf("expected OK for nested destination, got status=%d err=%q", status, errMsg)
	}
	if _, err := os.Stat(canon); err != nil {
		t.Fatalf("expected created directory %q to exist: %v", canon, err)
	}

	// Selecting the allowed root itself succeeds.
	canonRoot, status, errMsg := ValidateWritableDestination(base, base)
	if status != http.StatusOK || errMsg != "" || canonRoot == "" {
		t.Fatalf("expected OK for root itself, got status=%d err=%q canon=%q", status, errMsg, canonRoot)
	}

	// Rejecting a path outside allowed roots.
	outside := filepath.Join(string(os.PathSeparator), "etc", "airbridge-nonexistent-test")
	if runtime.GOOS == "windows" {
		outside = `C:\Windows\System32\airbridge-nonexistent-test`
	}
	_, status, errMsg = ValidateWritableDestination(outside)
	if status != http.StatusBadRequest || errMsg == "" {
		t.Fatalf("expected 400 for outside path %q, got status=%d err=%q", outside, status, errMsg)
	}
}

func TestValidateWritableDestinationRejectsSymlinkEscape(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	allowed := t.TempDir()
	outside := t.TempDir()

	// Direct symlink inside allowed root pointing to another directory is rejected.
	directLink := filepath.Join(allowed, "direct-link")
	if err := os.Symlink(outside, directLink); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, status, errMsg := ValidateWritableDestination(directLink, allowed); status != http.StatusBadRequest || errMsg == "" {
		t.Fatalf("expected 400 for direct symlink, got status=%d err=%q", status, errMsg)
	}

	// Intermediate symlink pointing outside the allowed root must not allow MkdirAll outside the root.
	escapedSub := filepath.Join(directLink, "should-not-exist")
	if _, status, errMsg := ValidateWritableDestination(escapedSub, allowed); status != http.StatusBadRequest || errMsg == "" {
		t.Fatalf("expected 400 for intermediate symlink escape, got status=%d err=%q", status, errMsg)
	}
	if _, err := os.Stat(filepath.Join(outside, "should-not-exist")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected escaped subdirectory not to be created outside allowed root, stat err=%v", err)
	}
}

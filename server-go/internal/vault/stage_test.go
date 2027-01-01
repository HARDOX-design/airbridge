package vault

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestStageLocalPathsFilesAndNestedFolders(t *testing.T) {
	vaultDir := t.TempDir()
	srcDir := t.TempDir()

	store, err := Open(vaultDir)
	if err != nil {
		t.Fatalf("Open vault failed: %v", err)
	}
	defer func() { _ = store.Close() }()

	singleFile := filepath.Join(srcDir, "report.txt")
	if err := os.WriteFile(singleFile, []byte("hello airbridge"), 0o644); err != nil {
		t.Fatalf("write singleFile: %v", err)
	}

	nestedDir := filepath.Join(srcDir, "project")
	subDir := filepath.Join(nestedDir, "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nestedDir, "README.md"), []byte("# Project"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "notes.txt"), []byte("nested note"), 0o644); err != nil {
		t.Fatalf("write notes: %v", err)
	}
	// Hidden file and symlink inside folder should be skipped safely.
	if err := os.WriteFile(filepath.Join(nestedDir, ".DS_Store"), []byte("hidden"), 0o644); err != nil {
		t.Fatalf("write hidden: %v", err)
	}
	if err := os.Symlink(singleFile, filepath.Join(nestedDir, "link.txt")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	res, err := store.StageLocalPaths([]string{singleFile, nestedDir}, "auto_suffix")
	if err != nil {
		t.Fatalf("StageLocalPaths failed: %v", err)
	}
	if len(res.Files) != 3 {
		t.Fatalf("expected 3 staged files, got %d (%+v)", len(res.Files), res.Files)
	}
	if len(res.SkippedHidden) != 1 || res.SkippedHidden[0] != "project/.DS_Store" {
		t.Fatalf("expected 1 skipped hidden file, got %+v", res.SkippedHidden)
	}
	if len(res.SkippedSymlinks) != 1 || res.SkippedSymlinks[0] != "project/link.txt" {
		t.Fatalf("expected 1 skipped symlink, got %+v", res.SkippedSymlinks)
	}

	got, err := os.ReadFile(filepath.Join(vaultDir, "project", "sub", "notes.txt"))
	if err != nil {
		t.Fatalf("read staged nested file: %v", err)
	}
	if string(got) != "nested note" {
		t.Fatalf("unexpected nested content: %q", string(got))
	}

	// Verify collisionPolicy="skip" skips existing file without error.
	skipRes, err := store.StageLocalPaths([]string{singleFile}, "skip")
	if err != nil {
		t.Fatalf("StageLocalPaths skip failed: %v", err)
	}
	if len(skipRes.Files) != 0 || len(skipRes.SkippedFiles) != 1 {
		t.Fatalf("expected 0 staged and 1 skipped, got %+v", skipRes)
	}
}

func TestStageLocalPathsSecurityRejections(t *testing.T) {
	vaultDir := t.TempDir()
	srcDir := t.TempDir()

	store, err := Open(vaultDir)
	if err != nil {
		t.Fatalf("Open vault failed: %v", err)
	}
	defer func() { _ = store.Close() }()

	regular := filepath.Join(srcDir, "ok.txt")
	if err := os.WriteFile(regular, []byte("ok"), 0o644); err != nil {
		t.Fatalf("write regular: %v", err)
	}
	hidden := filepath.Join(srcDir, ".secret")
	if err := os.WriteFile(hidden, []byte("secret"), 0o644); err != nil {
		t.Fatalf("write hidden: %v", err)
	}
	symlink := filepath.Join(srcDir, "sym.txt")
	if err := os.Symlink(regular, symlink); err != nil {
		t.Fatalf("create symlink: %v", err)
	}
	inVault := filepath.Join(vaultDir, "already.txt")
	if err := os.WriteFile(inVault, []byte("inside"), 0o644); err != nil {
		t.Fatalf("write inVault: %v", err)
	}

	if _, err := store.StageLocalPaths([]string{hidden}, "auto_suffix"); !errors.Is(err, ErrHiddenPathForbidden) {
		t.Fatalf("expected ErrHiddenPathForbidden, got %v", err)
	}
	if _, err := store.StageLocalPaths([]string{symlink}, "auto_suffix"); !errors.Is(err, ErrSymlinkForbidden) {
		t.Fatalf("expected ErrSymlinkForbidden, got %v", err)
	}
	if _, err := store.StageLocalPaths([]string{srcDir + "/../etc/passwd"}, "auto_suffix"); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal, got %v", err)
	}
	if _, err := store.StageLocalPaths([]string{"relative/file.txt"}, "auto_suffix"); !errors.Is(err, ErrRelativePath) {
		t.Fatalf("expected ErrRelativePath, got %v", err)
	}
	if _, err := store.StageLocalPaths([]string{inVault}, "auto_suffix"); !errors.Is(err, ErrVaultOverlap) {
		t.Fatalf("expected ErrVaultOverlap, got %v", err)
	}
	if _, err := store.StageLocalPaths([]string{filepath.Dir(vaultDir)}, "auto_suffix"); !errors.Is(err, ErrVaultOverlap) {
		t.Fatalf("expected ErrVaultOverlap for parent of vault, got %v", err)
	}
	tooMany := make([]string, MaxStageInputPaths+1)
	for i := range tooMany {
		tooMany[i] = regular
	}
	if _, err := store.StageLocalPaths(tooMany, "auto_suffix"); !errors.Is(err, ErrTooManyStageInputs) {
		t.Fatalf("expected ErrTooManyStageInputs, got %v", err)
	}
}

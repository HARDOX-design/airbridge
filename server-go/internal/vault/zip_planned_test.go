package vault

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestStreamPlannedZipRejectsSymlinkReplacement(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "docs/report.txt", []byte("original-report"))
	writeVaultFile(t, dir, "docs/secret.txt", []byte("intra-vault-secret"))

	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("outside-secret"), 0o600); err != nil {
		t.Fatalf("WriteFile outside: %v", err)
	}

	t.Run("outside-vault symlink", func(t *testing.T) {
		plan, err := store.PlanFolderZip("docs")
		if err != nil {
			t.Fatalf("PlanFolderZip: %v", err)
		}
		target := filepath.Join(dir, "docs", "report.txt")
		if err := os.Remove(target); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		if err := os.Symlink(outsideFile, target); err != nil {
			t.Fatalf("Symlink outside: %v", err)
		}
		var buf bytes.Buffer
		err = store.StreamPlannedZip(&buf, plan)
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("StreamPlannedZip after outside symlink replacement = %v, want ErrForbidden", err)
		}
		// Restore regular file for subsequent subtests.
		_ = os.Remove(target)
		writeVaultFile(t, dir, "docs/report.txt", []byte("original-report"))
	})

	t.Run("intra-vault symlink", func(t *testing.T) {
		plan, err := store.PlanFolderZip("docs")
		if err != nil {
			t.Fatalf("PlanFolderZip: %v", err)
		}
		target := filepath.Join(dir, "docs", "report.txt")
		if err := os.Remove(target); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		if err := os.Symlink(filepath.Join(dir, "docs", "secret.txt"), target); err != nil {
			t.Fatalf("Symlink intra-vault: %v", err)
		}
		var buf bytes.Buffer
		err = store.StreamPlannedZip(&buf, plan)
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("StreamPlannedZip after intra-vault symlink replacement = %v, want ErrForbidden", err)
		}
		_ = os.Remove(target)
		writeVaultFile(t, dir, "docs/report.txt", []byte("original-report"))
	})

	t.Run("intermediate directory replaced by symlink", func(t *testing.T) {
		writeVaultFile(t, dir, "nested/sub/item.txt", []byte("nested-data"))
		plan, err := store.PlanFolderZip("nested")
		if err != nil {
			t.Fatalf("PlanFolderZip(nested): %v", err)
		}
		subDir := filepath.Join(dir, "nested", "sub")
		if err := os.RemoveAll(subDir); err != nil {
			t.Fatalf("RemoveAll: %v", err)
		}
		if err := os.Symlink(outsideDir, subDir); err != nil {
			t.Fatalf("Symlink dir: %v", err)
		}
		var buf bytes.Buffer
		err = store.StreamPlannedZip(&buf, plan)
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("StreamPlannedZip after dir symlink replacement = %v, want ErrForbidden", err)
		}
	})
}

func TestStreamPlannedZipRejectsNonRegularAndMissingReplacement(t *testing.T) {
	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "items/a.txt", []byte("hello"))

	t.Run("replaced by directory", func(t *testing.T) {
		plan, err := store.PlanFolderZip("items")
		if err != nil {
			t.Fatalf("PlanFolderZip: %v", err)
		}
		target := filepath.Join(dir, "items", "a.txt")
		if err := os.Remove(target); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		if err := os.Mkdir(target, 0o755); err != nil {
			t.Fatalf("Mkdir: %v", err)
		}
		var buf bytes.Buffer
		err = store.StreamPlannedZip(&buf, plan)
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("StreamPlannedZip after dir replacement = %v, want ErrForbidden", err)
		}
		_ = os.Remove(target)
		writeVaultFile(t, dir, "items/a.txt", []byte("hello"))
	})

	t.Run("deleted before streaming", func(t *testing.T) {
		plan, err := store.PlanFolderZip("items")
		if err != nil {
			t.Fatalf("PlanFolderZip: %v", err)
		}
		if err := os.Remove(filepath.Join(dir, "items", "a.txt")); err != nil {
			t.Fatalf("Remove: %v", err)
		}
		var buf bytes.Buffer
		err = store.StreamPlannedZip(&buf, plan)
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("StreamPlannedZip after file removal = %v, want ErrNotFound", err)
		}
	})
}

func TestPlanBatchPathsFilteredSinglePassAndModes(t *testing.T) {
	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "visible.txt", []byte("12345"))
	writeVaultFile(t, dir, "album/a.txt", []byte("aaa"))
	writeVaultFile(t, dir, "album/sub/b.txt", []byte("bbbb"))
	writeVaultFile(t, dir, "album/secret.txt", []byte("nope"))
	writeVaultFile(t, dir, "album/.hidden", []byte("ignored"))

	execPath := filepath.Join(dir, "run.sh")
	if err := os.WriteFile(execPath, []byte("#!/bin/sh\necho ok\n"), 0o755); err != nil {
		t.Fatalf("WriteFile run.sh: %v", err)
	}

	permit := func(rel string) bool {
		return !strings.HasSuffix(rel, "secret.txt")
	}

	plan, err := store.PlanBatchPathsFiltered([]string{"album", "album/sub/b.txt", "visible.txt", "run.sh"}, permit)
	if err != nil {
		t.Fatalf("PlanBatchPathsFiltered: %v", err)
	}
	wantNames := []string{"album/a.txt", "album/sub/b.txt", "visible.txt", "run.sh"}
	if len(plan.Entries) != len(wantNames) {
		t.Fatalf("PlanBatchPathsFiltered entries = %d, want %d: %+v", len(plan.Entries), len(wantNames), plan.Entries)
	}
	for i, want := range wantNames {
		if plan.Entries[i].ArchiveName != want {
			t.Errorf("entry[%d].ArchiveName = %q, want %q", i, plan.Entries[i].ArchiveName, want)
		}
	}

	var buf bytes.Buffer
	if err := store.StreamPlannedZip(&buf, plan); err != nil {
		t.Fatalf("StreamPlannedZip: %v", err)
	}
	if int64(buf.Len()) != plan.TotalSize {
		t.Fatalf("zip size mismatch: predicted=%d actual=%d", plan.TotalSize, buf.Len())
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	if len(zr.File) != len(wantNames) {
		t.Fatalf("zip entries = %d, want %d", len(zr.File), len(wantNames))
	}
	for _, zf := range zr.File {
		rc, err := zf.Open()
		if err != nil {
			t.Fatalf("open %s: %v", zf.Name, err)
		}
		got, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read %s: %v", zf.Name, err)
		}
		if zf.Name == "run.sh" {
			if string(got) != "#!/bin/sh\necho ok\n" {
				t.Errorf("run.sh content = %q", got)
			}
			if runtime.GOOS != "windows" && zf.Mode().Perm()&0o111 == 0 {
				t.Errorf("run.sh mode = %v, expected executable bit preserved", zf.Mode())
			}
		}
	}

	// Verify exact byte-for-byte parity with ValidateBatchPathsFiltered + PlanBatchZip.
	validated, err := store.ValidateBatchPathsFiltered([]string{"album", "album/sub/b.txt", "visible.txt", "run.sh"}, permit)
	if err != nil {
		t.Fatalf("ValidateBatchPathsFiltered: %v", err)
	}
	twoPassPlan, err := store.PlanBatchZip(validated)
	if err != nil {
		t.Fatalf("PlanBatchZip: %v", err)
	}
	if plan.TotalSize != twoPassPlan.TotalSize {
		t.Fatalf("single-pass TotalSize=%d != two-pass TotalSize=%d", plan.TotalSize, twoPassPlan.TotalSize)
	}
	var twoPassBuf bytes.Buffer
	if err := store.StreamPlannedZip(&twoPassBuf, twoPassPlan); err != nil {
		t.Fatalf("StreamPlannedZip two-pass: %v", err)
	}
	if !bytes.Equal(buf.Bytes(), twoPassBuf.Bytes()) {
		t.Fatal("single-pass batch ZIP bytes differ from two-pass ValidateBatchPathsFiltered + PlanBatchZip")
	}

	// Error cases match ValidateBatchPaths.
	if _, err := store.PlanBatchPaths([]string{"../escape.txt"}); !errors.Is(err, ErrForbidden) {
		t.Errorf("PlanBatchPaths(escape) = %v, want ErrForbidden", err)
	}
	if _, err := store.PlanBatchPaths([]string{"does-not-exist.txt"}); !errors.Is(err, ErrNotFound) {
		t.Errorf("PlanBatchPaths(missing) = %v, want ErrNotFound", err)
	}
	if runtime.GOOS != "windows" {
		linkPath := filepath.Join(dir, "link.txt")
		if err := os.Symlink(filepath.Join(dir, "visible.txt"), linkPath); err != nil {
			t.Fatalf("Symlink: %v", err)
		}
		if _, err := store.PlanBatchPaths([]string{"link.txt"}); !errors.Is(err, ErrForbidden) {
			t.Errorf("PlanBatchPaths(symlink) = %v, want ErrForbidden", err)
		}
	}
}

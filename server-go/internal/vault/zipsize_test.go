package vault

import (
	"archive/zip"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestPlanFolderZipMatchesActualByteLength(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer store.Close()

	// Empty vault root ZIP size must match too.
	emptyPlan, err := store.PlanFolderZip("")
	if err != nil {
		t.Fatalf("PlanFolderZip empty: %v", err)
	}
	var emptyBuf bytes.Buffer
	if err := store.StreamPlannedZip(&emptyBuf, emptyPlan); err != nil {
		t.Fatalf("StreamPlannedZip empty: %v", err)
	}
	if int64(emptyBuf.Len()) != emptyPlan.TotalSize {
		t.Fatalf("empty zip size mismatch: predicted=%d actual=%d", emptyPlan.TotalSize, emptyBuf.Len())
	}

	files := map[string][]byte{
		"alpha.txt":              []byte("hello airbridge"),
		"empty.bin":              {},
		"nested/sub/report.json": []byte(`{"ok":true}`),
		"nested/unicode-naam-फाइल-123.txt": []byte("utf8 entry name test payload"),
	}
	for rel, data := range files {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatalf("WriteFile %s: %v", rel, err)
		}
	}

	plan, err := store.PlanFolderZip("")
	if err != nil {
		t.Fatalf("PlanFolderZip: %v", err)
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
	if len(zr.File) != len(files) {
		t.Fatalf("zip entry count mismatch: got=%d want=%d", len(zr.File), len(files))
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
		want := files[zf.Name]
		if !bytes.Equal(got, want) {
			t.Fatalf("content mismatch for %s: got=%q want=%q", zf.Name, got, want)
		}
	}

	// Verify subfolder + batch plan sizing as well.
	subPlan, err := store.PlanFolderZip("nested")
	if err != nil {
		t.Fatalf("PlanFolderZip nested: %v", err)
	}
	var subBuf bytes.Buffer
	if err := store.StreamPlannedZip(&subBuf, subPlan); err != nil {
		t.Fatalf("StreamPlannedZip nested: %v", err)
	}
	if int64(subBuf.Len()) != subPlan.TotalSize {
		t.Fatalf("nested zip size mismatch: predicted=%d actual=%d", subPlan.TotalSize, subBuf.Len())
	}

	batchPlan, err := store.PlanBatchPaths([]string{"alpha.txt", "nested/sub/report.json"})
	if err != nil {
		t.Fatalf("PlanBatchPaths: %v", err)
	}
	var batchBuf bytes.Buffer
	if err := store.StreamPlannedZip(&batchBuf, batchPlan); err != nil {
		t.Fatalf("StreamPlannedZip batch: %v", err)
	}
	if int64(batchBuf.Len()) != batchPlan.TotalSize {
		t.Fatalf("batch zip size mismatch: predicted=%d actual=%d", batchPlan.TotalSize, batchBuf.Len())
	}
}

func TestCalcStoreZipSizeZip64Math(t *testing.T) {
	now := time.Now().UTC()
	entries := []StoreZipEntry{
		{ArchiveName: "big.bin", Size: 5 << 30, ModTime: now},
		{ArchiveName: "after.txt", Size: 100, ModTime: now},
	}
	got := calcStoreZipSize(entries)
	// First entry: 30 + 7 + 9 + 5GiB + 24 (zip64 dd)
	// Second entry: 30 + 9 + 9 + 100 + 16
	// CD entry 1: 46 + 7 + 9 + (4 + 16) (size >= uint32max)
	// CD entry 2: 46 + 9 + 9 + (4 + 8) (offset >= uint32max)
	// EOCD64 + Loc + EOCD: 56 + 20 + 22
	want := int64(30+7+9+(5<<30)+24) +
		int64(30+9+9+100+16) +
		int64(46+7+9+20) +
		int64(46+9+9+12) +
		int64(56+20+22)
	if got != want {
		t.Fatalf("zip64 size mismatch: got=%d want=%d", got, want)
	}
}

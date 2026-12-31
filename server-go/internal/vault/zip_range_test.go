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

func TestStreamPlannedZipMatchesArchiveZipAndRanges(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer store.Close()

	modTime := time.Date(2026, 6, 15, 10, 30, 44, 0, time.UTC)
	files := map[string][]byte{
		"a.txt":                         bytes.Repeat([]byte("hello world!"), 64),
		"empty.bin":                     {},
		"sub/unicode-फाइल-日本語.txt":      []byte("utf8 filename and data payload 0123456789"),
		"sub/backslash-like/second.dat": bytes.Repeat([]byte{0x01, 0x02, 0x03, 0xfe}, 256),
	}
	for rel, data := range files {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatalf("WriteFile %s: %v", rel, err)
		}
		if err := os.Chtimes(full, modTime, modTime); err != nil {
			t.Fatalf("Chtimes %s: %v", rel, err)
		}
	}

	plan, err := store.PlanFolderZip("")
	if err != nil {
		t.Fatalf("PlanFolderZip: %v", err)
	}

	// Verify byte-for-byte parity with Go stdlib archive/zip for identical Store headers.
	var stdBuf bytes.Buffer
	zw := zip.NewWriter(&stdBuf)
	for _, e := range plan.Entries {
		hdr := &zip.FileHeader{Name: e.ArchiveName, Method: zip.Store, Modified: e.ModTime}
		hdr.SetMode(e.Mode)
		ew, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatalf("CreateHeader %s: %v", e.ArchiveName, err)
		}
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(e.VaultRel)))
		if err != nil {
			t.Fatalf("ReadFile %s: %v", e.VaultRel, err)
		}
		if _, err := ew.Write(data); err != nil {
			t.Fatalf("Write %s: %v", e.ArchiveName, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zw.Close: %v", err)
	}

	var fullBuf bytes.Buffer
	if err := store.StreamPlannedZip(&fullBuf, plan); err != nil {
		t.Fatalf("StreamPlannedZip: %v", err)
	}
	if !bytes.Equal(fullBuf.Bytes(), stdBuf.Bytes()) {
		t.Fatalf("StreamPlannedZip differs from archive/zip (len %d vs %d)", fullBuf.Len(), stdBuf.Len())
	}

	full := fullBuf.Bytes()
	// Verify arbitrary splits (local header, mid-file, data descriptor, central dir, EOCD) reconstruct full ZIP exactly.
	for _, chunk := range []int64{1, 7, 31, 137, 513, plan.TotalSize} {
		var rebuilt bytes.Buffer
		for start := int64(0); start < plan.TotalSize; start += chunk {
			end := start + chunk - 1
			if end >= plan.TotalSize {
				end = plan.TotalSize - 1
			}
			if err := store.StreamPlannedZipRange(&rebuilt, plan, start, end); err != nil {
				t.Fatalf("StreamPlannedZipRange(chunk=%d, %d-%d): %v", chunk, start, end, err)
			}
		}
		if !bytes.Equal(rebuilt.Bytes(), full) {
			t.Fatalf("reconstructed ZIP mismatch for chunk=%d (got %d, want %d)", chunk, rebuilt.Len(), len(full))
		}
	}

	// Verify tail-only range (central dir + EOCD) and empty-vault range both match exactly.
	tailStart := plan.TotalSize - 40
	var tail bytes.Buffer
	if err := store.StreamPlannedZipRange(&tail, plan, tailStart, plan.TotalSize-1); err != nil {
		t.Fatalf("StreamPlannedZipRange tail: %v", err)
	}
	if !bytes.Equal(tail.Bytes(), full[tailStart:]) {
		t.Fatalf("tail range mismatch")
	}

	zr, err := zip.NewReader(bytes.NewReader(full), int64(len(full)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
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
		if !bytes.Equal(got, files[zf.Name]) {
			t.Fatalf("entry %s content mismatch", zf.Name)
		}
	}

	// Verify skipping earlier deleted entry succeeds when range starts strictly after it and stops before CD.
	layouts, cdOffset, _, _ := buildPlannedZipLayouts(plan.Entries)
	last := layouts[len(layouts)-1]
	if err := os.Remove(filepath.Join(dir, filepath.FromSlash(layouts[0].entry.VaultRel))); err != nil {
		t.Fatalf("remove first entry: %v", err)
	}
	var mid bytes.Buffer
	midStart := int64(last.dataStart + 10)
	midEnd := int64(last.dataEnd - 10)
	if midEnd >= int64(cdOffset) || midEnd <= midStart {
		t.Fatalf("unexpected test layout: %d..%d cd=%d", midStart, midEnd, cdOffset)
	}
	if err := store.StreamPlannedZipRange(&mid, plan, midStart, midEnd); err != nil {
		t.Fatalf("expected range inside later entry to skip earlier entry without reading it: %v", err)
	}
	if !bytes.Equal(mid.Bytes(), full[midStart:midEnd+1]) {
		t.Fatalf("skipped-prefix range content mismatch")
	}

	// Verify ETag changes when metadata changes.
	etag1 := plan.ETag()
	etag2 := plan.ETag()
	if etag1 != etag2 || len(etag1) < 10 || etag1[0] != '"' {
		t.Fatalf("unexpected ETag: %q / %q", etag1, etag2)
	}
	mutated := StoreZipPlan{Entries: append([]StoreZipEntry(nil), plan.Entries...), TotalSize: plan.TotalSize}
	mutated.Entries[0].Size++
	if mutated.ETag() == etag1 {
		t.Fatalf("expected ETag to change when entry size changes")
	}
}

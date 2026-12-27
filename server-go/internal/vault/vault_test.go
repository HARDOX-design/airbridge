package vault

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

type failingReader struct {
	prefix []byte
	sent   bool
	err    error
}

func (f *failingReader) Read(p []byte) (int, error) {
	if !f.sent && len(f.prefix) > 0 {
		f.sent = true
		n := copy(p, f.prefix)
		return n, nil
	}
	return 0, f.err
}

func openTestStore(t *testing.T) (*Store, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open(%q): %v", dir, err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store, dir
}

func writeVaultFile(t *testing.T, dir, rel string, data []byte) {
	t.Helper()
	full := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", rel, err)
	}
	if err := os.WriteFile(full, data, 0o644); err != nil {
		t.Fatalf("WriteFile(%s): %v", rel, err)
	}
}

func TestPathAndSymlinkGuardsAcrossMethods(t *testing.T) {
	store, dir := openTestStore(t)

	// Create an outside file and symlink it inside the vault.
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("top-secret"), 0o600); err != nil {
		t.Fatalf("WriteFile outside: %v", err)
	}
	symlinkFile := filepath.Join(dir, "link.txt")
	if err := os.Symlink(outsideFile, symlinkFile); err != nil {
		t.Fatalf("Symlink file: %v", err)
	}
	symlinkDir := filepath.Join(dir, "linkdir")
	if err := os.Symlink(outsideDir, symlinkDir); err != nil {
		t.Fatalf("Symlink dir: %v", err)
	}
	writeVaultFile(t, dir, "docs/hello.txt", []byte("hello"))

	forbiddenPaths := []string{
		"",
		"../secret.txt",
		"docs/../../secret.txt",
		"docs\\hello.txt",
		"bad\x00name.txt",
		".hidden",
		"docs/.hidden",
		"link.txt",
		"linkdir",
	}

	for _, p := range forbiddenPaths {
		if _, _, _, err := store.OpenFile(p); !errors.Is(err, ErrForbidden) {
			t.Errorf("OpenFile(%q) = %v, want ErrForbidden", p, err)
		}
		if err := store.Delete(p); !errors.Is(err, ErrForbidden) {
			t.Errorf("Delete(%q) = %v, want ErrForbidden", p, err)
		}
		if _, err := store.StatEntry(p); !errors.Is(err, ErrForbidden) {
			t.Errorf("StatEntry(%q) = %v, want ErrForbidden", p, err)
		}
		if _, _, err := store.Rename(p, "renamed.txt"); !errors.Is(err, ErrForbidden) {
			t.Errorf("Rename(%q, renamed.txt) = %v, want ErrForbidden", p, err)
		}
		if p != "" {
			if _, err := store.FolderManifest(p); !errors.Is(err, ErrForbidden) {
				t.Errorf("FolderManifest(%q) = %v, want ErrForbidden", p, err)
			}
		}
		if _, err := store.PlanBatchZip([]string{p}); !errors.Is(err, ErrForbidden) {
			t.Errorf("PlanBatchZip([%q]) = %v, want ErrForbidden", p, err)
		}
		if _, err := store.ValidateBatchPaths([]string{p}); !errors.Is(err, ErrForbidden) {
			t.Errorf("ValidateBatchPaths([%q]) = %v, want ErrForbidden", p, err)
		}
	}

	// Type-specific rejections.
	if _, _, _, err := store.OpenFile("docs"); !errors.Is(err, ErrIsDir) {
		t.Errorf("OpenFile(docs) = %v, want ErrIsDir", err)
	}
	if _, err := store.FolderManifest("docs/hello.txt"); !errors.Is(err, ErrForbidden) {
		t.Errorf("FolderManifest(file) = %v, want ErrForbidden", err)
	}
	if _, err := store.PlanBatchZip([]string{"docs"}); !errors.Is(err, ErrForbidden) {
		t.Errorf("PlanBatchZip(dir) = %v, want ErrForbidden", err)
	}

	// Missing path behavior.
	if _, _, _, err := store.OpenFile("missing.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("OpenFile(missing) = %v, want ErrNotFound", err)
	}
	if err := store.Delete("missing.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Delete(missing) = %v, want ErrNotFound", err)
	}
	if _, err := store.FolderManifest("missing-dir"); !errors.Is(err, ErrNotFound) {
		t.Errorf("FolderManifest(missing) = %v, want ErrNotFound", err)
	}
	if _, err := store.PlanBatchZip([]string{"missing.txt"}); !errors.Is(err, ErrNotFound) {
		t.Errorf("PlanBatchZip(missing) = %v, want ErrNotFound", err)
	}
	if _, err := store.ValidateBatchPaths([]string{"missing.txt"}); !errors.Is(err, ErrNotFound) {
		t.Errorf("ValidateBatchPaths(missing) = %v, want ErrNotFound", err)
	}
}

func TestStatEntryMissingAndExisting(t *testing.T) {
	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "folder/a.txt", []byte("1234"))
	writeVaultFile(t, dir, "folder/.hidden", []byte("999999"))

	// Missing path returns Exists=false and nil error.
	res, err := store.StatEntry("does/not/exist.txt")
	if err != nil {
		t.Fatalf("StatEntry(missing) err = %v, want nil", err)
	}
	if res.Exists || res.Path != "does/not/exist.txt" {
		t.Fatalf("StatEntry(missing) = %+v, want Exists=false", res)
	}

	// Regular file stat.
	fileRes, err := store.StatEntry("folder/a.txt")
	if err != nil {
		t.Fatalf("StatEntry(file) err = %v", err)
	}
	if !fileRes.Exists || fileRes.IsDirectory || fileRes.Size != 4 {
		t.Fatalf("StatEntry(file) = %+v, want regular file size 4", fileRes)
	}

	// Directory stat excludes hidden files.
	dirRes, err := store.StatEntry("folder")
	if err != nil {
		t.Fatalf("StatEntry(dir) err = %v", err)
	}
	if !dirRes.Exists || !dirRes.IsDirectory || dirRes.Size != 4 {
		t.Fatalf("StatEntry(dir) = %+v, want directory size 4", dirRes)
	}
}

func TestRenameErrorPrecedenceAndBehavior(t *testing.T) {
	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "sub/one.txt", []byte("one"))
	writeVaultFile(t, dir, "sub/two.txt", []byte("two"))

	// Invalid new name takes precedence over ErrNotFound for a missing source.
	invalidNames := []string{"", "   ", ".", "..", ".hidden", "a/b", `a\b`, "bad\x00name", strings.Repeat("a", 256)}
	for _, bad := range invalidNames {
		if _, _, err := store.Rename("sub/missing.txt", bad); !errors.Is(err, ErrInvalidName) {
			t.Errorf("Rename(missing, %q) = %v, want ErrInvalidName", bad, err)
		}
	}

	// Invalid source path still returns ErrForbidden before ErrInvalidName.
	if _, _, err := store.Rename("../escape.txt", ".bad"); !errors.Is(err, ErrForbidden) {
		t.Errorf("Rename(../escape.txt, .bad) = %v, want ErrForbidden", err)
	}

	// Valid new name on missing source returns ErrNotFound.
	if _, _, err := store.Rename("sub/missing.txt", "ok.txt"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Rename(missing, ok.txt) = %v, want ErrNotFound", err)
	}

	// Conflict with another existing entry returns ErrConflict.
	if _, _, err := store.Rename("sub/one.txt", "two.txt"); !errors.Is(err, ErrConflict) {
		t.Errorf("Rename(one -> two) = %v, want ErrConflict", err)
	}

	// Renaming to the same name is a no-op.
	got, isDir, err := store.Rename("sub/one.txt", "one.txt")
	if err != nil || isDir || got != "sub/one.txt" {
		t.Fatalf("Rename(same) = (%q, %v, %v), want (sub/one.txt, false, nil)", got, isDir, err)
	}

	// Successful rename within parent directory.
	got, isDir, err = store.Rename("sub/one.txt", "renamed.txt")
	if err != nil || isDir || got != "sub/renamed.txt" {
		t.Fatalf("Rename(valid) = (%q, %v, %v), want (sub/renamed.txt, false, nil)", got, isDir, err)
	}
	if store.Exists("sub/one.txt") || !store.Exists("sub/renamed.txt") {
		t.Fatalf("expected sub/one.txt moved to sub/renamed.txt")
	}
}

func TestUploadPoliciesAndSemantics(t *testing.T) {
	store, dir := openTestStore(t)

	// auto_suffix (default) creates nested dirs and allocates suffixed names on collision.
	rel1, n1, skipped1, err := store.SaveStreamRel("nested/report.txt", "auto_suffix", strings.NewReader("v1"))
	if err != nil || skipped1 || rel1 != "nested/report.txt" || n1 != 2 {
		t.Fatalf("SaveStreamRel(auto_suffix #1) = (%q, %d, %v, %v)", rel1, n1, skipped1, err)
	}
	rel2, n2, skipped2, err := store.SaveStreamRel("nested/report.txt", "", strings.NewReader("v22"))
	if err != nil || skipped2 || rel2 != "nested/report (1).txt" || n2 != 3 {
		t.Fatalf("SaveStreamRel(auto_suffix #2) = (%q, %d, %v, %v)", rel2, n2, skipped2, err)
	}

	// skip skips existing file without modifying it.
	relSkip, nSkip, skipped, err := store.SaveStreamRel("nested/report.txt", "skip", strings.NewReader("ignored"))
	if err != nil || !skipped || relSkip != "nested/report.txt" || nSkip != 0 {
		t.Fatalf("SaveStreamRel(skip existing) = (%q, %d, %v, %v)", relSkip, nSkip, skipped, err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "nested", "report.txt"))
	if err != nil || string(got) != "v1" {
		t.Fatalf("skip modified existing file: %q, err=%v", got, err)
	}

	// overwrite replaces existing file content.
	relOv, nOv, skippedOv, err := store.SaveStreamRel("nested/report.txt", "overwrite", strings.NewReader("overwritten"))
	if err != nil || skippedOv || relOv != "nested/report.txt" || nOv != int64(len("overwritten")) {
		t.Fatalf("SaveStreamRel(overwrite) = (%q, %d, %v, %v)", relOv, nOv, skippedOv, err)
	}
	got, err = os.ReadFile(filepath.Join(dir, "nested", "report.txt"))
	if err != nil || string(got) != "overwritten" {
		t.Fatalf("overwrite content = %q, err=%v", got, err)
	}

	// overwrite rejects existing directory and symlink.
	if _, _, _, err := store.SaveStreamRel("nested", "overwrite", strings.NewReader("x")); !errors.Is(err, ErrForbidden) {
		t.Errorf("SaveStreamRel(overwrite dir) = %v, want ErrForbidden", err)
	}
	outsideFile := filepath.Join(t.TempDir(), "out.txt")
	if err := os.WriteFile(outsideFile, []byte("out"), 0o600); err != nil {
		t.Fatalf("WriteFile outside: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(dir, "sym.txt")); err != nil {
		t.Fatalf("Symlink: %v", err)
	}
	if _, _, _, err := store.SaveStreamRel("sym.txt", "overwrite", strings.NewReader("x")); !errors.Is(err, ErrForbidden) {
		t.Errorf("SaveStreamRel(overwrite symlink) = %v, want ErrForbidden", err)
	}

	// SaveStream uses single-leaf path.Base and strips null bytes, whereas SaveStreamRel preserves nested paths and rejects null bytes.
	if _, _, _, err := store.SaveStreamRel("a/b\x00c.txt", "auto_suffix", strings.NewReader("x")); !errors.Is(err, ErrForbidden) {
		t.Errorf("SaveStreamRel(null byte) = %v, want ErrForbidden", err)
	}
	name1, wn1, err := store.SaveStream(`dir\sub/plain.txt`, strings.NewReader("abc"))
	if err != nil || wn1 != 3 || name1 != "plain.txt" {
		t.Fatalf("SaveStream(backslash) = (%q, %d, %v), want (plain.txt, 3, nil)", name1, wn1, err)
	}
	nameNull, wnNull, err := store.SaveStream("dir/sub/fi\x00le.txt", strings.NewReader("abc"))
	if err != nil || wnNull != 3 || nameNull != "file.txt" {
		t.Fatalf("SaveStream(null byte) = (%q, %d, %v), want (file.txt, 3, nil)", nameNull, wnNull, err)
	}
	nameDup, wnDup, err := store.SaveStream("other/file.txt", strings.NewReader("defg"))
	if err != nil || wnDup != 4 || nameDup != "file (1).txt" {
		t.Fatalf("SaveStream(collision) = (%q, %d, %v), want (file (1).txt, 4, nil)", nameDup, wnDup, err)
	}
}

func TestUploadCleanupOnStreamError(t *testing.T) {
	store, dir := openTestStore(t)
	readErr := errors.New("simulated stream failure")

	// skip removes partial file on error.
	if _, _, _, err := store.SaveStreamRel("skip-fail.txt", "skip", &failingReader{prefix: []byte("part"), err: readErr}); !errors.Is(err, readErr) {
		t.Fatalf("SaveStreamRel(skip fail) err = %v, want %v", err, readErr)
	}
	if store.Exists("skip-fail.txt") {
		t.Errorf("skip-fail.txt should be removed on stream error")
	}

	// auto_suffix removes partial file on error.
	if _, _, _, err := store.SaveStreamRel("auto-fail.txt", "auto_suffix", &failingReader{prefix: []byte("part"), err: readErr}); !errors.Is(err, readErr) {
		t.Fatalf("SaveStreamRel(auto_suffix fail) err = %v, want %v", err, readErr)
	}
	if store.Exists("auto-fail.txt") {
		t.Errorf("auto-fail.txt should be removed on stream error")
	}

	// SaveStream removes partial file on error.
	if _, _, err := store.SaveStream("stream-fail.txt", &failingReader{prefix: []byte("part"), err: readErr}); !errors.Is(err, readErr) {
		t.Fatalf("SaveStream(fail) err = %v, want %v", err, readErr)
	}
	if store.Exists("stream-fail.txt") {
		t.Errorf("stream-fail.txt should be removed on stream error")
	}

	// overwrite does NOT remove the target file on stream error.
	writeVaultFile(t, dir, "keep-target.txt", []byte("original"))
	if _, _, _, err := store.SaveStreamRel("keep-target.txt", "overwrite", &failingReader{prefix: []byte("part"), err: readErr}); !errors.Is(err, readErr) {
		t.Fatalf("SaveStreamRel(overwrite fail) err = %v, want %v", err, readErr)
	}
	if !store.Exists("keep-target.txt") {
		t.Errorf("keep-target.txt should remain present on overwrite stream error")
	}
}

func TestFilenameSanitizationAndTruncation(t *testing.T) {
	// Empty / dot-only fallbacks.
	for _, raw := range []string{"", "   ", ".", "..", "...", "/.."} {
		if got := sanitizeFilename(raw); got != "upload.bin" {
			t.Errorf("sanitizeFilename(%q) = %q, want upload.bin", raw, got)
		}
		if got, err := sanitizeUploadRelPath(raw); err != nil || got != "upload.bin" {
			t.Errorf("sanitizeUploadRelPath(%q) = (%q, %v), want (upload.bin, nil)", raw, got, err)
		}
	}

	// Extension-preserving truncation up to 200 runes (ASCII and multi-byte UTF-8).
	longASCII := strings.Repeat("a", 210) + ".tar.gz"
	gotASCII := sanitizeFilename(longASCII)
	if utf8.RuneCountInString(gotASCII) != 200 || !strings.HasSuffix(gotASCII, ".gz") {
		t.Errorf("sanitizeFilename(longASCII) len=%d suffix=%q", utf8.RuneCountInString(gotASCII), gotASCII[len(gotASCII)-4:])
	}

	longUTF8 := strings.Repeat("फ", 210) + ".txt"
	gotUTF8 := sanitizeFilename(longUTF8)
	if !utf8.ValidString(gotUTF8) || utf8.RuneCountInString(gotUTF8) != 200 || !strings.HasSuffix(gotUTF8, ".txt") {
		t.Errorf("sanitizeFilename(longUTF8) valid=%v runes=%d", utf8.ValidString(gotUTF8), utf8.RuneCountInString(gotUTF8))
	}

	// Extensions longer than 16 runes are not preserved.
	longExt := strings.Repeat("b", 205) + "." + strings.Repeat("x", 20)
	gotLongExt := sanitizeFilename(longExt)
	if utf8.RuneCountInString(gotLongExt) != 200 || strings.HasSuffix(gotLongExt, strings.Repeat("x", 20)) {
		t.Errorf("sanitizeFilename(longExt) runes=%d got=%q", utf8.RuneCountInString(gotLongExt), gotLongExt)
	}

	// Nested upload path truncates directory segments to 200 runes without extension preservation,
	// and leaf segments with extension preservation.
	longDir := strings.Repeat("d", 205) + ".dir"
	longLeaf := strings.Repeat("f", 205) + ".pdf"
	gotRel, err := sanitizeUploadRelPath(`\` + longDir + `\..\` + longLeaf)
	if err != nil {
		t.Fatalf("sanitizeUploadRelPath(long nested): %v", err)
	}
	parts := strings.Split(gotRel, "/")
	if len(parts) != 2 {
		t.Fatalf("expected 2 segments, got %d (%q)", len(parts), gotRel)
	}
	if utf8.RuneCountInString(parts[0]) != 200 || strings.HasSuffix(parts[0], ".dir") {
		t.Errorf("dir segment not truncated without ext preservation: runes=%d", utf8.RuneCountInString(parts[0]))
	}
	if utf8.RuneCountInString(parts[1]) != 200 || !strings.HasSuffix(parts[1], ".pdf") {
		t.Errorf("leaf segment not truncated with ext preservation: runes=%d", utf8.RuneCountInString(parts[1]))
	}
	if gotDot, err := sanitizeUploadRelPath(".hidden/..secret.txt"); err != nil || gotDot != "hidden/secret.txt" {
		t.Errorf("sanitizeUploadRelPath(leading dots) = (%q, %v), want (hidden/secret.txt, nil)", gotDot, err)
	}
}

func TestDirectoryWalkSkipsHiddenAndSymlinks(t *testing.T) {
	store, dir := openTestStore(t)

	writeVaultFile(t, dir, "visible.txt", []byte("12345"))
	writeVaultFile(t, dir, ".hidden-root", []byte("secret"))
	writeVaultFile(t, dir, "album/photo 1.jpg", []byte("abcd"))
	writeVaultFile(t, dir, "album/sub/doc.txt", []byte("ef"))
	writeVaultFile(t, dir, "album/.DS_Store", []byte("ignored"))
	writeVaultFile(t, dir, "album/.git/config", []byte("ignored"))

	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("outside-data"), 0o600); err != nil {
		t.Fatalf("WriteFile outside: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(dir, "root-link.txt")); err != nil {
		t.Fatalf("Symlink root file: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(dir, "album", "link-in-dir.txt")); err != nil {
		t.Fatalf("Symlink nested file: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(dir, "album", "link-subdir")); err != nil {
		t.Fatalf("Symlink nested dir: %v", err)
	}

	entries, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("List returned %d entries, want 2: %+v", len(entries), entries)
	}
	byName := make(map[string]Entry, len(entries))
	for _, e := range entries {
		byName[e.Name] = e
	}
	album, ok := byName["album"]
	if !ok || !album.IsDirectory || album.FileCount != 2 || album.Size != 6 {
		t.Errorf("List album = %+v, want dir FileCount=2 Size=6", album)
	}
	vis, ok := byName["visible.txt"]
	if !ok || vis.IsDirectory || vis.Size != 5 {
		t.Errorf("List visible.txt = %+v, want file Size=5", vis)
	}

	manifest, err := store.FolderManifest("album")
	if err != nil {
		t.Fatalf("FolderManifest(album): %v", err)
	}
	if manifest.FolderName != "album" || manifest.TotalBytes != 6 || len(manifest.Files) != 2 {
		t.Fatalf("FolderManifest(album) = %+v, want 2 files total 6 bytes", manifest)
	}
	if manifest.Files[0].RelativePath != "photo 1.jpg" || manifest.Files[0].URL != "/api/files/album/photo%201.jpg" {
		t.Errorf("manifest.Files[0] = %+v", manifest.Files[0])
	}
	if manifest.Files[1].RelativePath != "sub/doc.txt" || manifest.Files[1].URL != "/api/files/album/sub/doc.txt" {
		t.Errorf("manifest.Files[1] = %+v", manifest.Files[1])
	}

	// ValidateBatchPaths expands directories, deduplicates, and preserves regular files.
	batch, err := store.ValidateBatchPaths([]string{"album", "album/sub/doc.txt", "visible.txt"})
	if err != nil {
		t.Fatalf("ValidateBatchPaths: %v", err)
	}
	wantBatch := []string{"album/photo 1.jpg", "album/sub/doc.txt", "visible.txt"}
	if strings.Join(batch, ",") != strings.Join(wantBatch, ",") {
		t.Fatalf("ValidateBatchPaths = %v, want %v", batch, wantBatch)
	}

	// PlanBatchZip + StreamPlannedZip succeeds and produces readable bytes.
	plan, err := store.PlanBatchZip(batch)
	if err != nil {
		t.Fatalf("PlanBatchZip: %v", err)
	}
	var zipBuf bytes.Buffer
	if err := store.StreamPlannedZip(&zipBuf, plan); err != nil {
		t.Fatalf("StreamPlannedZip: %v", err)
	}
	if zipBuf.Len() == 0 {
		t.Fatalf("StreamPlannedZip wrote 0 bytes")
	}

	// OpenFile reads regular file contents accurately.
	f, info, base, err := store.OpenFile("visible.txt")
	if err != nil {
		t.Fatalf("OpenFile(visible.txt): %v", err)
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil || string(data) != "12345" || info.Size() != 5 || base != "visible.txt" {
		t.Fatalf("OpenFile(visible.txt) got data=%q size=%d base=%q err=%v", data, info.Size(), base, err)
	}
}

package vault

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestListCacheHitAndTTLExpiration(t *testing.T) {
	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "alpha.txt", []byte("alpha"))
	writeVaultFile(t, dir, "docs/one.txt", []byte("111"))

	var mu sync.Mutex
	curTime := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	var scans atomic.Int32

	store.listCache.ttl = 5 * time.Second
	store.listCache.now = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return curTime
	}
	store.listCache.onScan = func() {
		scans.Add(1)
	}

	first, err := store.List()
	if err != nil {
		t.Fatalf("first List: %v", err)
	}
	if len(first) != 2 {
		t.Fatalf("first List len = %d, want 2", len(first))
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("scans after first List = %d, want 1", got)
	}

	// Second call within TTL must hit cache without scanning disk.
	mu.Lock()
	curTime = curTime.Add(4 * time.Second)
	mu.Unlock()

	second, err := store.List()
	if err != nil {
		t.Fatalf("second List: %v", err)
	}
	if len(second) != 2 {
		t.Fatalf("second List len = %d, want 2", len(second))
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("scans after cached List = %d, want 1", got)
	}

	// External file added directly on disk becomes visible once TTL expires.
	writeVaultFile(t, dir, "external.txt", []byte("ext"))
	mu.Lock()
	curTime = curTime.Add(2 * time.Second) // total 6s > 5s TTL
	mu.Unlock()

	third, err := store.List()
	if err != nil {
		t.Fatalf("third List: %v", err)
	}
	if len(third) != 3 {
		t.Fatalf("third List len = %d, want 3", len(third))
	}
	if got := scans.Load(); got != 2 {
		t.Fatalf("scans after TTL expiry = %d, want 2", got)
	}
}

func TestListCacheMutationInvalidation(t *testing.T) {
	store, _ := openTestStore(t)
	var scans atomic.Int32
	store.listCache.onScan = func() {
		scans.Add(1)
	}

	hasEntry := func(entries []Entry, name string) bool {
		for _, e := range entries {
			if e.Name == name {
				return true
			}
		}
		return false
	}

	// Warm empty cache.
	entries, err := store.List()
	if err != nil || len(entries) != 0 {
		t.Fatalf("initial List = %v, %v", entries, err)
	}
	if scans.Load() != 1 {
		t.Fatalf("expected 1 scan, got %d", scans.Load())
	}

	// SaveStreamRel (auto_suffix) invalidates.
	if _, _, _, err := store.SaveStreamRel("one.txt", "auto_suffix", strings.NewReader("1")); err != nil {
		t.Fatalf("SaveStreamRel: %v", err)
	}
	entries, err = store.List()
	if err != nil || !hasEntry(entries, "one.txt") {
		t.Fatalf("List after SaveStreamRel = %+v, %v", entries, err)
	}

	// SaveStreamRel (skip on existing file) should NOT force a rescan.
	scansBeforeSkip := scans.Load()
	if _, _, skipped, err := store.SaveStreamRel("one.txt", "skip", strings.NewReader("ignored")); err != nil || !skipped {
		t.Fatalf("SaveStreamRel(skip) = skipped=%v, err=%v", skipped, err)
	}
	if _, err := store.List(); err != nil {
		t.Fatalf("List after skipped SaveStreamRel: %v", err)
	}
	if scans.Load() != scansBeforeSkip {
		t.Fatalf("expected no rescan on skipped SaveStreamRel, scans went %d -> %d", scansBeforeSkip, scans.Load())
	}

	// SaveStreamRel (overwrite) invalidates.
	if _, _, _, err := store.SaveStreamRel("one.txt", "overwrite", strings.NewReader("123456")); err != nil {
		t.Fatalf("SaveStreamRel(overwrite): %v", err)
	}
	entries, err = store.List()
	if err != nil {
		t.Fatalf("List after overwrite: %v", err)
	}
	for _, e := range entries {
		if e.Name == "one.txt" && e.Size != 6 {
			t.Fatalf("one.txt size after overwrite = %d, want 6", e.Size)
		}
	}

	// EnsureDir invalidates.
	if err := store.EnsureDir("drop-box"); err != nil {
		t.Fatalf("EnsureDir: %v", err)
	}
	entries, err = store.List()
	if err != nil || !hasEntry(entries, "drop-box") {
		t.Fatalf("List after EnsureDir = %+v, %v", entries, err)
	}

	// SaveStreamInSubdir invalidates.
	if _, _, err := store.SaveStreamInSubdir("drop-box", "nested.txt", strings.NewReader("hello")); err != nil {
		t.Fatalf("SaveStreamInSubdir: %v", err)
	}
	entries, err = store.List()
	if err != nil {
		t.Fatalf("List after SaveStreamInSubdir: %v", err)
	}
	for _, e := range entries {
		if e.Name == "drop-box" && (e.FileCount != 1 || e.Size != 5) {
			t.Fatalf("drop-box after SaveStreamInSubdir = %+v, want FileCount=1 Size=5", e)
		}
	}

	// Rename invalidates.
	if _, _, err := store.Rename("one.txt", "renamed.txt"); err != nil {
		t.Fatalf("Rename: %v", err)
	}
	entries, err = store.List()
	if err != nil || hasEntry(entries, "one.txt") || !hasEntry(entries, "renamed.txt") {
		t.Fatalf("List after Rename = %+v, %v", entries, err)
	}

	// Delete invalidates.
	if err := store.Delete("renamed.txt"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	entries, err = store.List()
	if err != nil || hasEntry(entries, "renamed.txt") {
		t.Fatalf("List after Delete = %+v, %v", entries, err)
	}
}

func TestListCacheSingleflightCoalescing(t *testing.T) {
	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "public.txt", []byte("pub"))
	writeVaultFile(t, dir, "secret.txt", []byte("sec"))
	writeVaultFile(t, dir, "folder/a.txt", []byte("aa"))
	writeVaultFile(t, dir, "folder/private.txt", []byte("pppp"))

	scanStarted := make(chan struct{})
	releaseScan := make(chan struct{})
	var scans atomic.Int32

	store.listCache.onScan = func() {
		if scans.Add(1) == 1 {
			close(scanStarted)
			<-releaseScan
		}
	}

	const workers = 16
	var wg sync.WaitGroup
	errs := make(chan error, workers)

	// Start first caller so it enters scanListSnapshot and blocks on releaseScan.
	wg.Add(1)
	go func() {
		defer wg.Done()
		entries, err := store.List()
		if err != nil {
			errs <- err
			return
		}
		if len(entries) != 3 {
			errs <- fmt.Errorf("host entries = %d, want 3", len(entries))
		}
	}()

	<-scanStarted

	// Launch 15 concurrent peers (mix of unfiltered and filtered) while scan 1 is in flight.
	for i := 1; i < workers; i++ {
		wg.Add(1)
		filtered := i%2 == 0
		go func() {
			defer wg.Done()
			var permit func(string) bool
			if filtered {
				permit = func(rel string) bool {
					return rel != "secret.txt" && rel != "folder/private.txt"
				}
			}
			entries, err := store.ListFiltered(permit)
			if err != nil {
				errs <- err
				return
			}
			if filtered {
				if len(entries) != 2 {
					errs <- fmt.Errorf("filtered entries = %d, want 2", len(entries))
					return
				}
				for _, e := range entries {
					if e.Name == "secret.txt" {
						errs <- fmt.Errorf("leaked secret.txt to filtered caller")
						return
					}
					if e.Name == "folder" && (e.FileCount != 1 || e.Size != 2) {
						errs <- fmt.Errorf("filtered folder = %+v, want FileCount=1 Size=2", e)
						return
					}
				}
			} else if len(entries) != 3 {
				errs <- fmt.Errorf("unfiltered entries = %d, want 3", len(entries))
			}
		}()
	}

	// Give waiters a moment to join the in-flight call, then release.
	time.Sleep(20 * time.Millisecond)
	close(releaseScan)
	wg.Wait()
	close(errs)

	for err := range errs {
		t.Fatal(err)
	}
	if got := scans.Load(); got != 1 {
		t.Fatalf("expected 1 coalesced disk scan for %d concurrent callers, got %d", workers, got)
	}
}

func TestListCacheInvalidationDuringInflightScan(t *testing.T) {
	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "before.txt", []byte("b"))

	scan1Started := make(chan struct{})
	releaseScan1 := make(chan struct{})
	var scans atomic.Int32

	store.listCache.onScan = func() {
		if scans.Add(1) == 1 {
			close(scan1Started)
			<-releaseScan1
		}
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if _, err := store.List(); err != nil {
			t.Errorf("in-flight List: %v", err)
		}
	}()

	<-scan1Started

	// Mutate the vault while scan 1 is in flight.
	if _, _, _, err := store.SaveStreamRel("during.txt", "auto_suffix", strings.NewReader("during")); err != nil {
		t.Fatalf("SaveStreamRel during scan: %v", err)
	}
	close(releaseScan1)
	wg.Wait()

	// Next List must NOT serve the stale scan 1 snapshot; it must rescan and see during.txt.
	entries, err := store.List()
	if err != nil {
		t.Fatalf("post-invalidation List: %v", err)
	}
	found := false
	for _, e := range entries {
		if e.Name == "during.txt" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected during.txt in post-invalidation List, got %+v", entries)
	}
	if got := scans.Load(); got < 2 {
		t.Fatalf("expected at least 2 scans after in-flight invalidation, got %d", got)
	}
}

func TestListCachePerCallerFilteringAndSliceIsolation(t *testing.T) {
	store, dir := openTestStore(t)
	writeVaultFile(t, dir, "public.txt", []byte("pub"))
	writeVaultFile(t, dir, "targeted.txt", []byte("secret"))
	writeVaultFile(t, dir, "mixed/open.txt", []byte("123"))
	writeVaultFile(t, dir, "mixed/closed.txt", []byte("45678"))
	writeVaultFile(t, dir, "hidden-only/only-secret.txt", []byte("999"))
	if err := os.MkdirAll(filepath.Join(dir, "empty-dir"), 0o755); err != nil {
		t.Fatalf("MkdirAll empty-dir: %v", err)
	}

	// Host view sees all 5 top-level entries.
	hostEntries, err := store.ListFiltered(nil)
	if err != nil {
		t.Fatalf("host ListFiltered: %v", err)
	}
	if len(hostEntries) != 5 {
		t.Fatalf("host entries = %d, want 5: %+v", len(hostEntries), hostEntries)
	}

	// Mutating the returned slice must not corrupt cached snapshot.
	hostEntries[0].Name = "MUTATED"
	hostAgain, err := store.ListFiltered(nil)
	if err != nil {
		t.Fatalf("host ListFiltered again: %v", err)
	}
	for _, e := range hostAgain {
		if e.Name == "MUTATED" {
			t.Fatal("mutating returned slice corrupted cached list snapshot")
		}
	}

	// Filtered peer omits targeted.txt and hidden-only/, trims mixed/ to 1 file (3 bytes),
	// and preserves empty-dir.
	permit := func(rel string) bool {
		return rel != "targeted.txt" && rel != "mixed/closed.txt" && rel != "hidden-only/only-secret.txt"
	}
	peerEntries, err := store.ListFiltered(permit)
	if err != nil {
		t.Fatalf("peer ListFiltered: %v", err)
	}
	byName := make(map[string]Entry, len(peerEntries))
	for _, e := range peerEntries {
		byName[e.Name] = e
	}
	if _, ok := byName["targeted.txt"]; ok {
		t.Fatal("targeted.txt leaked to filtered peer")
	}
	if _, ok := byName["hidden-only"]; ok {
		t.Fatal("hidden-only directory leaked to filtered peer")
	}
	if _, ok := byName["public.txt"]; !ok {
		t.Fatal("public.txt missing for filtered peer")
	}
	if _, ok := byName["empty-dir"]; !ok {
		t.Fatal("empty-dir missing for filtered peer")
	}
	mixed, ok := byName["mixed"]
	if !ok || mixed.FileCount != 1 || mixed.Size != 3 {
		t.Fatalf("mixed entry = %+v (ok=%v), want FileCount=1 Size=3", mixed, ok)
	}
}

func setupBenchVault4000(b *testing.B) *Store {
	b.Helper()
	dir := b.TempDir()
	payload := []byte("airbridge vault list benchmark payload 0123456789\n")
	for d := 0; d < 40; d++ {
		sub := filepath.Join(dir, fmt.Sprintf("folder_%02d", d))
		if err := os.MkdirAll(sub, 0o755); err != nil {
			b.Fatalf("MkdirAll: %v", err)
		}
		for f := 0; f < 100; f++ {
			p := filepath.Join(sub, fmt.Sprintf("file_%03d.txt", f))
			if err := os.WriteFile(p, payload, 0o644); err != nil {
				b.Fatalf("WriteFile: %v", err)
			}
		}
	}
	store, err := Open(dir)
	if err != nil {
		b.Fatalf("Open: %v", err)
	}
	b.Cleanup(func() { _ = store.Close() })
	return store
}

func BenchmarkList4000Cold(b *testing.B) {
	store := setupBenchVault4000(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		store.InvalidateListCache()
		entries, err := store.List()
		if err != nil {
			b.Fatalf("List: %v", err)
		}
		if len(entries) != 40 {
			b.Fatalf("expected 40 folders, got %d", len(entries))
		}
	}
}

func BenchmarkList4000Cached(b *testing.B) {
	store := setupBenchVault4000(b)
	if _, err := store.List(); err != nil {
		b.Fatalf("warm List: %v", err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		entries, err := store.List()
		if err != nil {
			b.Fatalf("List: %v", err)
		}
		if len(entries) != 40 {
			b.Fatalf("expected 40 folders, got %d", len(entries))
		}
	}
}

func BenchmarkList4000Concurrent10(b *testing.B) {
	store := setupBenchVault4000(b)
	if _, err := store.List(); err != nil {
		b.Fatalf("warm List: %v", err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		var wg sync.WaitGroup
		wg.Add(10)
		for p := 0; p < 10; p++ {
			go func() {
				defer wg.Done()
				entries, err := store.List()
				if err != nil || len(entries) != 40 {
					b.Errorf("concurrent List = %d, %v", len(entries), err)
				}
			}()
		}
		wg.Wait()
	}
}

func BenchmarkList4000TargetedFiltered(b *testing.B) {
	store := setupBenchVault4000(b)
	if _, err := store.List(); err != nil {
		b.Fatalf("warm List: %v", err)
	}
	denied := map[string]struct{}{
		"folder_00/file_000.txt": {},
		"folder_00/file_001.txt": {},
		"folder_15/file_050.txt": {},
	}
	permit := func(rel string) bool {
		_, blocked := denied[rel]
		return !blocked
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		entries, err := store.ListFiltered(permit)
		if err != nil {
			b.Fatalf("ListFiltered: %v", err)
		}
		if len(entries) != 40 {
			b.Fatalf("expected 40 folders, got %d", len(entries))
		}
	}
}

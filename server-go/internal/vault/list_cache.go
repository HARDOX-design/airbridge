package vault

import (
	"cmp"
	"io/fs"
	"os"
	"slices"
	"sync"
	"time"
)

const defaultListCacheTTL = 5 * time.Second

type cachedDirFile struct {
	relPath string
	size    int64
}

type cachedListItem struct {
	entry Entry
	files []cachedDirFile
}

type listSnapshot struct {
	entries   []Entry
	items     []cachedListItem
	scannedAt time.Time
}

type listScanCall struct {
	done chan struct{}
	gen  uint64
	snap *listSnapshot
	err  error
}

type listCache struct {
	mu         sync.Mutex
	generation uint64
	snap       *listSnapshot
	inflight   *listScanCall
	ttl        time.Duration
	now        func() time.Time
	onScan     func() // optional test hook invoked when a disk scan begins
}

func newListCache() listCache {
	return listCache{
		ttl: defaultListCacheTTL,
		now: time.Now,
	}
}

func (c *listCache) currentTime() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *listCache) currentTTL() time.Duration {
	if c.ttl > 0 {
		return c.ttl
	}
	return defaultListCacheTTL
}

// InvalidateListCache clears the cached vault listing snapshot and bumps the
// cache generation so any in-flight scan will not repopulate stale results.
func (s *Store) InvalidateListCache() {
	s.listCache.mu.Lock()
	s.listCache.generation++
	s.listCache.snap = nil
	s.listCache.inflight = nil
	s.listCache.mu.Unlock()
}

func (s *Store) getListSnapshot() (*listSnapshot, error) {
	c := &s.listCache

	c.mu.Lock()
	now := c.currentTime()
	if c.snap != nil && now.Sub(c.snap.scannedAt) < c.currentTTL() {
		snap := c.snap
		c.mu.Unlock()
		return snap, nil
	}
	if c.inflight != nil && c.inflight.gen == c.generation {
		call := c.inflight
		c.mu.Unlock()
		<-call.done
		return call.snap, call.err
	}

	call := &listScanCall{
		done: make(chan struct{}),
		gen:  c.generation,
	}
	c.inflight = call
	onScan := c.onScan
	c.mu.Unlock()

	var (
		snap *listSnapshot
		err  error
	)
	defer func() {
		c.mu.Lock()
		call.snap = snap
		call.err = err
		if err == nil && snap != nil && c.generation == call.gen {
			c.snap = snap
		}
		if c.inflight == call {
			c.inflight = nil
		}
		close(call.done)
		c.mu.Unlock()
	}()

	if onScan != nil {
		onScan()
	}
	snap, err = s.scanListSnapshot()
	return snap, err
}

func (s *Store) scanListSnapshot() (*listSnapshot, error) {
	dirEntries, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}

	items := make([]cachedListItem, 0, len(dirEntries))
	for _, de := range dirEntries {
		name := de.Name()
		if shouldSkipName(name) {
			continue
		}
		info, err := s.root.Lstat(name)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		modMs := info.ModTime().UnixMilli()
		if info.IsDir() {
			var files []cachedDirFile
			var total int64
			_ = s.walkRegularFiles(name, func(p string, fi fs.FileInfo) error {
				sz := fi.Size()
				files = append(files, cachedDirFile{
					relPath: p,
					size:    sz,
				})
				total += sz
				return nil
			})
			items = append(items, cachedListItem{
				entry: Entry{
					Name:        name,
					IsDirectory: true,
					FileCount:   len(files),
					Size:        total,
					ModifiedAt:  modMs,
					Path:        "/api/download-folder/" + encodeVaultSegment(name),
				},
				files: files,
			})
			continue
		}
		if info.Mode().IsRegular() {
			items = append(items, cachedListItem{
				entry: Entry{
					Name:        name,
					IsDirectory: false,
					Size:        info.Size(),
					ModifiedAt:  modMs,
					Path:        "/api/files/" + encodeVaultSegment(name),
				},
			})
		}
	}

	slices.SortFunc(items, func(a, b cachedListItem) int {
		return cmp.Compare(b.entry.ModifiedAt, a.entry.ModifiedAt)
	})

	entries := make([]Entry, len(items))
	for i := range items {
		entries[i] = items[i].entry
	}

	return &listSnapshot{
		entries:   entries,
		items:     items,
		scannedAt: s.listCache.currentTime(),
	}, nil
}

func filterListSnapshot(snap *listSnapshot, permit func(relPath string) bool) []Entry {
	if snap == nil || len(snap.items) == 0 {
		return []Entry{}
	}
	if permit == nil {
		return slices.Clone(snap.entries)
	}

	out := make([]Entry, 0, len(snap.items))
	for i := range snap.items {
		item := &snap.items[i]
		if !item.entry.IsDirectory {
			if permit(item.entry.Name) {
				out = append(out, item.entry)
			}
			continue
		}

		var count int
		var total int64
		var excluded int
		for _, f := range item.files {
			if !permit(f.relPath) {
				excluded++
				continue
			}
			count++
			total += f.size
		}
		if excluded > 0 && count == 0 {
			continue
		}
		if excluded == 0 {
			out = append(out, item.entry)
			continue
		}
		filtered := item.entry
		filtered.FileCount = count
		filtered.Size = total
		out = append(out, filtered)
	}
	return out
}

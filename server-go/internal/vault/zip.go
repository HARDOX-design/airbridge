package vault

import (
	"archive/zip"
	"bufio"
	"cmp"
	"io"
	"io/fs"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const streamBufSize = 1 << 20 // 1 MiB pooled buffer for high-throughput LAN & TLS streaming

var (
	copyBufPool = sync.Pool{
		New: func() any {
			b := make([]byte, streamBufSize)
			return &b
		},
	}
	zipWriterBufPool = sync.Pool{
		New: func() any {
			return bufio.NewWriterSize(io.Discard, streamBufSize)
		},
	}
)

func copyWithPool(dst io.Writer, src io.Reader) (int64, error) {
	bufPtr := copyBufPool.Get().(*[]byte)
	n, err := io.CopyBuffer(dst, src, *bufPtr)
	copyBufPool.Put(bufPtr)
	return n, err
}

// StoreZipEntry describes one file included in a deterministic store-only ZIP plan.
type StoreZipEntry struct {
	VaultRel    string
	ArchiveName string
	Size        int64
	Mode        fs.FileMode
	ModTime     time.Time
}

// StoreZipPlan holds pre-computed entries and exact archive byte length for Content-Length.
type StoreZipPlan struct {
	Entries   []StoreZipEntry
	TotalSize int64
}

// PlanFolderZip enumerates relDir (or vault root if empty) and computes the exact ZIP size
// matching Go's archive/zip writer for zip.Store without reading file contents.
func (s *Store) PlanFolderZip(relDir string) (StoreZipPlan, error) {
	return s.PlanFolderZipFiltered(relDir, nil)
}

// PlanFolderZipFiltered enumerates permitted files under relDir (or vault root
// if empty) and computes the exact store-only ZIP size in a single walk.
func (s *Store) PlanFolderZipFiltered(relDir string, permit func(relPath string) bool) (StoreZipPlan, error) {
	walkRoot := "."
	prefixStrip := ""

	if strings.TrimSpace(relDir) != "" {
		clean, info, err := s.resolveSafeEntry(relDir)
		if err != nil {
			return StoreZipPlan{}, err
		}
		if !info.IsDir() {
			return StoreZipPlan{}, ErrForbidden
		}
		walkRoot = filepath.ToSlash(clean)
		prefixStrip = walkRoot + "/"
	}

	entries := make([]StoreZipEntry, 0)
	_ = s.walkRegularFiles(walkRoot, func(p string, info fs.FileInfo) error {
		if permit != nil && !permit(p) {
			return nil
		}
		archiveName := strings.TrimPrefix(strings.TrimPrefix(p, prefixStrip), "/")
		entries = append(entries, StoreZipEntry{
			VaultRel:    p,
			ArchiveName: archiveName,
			Size:        info.Size(),
			Mode:        info.Mode(),
			ModTime:     info.ModTime().UTC(),
		})
		return nil
	})
	slices.SortFunc(entries, func(a, b StoreZipEntry) int {
		return cmp.Compare(a.ArchiveName, b.ArchiveName)
	})
	return StoreZipPlan{
		Entries:   entries,
		TotalSize: calcStoreZipSize(entries),
	}, nil
}

// PlanBatchPaths validates rawPaths, expands directories, deduplicates entries,
// and computes the exact store-only ZIP plan in a single pass.
func (s *Store) PlanBatchPaths(rawPaths []string) (StoreZipPlan, error) {
	return s.PlanBatchPathsFiltered(rawPaths, nil)
}

// PlanBatchPathsFiltered validates rawPaths, expands directories filtering
// descendants through permit when non-nil, deduplicates entries, and computes
// the exact store-only ZIP plan in a single pass.
func (s *Store) PlanBatchPathsFiltered(rawPaths []string, permit func(relPath string) bool) (StoreZipPlan, error) {
	entries := make([]StoreZipEntry, 0, len(rawPaths))
	seen := make(map[string]struct{}, len(rawPaths))
	for _, raw := range rawPaths {
		clean, info, err := s.resolveSafeEntry(strings.TrimSpace(raw))
		if err != nil {
			return StoreZipPlan{}, err
		}
		slash := filepath.ToSlash(clean)
		if info.IsDir() {
			var dirEntries []StoreZipEntry
			_ = s.walkRegularFiles(slash, func(p string, fi fs.FileInfo) error {
				if permit != nil && !permit(p) {
					return nil
				}
				if _, dup := seen[p]; dup {
					return nil
				}
				seen[p] = struct{}{}
				dirEntries = append(dirEntries, StoreZipEntry{
					VaultRel:    p,
					ArchiveName: strings.TrimPrefix(p, "/"),
					Size:        fi.Size(),
					Mode:        fi.Mode(),
					ModTime:     fi.ModTime().UTC(),
				})
				return nil
			})
			slices.SortFunc(dirEntries, func(a, b StoreZipEntry) int {
				return cmp.Compare(a.ArchiveName, b.ArchiveName)
			})
			entries = append(entries, dirEntries...)
			continue
		}
		if !info.Mode().IsRegular() {
			return StoreZipPlan{}, ErrForbidden
		}
		if permit != nil && !permit(slash) {
			continue
		}
		if _, dup := seen[slash]; dup {
			continue
		}
		seen[slash] = struct{}{}
		entries = append(entries, StoreZipEntry{
			VaultRel:    slash,
			ArchiveName: strings.TrimPrefix(slash, "/"),
			Size:        info.Size(),
			Mode:        info.Mode(),
			ModTime:     info.ModTime().UTC(),
		})
	}
	return StoreZipPlan{
		Entries:   entries,
		TotalSize: calcStoreZipSize(entries),
	}, nil
}

// PlanBatchZip computes the exact store-only ZIP byte size for already-validated vault paths.
func (s *Store) PlanBatchZip(validated []string) (StoreZipPlan, error) {
	entries := make([]StoreZipEntry, 0, len(validated))
	for _, rel := range validated {
		_, info, err := s.resolveSafeEntry(rel)
		if err != nil {
			return StoreZipPlan{}, err
		}
		if !info.Mode().IsRegular() {
			return StoreZipPlan{}, ErrForbidden
		}
		entries = append(entries, StoreZipEntry{
			VaultRel:    rel,
			ArchiveName: strings.TrimPrefix(rel, "/"),
			Size:        info.Size(),
			Mode:        info.Mode(),
			ModTime:     info.ModTime().UTC(),
		})
	}
	return StoreZipPlan{
		Entries:   entries,
		TotalSize: calcStoreZipSize(entries),
	}, nil
}

// StreamPlannedZip writes a deterministic store-only ZIP matching plan.TotalSize byte-for-byte.
func (s *Store) StreamPlannedZip(w io.Writer, plan StoreZipPlan) error {
	bw := zipWriterBufPool.Get().(*bufio.Writer)
	bw.Reset(w)
	zw := zip.NewWriter(bw)
	for _, e := range plan.Entries {
		if err := s.writePlannedZipEntry(zw, e); err != nil {
			_ = zw.Close()
			bw.Reset(io.Discard)
			zipWriterBufPool.Put(bw)
			return err
		}
	}
	zErr := zw.Close()
	fErr := bw.Flush()
	bw.Reset(io.Discard)
	zipWriterBufPool.Put(bw)
	if zErr != nil {
		return zErr
	}
	return fErr
}

// calcStoreZipSize mirrors archive/zip/writer.go framing for non-raw zip.Store entries.
func calcStoreZipSize(entries []StoreZipEntry) int64 {
	const (
		fileHeaderLen      = 30
		dataDescriptorLen  = 16
		dataDescriptor64   = 24
		directoryHeaderLen = 46
		directoryEndLen    = 22
		directory64EndLen  = 56
		directory64LocLen  = 20
		extTimeExtraLen    = 9
		uint32Max          = uint64(0xFFFFFFFF)
		uint16Max          = uint64(0xFFFF)
	)
	var offset uint64
	var cdSize uint64
	usedZip64 := false
	for _, e := range entries {
		nameLen := uint64(len(e.ArchiveName))
		extLen := uint64(0)
		if !e.ModTime.IsZero() {
			extLen = extTimeExtraLen
		}
		sz := uint64(0)
		if e.Size > 0 {
			sz = uint64(e.Size)
		}
		entryOffset := offset
		ddLen := uint64(dataDescriptorLen)
		if sz > uint32Max {
			ddLen = dataDescriptor64
		}
		offset += fileHeaderLen + nameLen + extLen + sz + ddLen

		cdExtraLen := extLen
		if sz >= uint32Max || entryOffset >= uint32Max {
			usedZip64 = true
			z64Fields := uint64(0)
			if sz >= uint32Max {
				z64Fields += 16 // uncompressed + compressed size (both equal for zip.Store)
			}
			if entryOffset >= uint32Max {
				z64Fields += 8
			}
			cdExtraLen += 4 + z64Fields
		}
		cdSize += directoryHeaderLen + nameLen + cdExtraLen
	}
	records := uint64(len(entries))
	total := offset + cdSize
	if usedZip64 || records >= uint16Max || cdSize >= uint32Max || offset >= uint32Max {
		total += directory64EndLen + directory64LocLen
	}
	total += directoryEndLen
	return int64(total)
}

// StreamFolderZip writes a store-only ZIP of relDir (or vault root if empty) directly to w.
func (s *Store) StreamFolderZip(w io.Writer, relDir string) error {
	plan, err := s.PlanFolderZip(relDir)
	if err != nil {
		return err
	}
	return s.StreamPlannedZip(w, plan)
}

// ValidateBatchPaths validates a list of vault relative paths and returns normalized paths.
func (s *Store) ValidateBatchPaths(rawPaths []string) ([]string, error) {
	return s.ValidateBatchPathsFiltered(rawPaths, nil)
}

// ValidateBatchPathsFiltered validates a list of vault relative paths, filtering
// expanded directory contents through permit when non-nil.
func (s *Store) ValidateBatchPathsFiltered(rawPaths []string, permit func(relPath string) bool) ([]string, error) {
	out := make([]string, 0, len(rawPaths))
	seen := make(map[string]struct{}, len(rawPaths))
	for _, raw := range rawPaths {
		clean, info, err := s.resolveSafeEntry(strings.TrimSpace(raw))
		if err != nil {
			return nil, err
		}
		slash := filepath.ToSlash(clean)
		if info.IsDir() {
			m, err := s.FolderManifestFiltered(slash, permit)
			if err != nil {
				return nil, err
			}
			for _, f := range m.Files {
				entry := slash + "/" + f.RelativePath
				if _, dup := seen[entry]; !dup {
					seen[entry] = struct{}{}
					out = append(out, entry)
				}
			}
			continue
		}
		if !info.Mode().IsRegular() {
			return nil, ErrForbidden
		}
		if _, dup := seen[slash]; !dup {
			seen[slash] = struct{}{}
			out = append(out, slash)
		}
	}
	return out, nil
}

func (s *Store) writePlannedZipEntry(zw *zip.Writer, entry StoreZipEntry) error {
	f, err := s.openPlannedFile(entry.VaultRel)
	if err != nil {
		return err
	}
	defer f.Close()

	hdr := &zip.FileHeader{
		Name:     entry.ArchiveName,
		Method:   zip.Store,
		Modified: entry.ModTime,
	}
	hdr.SetMode(entry.Mode)
	ew, err := zw.CreateHeader(hdr)
	if err != nil {
		return err
	}
	_, err = copyWithPool(ew, io.LimitReader(f, entry.Size))
	return err
}

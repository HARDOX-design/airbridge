package vault

import (
	"archive/zip"
	"bufio"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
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

var (
	ErrConflict    = errors.New("destination already exists")
	ErrInvalidName = errors.New("invalid filename")
)

type StatResult struct {
	Path        string `json:"path"`
	Exists      bool   `json:"exists"`
	IsDirectory bool   `json:"isDirectory"`
	Size        int64  `json:"size"`
	FileCount   int    `json:"fileCount,omitempty"`
	ModifiedAt  int64  `json:"modifiedAt,omitempty"`
}

type ManifestFile struct {
	RelativePath string `json:"relativePath"`
	Size         int64  `json:"size"`
	URL          string `json:"url"`
}

type Manifest struct {
	FolderName string         `json:"folderName"`
	TotalBytes int64          `json:"totalBytes"`
	Files      []ManifestFile `json:"files"`
}

// StatEntry inspects a relative vault path strictly inside os.Root.
func (s *Store) StatEntry(rawRel string) (StatResult, error) {
	return s.StatEntryFiltered(rawRel, nil)
}

// StatEntryFiltered inspects a relative vault path strictly inside os.Root,
// filtering directory size calculations with permit when non-nil.
func (s *Store) StatEntryFiltered(rawRel string, permit func(relPath string) bool) (StatResult, error) {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return StatResult{}, err
	}
	info, err := s.root.Lstat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return StatResult{Path: rawRel, Exists: false}, nil
		}
		return StatResult{}, ErrForbidden
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return StatResult{}, ErrForbidden
	}
	size := info.Size()
	fileCount := 0
	if info.IsDir() {
		count, total, excluded := s.dirStatsFiltered(filepath.ToSlash(clean), permit)
		if excluded > 0 && count == 0 {
			return StatResult{}, ErrForbidden
		}
		fileCount = count
		size = total
	}
	return StatResult{
		Path:        filepath.ToSlash(clean),
		Exists:      true,
		IsDirectory: info.IsDir(),
		Size:        size,
		FileCount:   fileCount,
		ModifiedAt:  info.ModTime().UnixMilli(),
	}, nil
}

// Rename renames a vault entry within its parent directory without escaping os.Root.
func (s *Store) Rename(rawOldRel, rawNewLeaf string) (string, bool, error) {
	oldClean, err := normalizeRelPath(rawOldRel)
	if err != nil {
		return "", false, err
	}
	newLeaf := strings.TrimSpace(rawNewLeaf)
	if newLeaf == "" || newLeaf == "." || newLeaf == ".." ||
		strings.ContainsRune(newLeaf, '\x00') ||
		strings.ContainsAny(newLeaf, `/\`) ||
		strings.HasPrefix(newLeaf, ".") ||
		len(newLeaf) > 255 {
		return "", false, ErrInvalidName
	}

	info, err := s.root.Lstat(oldClean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, ErrNotFound
		}
		return "", false, ErrForbidden
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", false, ErrForbidden
	}

	parent := filepath.Dir(oldClean)
	newClean := newLeaf
	if parent != "." {
		newClean = filepath.Join(parent, newLeaf)
	}
	if newClean == oldClean {
		return filepath.ToSlash(newClean), info.IsDir(), nil
	}
	if newInfo, err := s.root.Lstat(newClean); err == nil {
		if !os.SameFile(info, newInfo) {
			return "", false, ErrConflict
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", false, ErrForbidden
	}

	if err := s.root.Rename(oldClean, newClean); err != nil {
		return "", false, err
	}
	return filepath.ToSlash(newClean), info.IsDir(), nil
}

// FolderManifest enumerates all non-hidden regular files under relDir (or vault root if empty).
func (s *Store) FolderManifest(relDir string) (Manifest, error) {
	return s.FolderManifestFiltered(relDir, nil)
}

// FolderManifestFiltered enumerates non-hidden regular files under relDir (or
// vault root if empty) for which permit(vaultRel) returns true.
func (s *Store) FolderManifestFiltered(relDir string, permit func(relPath string) bool) (Manifest, error) {
	walkRoot := "."
	folderName := "AirBridge_Files"
	prefixStrip := ""

	if strings.TrimSpace(relDir) != "" {
		clean, err := normalizeRelPath(relDir)
		if err != nil {
			return Manifest{}, err
		}
		info, err := s.root.Lstat(clean)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return Manifest{}, ErrNotFound
			}
			return Manifest{}, ErrForbidden
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return Manifest{}, ErrForbidden
		}
		if !info.IsDir() {
			return Manifest{}, ErrForbidden
		}
		walkRoot = filepath.ToSlash(clean)
		folderName = path.Base(walkRoot)
		prefixStrip = walkRoot + "/"
	}

	files := make([]ManifestFile, 0)
	var totalBytes int64
	_ = fs.WalkDir(s.root.FS(), walkRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p != walkRoot && shouldSkipName(d.Name()) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		if permit != nil && !permit(p) {
			return nil
		}
		rel := strings.TrimPrefix(p, prefixStrip)
		segs := strings.Split(p, "/")
		for i, seg := range segs {
			segs[i] = encodeVaultSegment(seg)
		}
		files = append(files, ManifestFile{
			RelativePath: rel,
			Size:         info.Size(),
			URL:          "/api/files/" + strings.Join(segs, "/"),
		})
		totalBytes += info.Size()
		return nil
	})
	sort.Slice(files, func(i, j int) bool {
		return files[i].RelativePath < files[j].RelativePath
	})
	return Manifest{
		FolderName: folderName,
		TotalBytes: totalBytes,
		Files:      files,
	}, nil
}

// StoreZipEntry describes one file included in a deterministic store-only ZIP plan.
type StoreZipEntry struct {
	VaultRel    string
	ArchiveName string
	Size        int64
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
// if empty) and computes the exact store-only ZIP size.
func (s *Store) PlanFolderZipFiltered(relDir string, permit func(relPath string) bool) (StoreZipPlan, error) {
	manifest, err := s.FolderManifestFiltered(relDir, permit)
	if err != nil {
		return StoreZipPlan{}, err
	}
	basePrefix := ""
	if strings.TrimSpace(relDir) != "" {
		clean, err := normalizeRelPath(relDir)
		if err != nil {
			return StoreZipPlan{}, err
		}
		basePrefix = filepath.ToSlash(clean) + "/"
	}
	entries := make([]StoreZipEntry, 0, len(manifest.Files))
	for _, mf := range manifest.Files {
		vaultRel := basePrefix + mf.RelativePath
		clean, err := normalizeRelPath(vaultRel)
		if err != nil {
			continue
		}
		info, err := s.root.Lstat(clean)
		if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		entries = append(entries, StoreZipEntry{
			VaultRel:    vaultRel,
			ArchiveName: strings.TrimPrefix(mf.RelativePath, "/"),
			Size:        info.Size(),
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
		clean, err := normalizeRelPath(rel)
		if err != nil {
			return StoreZipPlan{}, ErrForbidden
		}
		info, err := s.root.Lstat(clean)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return StoreZipPlan{}, ErrNotFound
			}
			return StoreZipPlan{}, ErrForbidden
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return StoreZipPlan{}, ErrForbidden
		}
		entries = append(entries, StoreZipEntry{
			VaultRel:    rel,
			ArchiveName: strings.TrimPrefix(rel, "/"),
			Size:        info.Size(),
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
		clean, err := normalizeRelPath(strings.TrimSpace(raw))
		if err != nil {
			return nil, ErrForbidden
		}
		info, err := s.root.Lstat(clean)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, ErrNotFound
			}
			return nil, ErrForbidden
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, ErrForbidden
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

// StreamBatchZip writes a store-only ZIP for already-validated vault relative paths.
func (s *Store) StreamBatchZip(w io.Writer, validated []string) error {
	plan, err := s.PlanBatchZip(validated)
	if err != nil {
		return err
	}
	return s.StreamPlannedZip(w, plan)
}

func (s *Store) writePlannedZipEntry(zw *zip.Writer, entry StoreZipEntry) error {
	f, info, _, err := s.OpenFile(entry.VaultRel)
	if err != nil {
		return err
	}
	defer f.Close()

	hdr, err := zip.FileInfoHeader(info)
	if err != nil {
		return err
	}
	hdr.Name = entry.ArchiveName
	hdr.Method = zip.Store
	hdr.Modified = entry.ModTime
	ew, err := zw.CreateHeader(hdr)
	if err != nil {
		return err
	}
	bufPtr := copyBufPool.Get().(*[]byte)
	_, err = io.CopyBuffer(ew, io.LimitReader(f, entry.Size), *bufPtr)
	copyBufPool.Put(bufPtr)
	return err
}

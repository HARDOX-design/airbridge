package vault

import (
	"cmp"
	"io/fs"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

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

// DirChildEntry represents an immediate child inside a shared folder listing.
type DirChildEntry struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	IsDirectory bool   `json:"isDirectory"`
	Size        int64  `json:"size"`
	FileCount   *int   `json:"fileCount"`
}

// ListShareDirFiltered returns immediate non-hidden, non-symlink children inside
// rootRel (or rootRel/subPath when subPath is non-empty), excluding files
// rejected by permit and directories that contain only unpermitted files.
func (s *Store) ListShareDirFiltered(rootRel, subPath string, permit func(vaultRel string) bool) ([]DirChildEntry, error) {
	targetRel := rootRel
	if subPath != "" {
		targetRel = rootRel + "/" + subPath
	}
	clean, info, err := s.resolveSafeEntry(targetRel)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, ErrForbidden
	}
	f, err := s.root.Open(clean)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	dirEntries, err := f.ReadDir(-1)
	if err != nil {
		return nil, err
	}

	cleanSlash := filepath.ToSlash(clean)
	entries := make([]DirChildEntry, 0, len(dirEntries))
	for _, d := range dirEntries {
		name := d.Name()
		if shouldSkipName(name) || d.Type()&fs.ModeSymlink != 0 {
			continue
		}
		childVaultRel := cleanSlash + "/" + name
		childInfo, statErr := s.lstatSafe(filepath.FromSlash(childVaultRel))
		if statErr != nil {
			continue
		}
		childSubPath := name
		if subPath != "" {
			childSubPath = subPath + "/" + name
		}
		if childInfo.IsDir() {
			count, total, excluded := s.dirStatsFiltered(childVaultRel, permit)
			if excluded > 0 && count == 0 {
				continue
			}
			fc := count
			entries = append(entries, DirChildEntry{
				Name:        name,
				Path:        childSubPath,
				IsDirectory: true,
				Size:        total,
				FileCount:   &fc,
			})
		} else if childInfo.Mode().IsRegular() {
			if permit != nil && !permit(childVaultRel) {
				continue
			}
			entries = append(entries, DirChildEntry{
				Name:        name,
				Path:        childSubPath,
				IsDirectory: false,
				Size:        childInfo.Size(),
				FileCount:   nil,
			})
		}
	}

	slices.SortFunc(entries, func(a, b DirChildEntry) int {
		if a.IsDirectory != b.IsDirectory {
			if a.IsDirectory {
				return -1
			}
			return 1
		}
		if c := cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return cmp.Compare(a.Name, b.Name)
	})
	return entries, nil
}

// List returns non-hidden files and directories sorted newest-first.
func (s *Store) List() ([]Entry, error) {
	return s.ListFiltered(nil)
}

// ListFiltered returns non-hidden files and directories sorted newest-first,
// omitting files for which permit(relPath) returns false and directories that
// contain only unpermitted files.
func (s *Store) ListFiltered(permit func(relPath string) bool) ([]Entry, error) {
	snap, err := s.getListSnapshot()
	if err != nil {
		return nil, err
	}
	return filterListSnapshot(snap, permit), nil
}

func encodeVaultRelPath(rel string) string {
	segs := strings.Split(rel, "/")
	out := make([]string, 0, len(segs))
	for _, seg := range segs {
		if seg == "" {
			continue
		}
		out = append(out, encodeVaultSegment(seg))
	}
	return strings.Join(out, "/")
}

// ListDirFiltered returns direct non-hidden child files and subdirectories
// (including empty folders) inside rawDir, sorted newest-first. Returns
// ErrForbidden if the peer has no access to any file in a targeted directory.
func (s *Store) ListDirFiltered(rawDir string, permit func(relPath string) bool) (string, []Entry, error) {
	clean, info, err := s.resolveSafeEntry(strings.TrimSpace(rawDir))
	if err != nil {
		return "", nil, err
	}
	if !info.IsDir() {
		return "", nil, ErrNotDir
	}
	dirSlash := filepath.ToSlash(clean)

	dirEntries, err := fs.ReadDir(s.root.FS(), dirSlash)
	if err != nil {
		return "", nil, err
	}

	entries := make([]Entry, 0, len(dirEntries))
	excludedAny := 0
	permittedAny := 0

	for _, de := range dirEntries {
		name := de.Name()
		if shouldSkipName(name) {
			continue
		}
		childClean := filepath.Join(clean, name)
		childInfo, err := s.lstatSafe(childClean)
		if err != nil {
			continue
		}
		childSlash := dirSlash + "/" + name
		encodedChild := encodeVaultRelPath(childSlash)
		modMs := childInfo.ModTime().UnixMilli()

		if childInfo.IsDir() {
			count, total, excluded := s.dirStatsFiltered(childSlash, permit)
			if permit != nil && excluded > 0 && count == 0 {
				excludedAny++
				continue
			}
			permittedAny++
			entries = append(entries, Entry{
				Name:        name,
				RelPath:     childSlash,
				IsDirectory: true,
				FileCount:   count,
				Size:        total,
				ModifiedAt:  modMs,
				Path:        "/api/download-folder/" + encodedChild,
			})
			continue
		}

		if childInfo.Mode().IsRegular() {
			if permit != nil && !permit(childSlash) {
				excludedAny++
				continue
			}
			permittedAny++
			entries = append(entries, Entry{
				Name:        name,
				RelPath:     childSlash,
				IsDirectory: false,
				Size:        childInfo.Size(),
				ModifiedAt:  modMs,
				Path:        "/api/files/" + encodedChild,
			})
		}
	}

	if permit != nil && excludedAny > 0 && permittedAny == 0 {
		return "", nil, ErrForbidden
	}

	slices.SortFunc(entries, func(a, b Entry) int {
		return cmp.Compare(b.ModifiedAt, a.ModifiedAt)
	})
	return dirSlash, entries, nil
}

func (s *Store) dirStatsFiltered(dirName string, permit func(relPath string) bool) (int, int64, int) {
	var count int
	var total int64
	var excluded int
	_ = s.walkRegularFiles(dirName, func(p string, info fs.FileInfo) error {
		if permit != nil && !permit(p) {
			excluded++
			return nil
		}
		count++
		total += info.Size()
		return nil
	})
	return count, total, excluded
}

// FolderManifestFiltered enumerates non-hidden regular files under relDir (or
// vault root if empty) for which permit(vaultRel) returns true.
func (s *Store) FolderManifestFiltered(relDir string, permit func(relPath string) bool) (Manifest, error) {
	walkRoot := "."
	folderName := "AirBridge_Files"
	prefixStrip := ""

	if strings.TrimSpace(relDir) != "" {
		clean, info, err := s.resolveSafeEntry(relDir)
		if err != nil {
			return Manifest{}, err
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
	_ = s.walkRegularFiles(walkRoot, func(p string, info fs.FileInfo) error {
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
	slices.SortFunc(files, func(a, b ManifestFile) int {
		return cmp.Compare(a.RelativePath, b.RelativePath)
	})
	return Manifest{
		FolderName: folderName,
		TotalBytes: totalBytes,
		Files:      files,
	}, nil
}

func (s *Store) walkRegularFiles(walkRoot string, visit func(p string, info fs.FileInfo) error) error {
	return fs.WalkDir(s.root.FS(), walkRoot, func(p string, d fs.DirEntry, err error) error {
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
		return visit(p, info)
	})
}

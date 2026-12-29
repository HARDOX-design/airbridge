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

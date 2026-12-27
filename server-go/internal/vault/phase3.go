package vault

import (
	"archive/zip"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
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
	if info.IsDir() {
		_, size = s.dirStats(filepath.ToSlash(clean))
	}
	return StatResult{
		Path:        rawRel,
		Exists:      true,
		IsDirectory: info.IsDir(),
		Size:        size,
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

// StreamFolderZip writes a store-only ZIP of relDir (or vault root if empty) directly to w.
func (s *Store) StreamFolderZip(w io.Writer, relDir string) error {
	manifest, err := s.FolderManifest(relDir)
	if err != nil {
		return err
	}
	basePrefix := ""
	if strings.TrimSpace(relDir) != "" {
		clean, err := normalizeRelPath(relDir)
		if err != nil {
			return err
		}
		basePrefix = filepath.ToSlash(clean) + "/"
	}
	zw := zip.NewWriter(w)
	for _, mf := range manifest.Files {
		vaultRel := basePrefix + mf.RelativePath
		if err := s.writeZipEntry(zw, vaultRel, mf.RelativePath); err != nil {
			_ = zw.Close()
			return err
		}
	}
	return zw.Close()
}

// ValidateBatchPaths validates a list of vault relative paths and returns normalized paths.
func (s *Store) ValidateBatchPaths(rawPaths []string) ([]string, error) {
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
			m, err := s.FolderManifest(slash)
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
	zw := zip.NewWriter(w)
	for _, rel := range validated {
		if err := s.writeZipEntry(zw, rel, rel); err != nil {
			_ = zw.Close()
			return err
		}
	}
	return zw.Close()
}

func (s *Store) writeZipEntry(zw *zip.Writer, vaultRel, archiveName string) error {
	f, info, _, err := s.OpenFile(vaultRel)
	if err != nil {
		return err
	}
	defer f.Close()

	hdr, err := zip.FileInfoHeader(info)
	if err != nil {
		return err
	}
	hdr.Name = strings.TrimPrefix(archiveName, "/")
	hdr.Method = zip.Store
	ew, err := zw.CreateHeader(hdr)
	if err != nil {
		return err
	}
	_, err = io.Copy(ew, f)
	return err
}

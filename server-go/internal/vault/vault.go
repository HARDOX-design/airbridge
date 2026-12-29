package vault

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

var (
	ErrForbidden   = errors.New("forbidden vault path")
	ErrNotFound    = errors.New("vault item not found")
	ErrIsDir       = errors.New("vault path is a directory")
	ErrConflict    = errors.New("destination already exists")
	ErrInvalidName = errors.New("invalid filename")
)

// Entry mirrors the JSON schema emitted by Node's GET /api/files endpoint.
type Entry struct {
	Name        string `json:"name"`
	IsDirectory bool   `json:"isDirectory"`
	FileCount   int    `json:"fileCount,omitempty"`
	Size        int64  `json:"size"`
	ModifiedAt  int64  `json:"modifiedAt"`
	Path        string `json:"path"`
}

type StatResult struct {
	Path        string `json:"path"`
	Exists      bool   `json:"exists"`
	IsDirectory bool   `json:"isDirectory"`
	Size        int64  `json:"size"`
	FileCount   int    `json:"fileCount,omitempty"`
	ModifiedAt  int64  `json:"modifiedAt,omitempty"`
}

// Store confines all vault operations inside an os.Root so symlinks and ".."
// segments cannot escape the configured uploads directory.
type Store struct {
	dir  string
	root *os.Root
	plannedOpener
	listCache listCache
}

func Open(dir string) (*Store, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(abs)
	if err != nil {
		return nil, err
	}
	opener, err := initPlannedOpener(abs)
	if err != nil {
		_ = root.Close()
		return nil, err
	}
	return &Store{dir: abs, root: root, plannedOpener: opener, listCache: newListCache()}, nil
}

func (s *Store) Dir() string {
	return s.dir
}

func (s *Store) Close() error {
	s.InvalidateListCache()
	var firstErr error
	if s.root != nil {
		firstErr = s.root.Close()
		s.root = nil
	}
	if err := s.closePlannedOpener(); err != nil && firstErr == nil {
		firstErr = err
	}
	return firstErr
}

// OpenFile returns a regular file strictly inside the vault root.
func (s *Store) OpenFile(rawRel string) (*os.File, os.FileInfo, string, error) {
	clean, info, err := s.resolveSafeEntry(rawRel)
	if err != nil {
		return nil, nil, "", err
	}
	if info.IsDir() {
		return nil, nil, "", ErrIsDir
	}
	if !info.Mode().IsRegular() {
		return nil, nil, "", ErrForbidden
	}
	f, err := s.root.Open(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, "", ErrNotFound
		}
		return nil, nil, "", ErrForbidden
	}
	return f, info, filepath.Base(clean), nil
}

// Delete removes a non-symlink file or directory inside the vault root.
func (s *Store) Delete(rawRel string) error {
	clean, info, err := s.resolveSafeEntry(rawRel)
	if err != nil {
		return err
	}
	if info.IsDir() {
		err = s.root.RemoveAll(clean)
	} else {
		err = s.root.Remove(clean)
	}
	if err == nil {
		s.InvalidateListCache()
	}
	return err
}

// Exists reports whether a safe relative path already exists in the vault.
func (s *Store) Exists(rawRel string) bool {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return false
	}
	_, err = s.root.Lstat(clean)
	return err == nil
}

// StatEntry inspects a relative vault path strictly inside os.Root.
func (s *Store) StatEntry(rawRel string) (StatResult, error) {
	return s.StatEntryFiltered(rawRel, nil)
}

// StatEntryFiltered inspects a relative vault path strictly inside os.Root,
// filtering directory size calculations with permit when non-nil.
func (s *Store) StatEntryFiltered(rawRel string, permit func(relPath string) bool) (StatResult, error) {
	clean, info, err := s.resolveSafeEntry(rawRel)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return StatResult{Path: rawRel, Exists: false}, nil
		}
		return StatResult{}, err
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

	info, err := s.lstatSafe(oldClean)
	if err != nil {
		return "", false, err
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
	s.InvalidateListCache()
	return filepath.ToSlash(newClean), info.IsDir(), nil
}

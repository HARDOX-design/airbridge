package vault

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

var (
	ErrForbidden = errors.New("forbidden vault path")
	ErrNotFound  = errors.New("vault item not found")
	ErrIsDir     = errors.New("vault path is a directory")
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

// Store confines all vault operations inside an os.Root so symlinks and ".."
// segments cannot escape the configured uploads directory.
type Store struct {
	dir  string
	root *os.Root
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
	return &Store{dir: abs, root: root}, nil
}

func (s *Store) Dir() string {
	return s.dir
}

func (s *Store) Close() error {
	if s.root == nil {
		return nil
	}
	return s.root.Close()
}

// List returns non-hidden files and directories sorted newest-first.
func (s *Store) List() ([]Entry, error) {
	dirEntries, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}

	items := make([]Entry, 0, len(dirEntries))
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
			count, total := s.dirStats(name)
			items = append(items, Entry{
				Name:        name,
				IsDirectory: true,
				FileCount:   count,
				Size:        total,
				ModifiedAt:  modMs,
				Path:        "/api/download-folder/" + encodeVaultSegment(name),
			})
			continue
		}
		if info.Mode().IsRegular() {
			items = append(items, Entry{
				Name:        name,
				IsDirectory: false,
				Size:        info.Size(),
				ModifiedAt:  modMs,
				Path:        "/api/files/" + encodeVaultSegment(name),
			})
		}
	}

	sort.Slice(items, func(i, j int) bool {
		return items[i].ModifiedAt > items[j].ModifiedAt
	})
	return items, nil
}

func (s *Store) dirStats(dirName string) (int, int64) {
	var count int
	var total int64
	_ = fs.WalkDir(s.root.FS(), dirName, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p != dirName && shouldSkipName(d.Name()) {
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
		count++
		total += info.Size()
		return nil
	})
	return count, total
}

// OpenFile returns a regular file strictly inside the vault root.
func (s *Store) OpenFile(rawRel string) (*os.File, os.FileInfo, string, error) {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return nil, nil, "", err
	}
	info, err := s.root.Lstat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, "", ErrNotFound
		}
		return nil, nil, "", ErrForbidden
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, nil, "", ErrForbidden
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

// Delete removes a non-symlink file or empty directory inside the vault root.
func (s *Store) Delete(rawRel string) error {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return err
	}
	info, err := s.root.Lstat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ErrNotFound
		}
		return ErrForbidden
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return ErrForbidden
	}
	if info.IsDir() {
		return s.root.RemoveAll(clean)
	}
	return s.root.Remove(clean)
}

// SaveStream writes an uploaded file with collision auto-suffixing without buffering it in memory.
func (s *Store) SaveStream(rawName string, r io.Reader) (string, int64, error) {
	base := sanitizeFilename(rawName)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)

	var target string
	var f *os.File
	var err error
	for attempt := 0; attempt < 1000; attempt++ {
		if attempt == 0 {
			target = base
		} else {
			target = fmt.Sprintf("%s (%d)%s", stem, attempt, ext)
		}
		f, err = s.root.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err == nil {
			break
		}
		if !errors.Is(err, os.ErrExist) {
			return "", 0, err
		}
	}
	if f == nil {
		return "", 0, errors.New("could not allocate unique filename")
	}

	written, copyErr := io.Copy(f, r)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		_ = s.root.Remove(target)
		if copyErr != nil {
			return "", 0, copyErr
		}
		return "", 0, closeErr
	}
	return target, written, nil
}

func normalizeRelPath(raw string) (string, error) {
	if raw == "" || strings.ContainsRune(raw, '\x00') || strings.ContainsRune(raw, '\\') {
		return "", ErrForbidden
	}
	// Reject leading slashes and dot-segments before joining.
	cleaned := path.Clean("/" + raw)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "" || cleaned == "." {
		return "", ErrForbidden
	}
	parts := strings.Split(cleaned, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.HasPrefix(part, ".") {
			return "", ErrForbidden
		}
	}
	// Verify raw input did not try to traverse upwards (e.g. "../secret").
	for _, part := range strings.Split(raw, "/") {
		if part == ".." {
			return "", ErrForbidden
		}
	}
	return filepath.FromSlash(cleaned), nil
}

func sanitizeFilename(raw string) string {
	raw = strings.ReplaceAll(raw, "\\", "/")
	raw = path.Base(strings.TrimSpace(raw))
	raw = strings.ReplaceAll(raw, "\x00", "")
	raw = strings.TrimLeft(raw, ".")
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "." || raw == ".." {
		return "upload.bin"
	}
	if len(raw) > 200 {
		ext := filepath.Ext(raw)
		if len(ext) > 16 {
			ext = ""
		}
		raw = raw[:200-len(ext)] + ext
	}
	return raw
}

func shouldSkipName(name string) bool {
	return name == "" || strings.HasPrefix(name, ".")
}

func encodeVaultSegment(name string) string {
	return url.PathEscape(name)
}

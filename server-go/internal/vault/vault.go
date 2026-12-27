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
	return s.ListFiltered(nil)
}

// ListFiltered returns non-hidden files and directories sorted newest-first,
// omitting files for which permit(relPath) returns false and directories that
// contain only unpermitted files.
func (s *Store) ListFiltered(permit func(relPath string) bool) ([]Entry, error) {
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
			count, total, excluded := s.dirStatsFiltered(name, permit)
			if excluded > 0 && count == 0 {
				continue
			}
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
			if permit != nil && !permit(name) {
				continue
			}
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
	count, total, _ := s.dirStatsFiltered(dirName, nil)
	return count, total
}

func (s *Store) dirStatsFiltered(dirName string, permit func(relPath string) bool) (int, int64, int) {
	var count int
	var total int64
	var excluded int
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

// Exists reports whether a safe relative path already exists in the vault.
func (s *Store) Exists(rawRel string) bool {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return false
	}
	_, err = s.root.Lstat(clean)
	return err == nil
}

// EnsureDir creates a safe non-hidden relative directory strictly inside the vault root.
func (s *Store) EnsureDir(rawRel string) error {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return err
	}
	return s.mkdirAllRoot(filepath.ToSlash(clean))
}

// SaveStreamInSubdir writes an uploaded file strictly inside subdirRel under the vault root.
// It rejects path traversal (".."), absolute paths, drive prefixes, NUL bytes, and hidden
// dot-prefixed path segments, and auto-suffixes colliding filenames.
func (s *Store) SaveStreamInSubdir(subdirRel, rawRel string, r io.Reader) (string, int64, error) {
	cleanSubdir, err := normalizeRelPath(subdirRel)
	if err != nil {
		return "", 0, ErrForbidden
	}
	subdirPosix := filepath.ToSlash(cleanSubdir)
	if err := s.mkdirAllRoot(subdirPosix); err != nil {
		return "", 0, err
	}

	relPosix, err := validateStrictUploadRelPath(rawRel)
	if err != nil {
		return "", 0, err
	}

	fullRelPosix := subdirPosix + "/" + relPosix
	dirPosix := path.Dir(fullRelPosix)
	base := path.Base(fullRelPosix)
	if err := s.mkdirAllRoot(dirPosix); err != nil {
		return "", 0, err
	}

	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	var targetPosix string
	var f *os.File
	for attempt := 0; attempt < 1000; attempt++ {
		name := base
		if attempt > 0 {
			name = fmt.Sprintf("%s (%d)%s", stem, attempt, ext)
		}
		targetPosix = dirPosix + "/" + name
		f, err = s.root.OpenFile(filepath.FromSlash(targetPosix), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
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

	written, copyErr := copyWithPool(f, r)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		_ = s.root.Remove(filepath.FromSlash(targetPosix))
		if copyErr != nil {
			return "", 0, copyErr
		}
		return "", 0, closeErr
	}
	return targetPosix, written, nil
}

// validateStrictUploadRelPath validates and sanitizes a relative upload path for drop-box uploads,
// rejecting traversal, absolute paths, drive letters, NUL bytes, and hidden dot-prefixed segments.
func validateStrictUploadRelPath(raw string) (string, error) {
	if strings.ContainsRune(raw, '\x00') {
		return "", ErrForbidden
	}
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if trimmed == "" || strings.HasPrefix(trimmed, "/") {
		return "", ErrForbidden
	}
	if len(trimmed) >= 2 && trimmed[1] == ':' && ((trimmed[0] >= 'a' && trimmed[0] <= 'z') || (trimmed[0] >= 'A' && trimmed[0] <= 'Z')) {
		return "", ErrForbidden
	}
	parts := strings.Split(trimmed, "/")
	clean := make([]string, 0, len(parts))
	for i, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" || part == "." {
			continue
		}
		if part == ".." || strings.HasPrefix(part, ".") {
			return "", ErrForbidden
		}
		// Strip ASCII control characters.
		part = strings.Map(func(r rune) rune {
			if r < 0x20 || r == 0x7f {
				return -1
			}
			return r
		}, part)
		part = strings.TrimSpace(part)
		if part == "" || part == "." || part == ".." || strings.HasPrefix(part, ".") {
			return "", ErrForbidden
		}
		runes := []rune(part)
		if len(runes) > 200 {
			if i == len(parts)-1 {
				ext := path.Ext(part)
				extRunes := []rune(ext)
				if len(extRunes) > 16 {
					extRunes = nil
				}
				part = string(runes[:200-len(extRunes)]) + string(extRunes)
			} else {
				part = string(runes[:200])
			}
		}
		clean = append(clean, part)
	}
	if len(clean) == 0 {
		return "", ErrForbidden
	}
	return strings.Join(clean, "/"), nil
}

// SaveStreamRel writes an uploaded file preserving safe nested relative directories.
// Supported policies: "auto_suffix" (default), "overwrite", and "skip".
// Returns (savedRelPosix, writtenBytes, skipped, err).
func (s *Store) SaveStreamRel(rawRel, policy string, r io.Reader) (string, int64, bool, error) {
	relPosix, err := sanitizeUploadRelPath(rawRel)
	if err != nil {
		return "", 0, false, err
	}
	dirPosix := path.Dir(relPosix)
	base := path.Base(relPosix)
	if dirPosix != "." && dirPosix != "" {
		if err := s.mkdirAllRoot(dirPosix); err != nil {
			return "", 0, false, err
		}
	}

	normPolicy := strings.ToLower(strings.TrimSpace(policy))
	if normPolicy == "skip" {
		targetOS := filepath.FromSlash(relPosix)
		f, err := s.root.OpenFile(targetOS, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if errors.Is(err, os.ErrExist) {
			return relPosix, 0, true, nil
		}
		if err != nil {
			return "", 0, false, err
		}
		written, copyErr := copyWithPool(f, r)
		closeErr := f.Close()
		if copyErr != nil || closeErr != nil {
			_ = s.root.Remove(targetOS)
			if copyErr != nil {
				return "", 0, false, copyErr
			}
			return "", 0, false, closeErr
		}
		return relPosix, written, false, nil
	}

	if normPolicy == "overwrite" {
		targetOS := filepath.FromSlash(relPosix)
		if info, statErr := s.root.Lstat(targetOS); statErr == nil && (info.Mode()&os.ModeSymlink != 0 || info.IsDir()) {
			return "", 0, false, ErrForbidden
		}
		f, err := s.root.OpenFile(targetOS, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if err != nil {
			return "", 0, false, err
		}
		written, copyErr := copyWithPool(f, r)
		closeErr := f.Close()
		if copyErr != nil || closeErr != nil {
			if copyErr != nil {
				return "", 0, false, copyErr
			}
			return "", 0, false, closeErr
		}
		return relPosix, written, false, nil
	}

	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	var targetPosix string
	var f *os.File
	for attempt := 0; attempt < 1000; attempt++ {
		name := base
		if attempt > 0 {
			name = fmt.Sprintf("%s (%d)%s", stem, attempt, ext)
		}
		if dirPosix != "." && dirPosix != "" {
			targetPosix = dirPosix + "/" + name
		} else {
			targetPosix = name
		}
		f, err = s.root.OpenFile(filepath.FromSlash(targetPosix), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err == nil {
			break
		}
		if !errors.Is(err, os.ErrExist) {
			return "", 0, false, err
		}
	}
	if f == nil {
		return "", 0, false, errors.New("could not allocate unique filename")
	}

	written, copyErr := copyWithPool(f, r)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		_ = s.root.Remove(filepath.FromSlash(targetPosix))
		if copyErr != nil {
			return "", 0, false, copyErr
		}
		return "", 0, false, closeErr
	}
	return targetPosix, written, false, nil
}

func (s *Store) mkdirAllRoot(dirPosix string) error {
	curr := ""
	for _, seg := range strings.Split(dirPosix, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if curr == "" {
			curr = seg
		} else {
			curr = curr + "/" + seg
		}
		targetOS := filepath.FromSlash(curr)
		if err := s.root.Mkdir(targetOS, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err := s.root.Lstat(targetOS)
		if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return ErrForbidden
		}
	}
	return nil
}

func sanitizeUploadRelPath(raw string) (string, error) {
	if strings.ContainsRune(raw, '\x00') {
		return "", ErrForbidden
	}
	normalized := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	normalized = strings.TrimLeft(normalized, "/")
	if normalized == "" {
		return "upload.bin", nil
	}
	parts := strings.Split(normalized, "/")
	clean := make([]string, 0, len(parts))
	for i, part := range parts {
		part = strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(part), ". "))
		if part == "" || part == "." || part == ".." || strings.HasPrefix(part, ".") {
			if i == len(parts)-1 && len(clean) == 0 {
				return "upload.bin", nil
			}
			continue
		}
		runes := []rune(part)
		if len(runes) > 200 {
			if i == len(parts)-1 {
				ext := path.Ext(part)
				extRunes := []rune(ext)
				if len(extRunes) > 16 {
					extRunes = nil
				}
				part = string(runes[:200-len(extRunes)]) + string(extRunes)
			} else {
				part = string(runes[:200])
			}
		}
		clean = append(clean, part)
	}
	if len(clean) == 0 {
		return "upload.bin", nil
	}
	return strings.Join(clean, "/"), nil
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

	written, copyErr := copyWithPool(f, r)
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

func copyWithPool(dst io.Writer, src io.Reader) (int64, error) {
	bufPtr := copyBufPool.Get().(*[]byte)
	n, err := io.CopyBuffer(dst, src, *bufPtr)
	copyBufPool.Put(bufPtr)
	return n, err
}

// NormalizeRelPath validates and normalizes a vault-relative path using forward
// slashes and no leading slash. Rejects traversal, backslashes, and hidden segments.
func NormalizeRelPath(raw string) (string, error) {
	clean, err := normalizeRelPath(raw)
	if err != nil {
		return "", err
	}
	return filepath.ToSlash(clean), nil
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

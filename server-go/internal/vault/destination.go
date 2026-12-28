package vault

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// ExpandHomeDir expands leading "~", "~/", or "~\" to the user's home directory.
func ExpandHomeDir(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	home, _ := os.UserHomeDir()
	if home == "" {
		return trimmed
	}
	if trimmed == "~" {
		return home
	}
	if strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		return filepath.Join(home, trimmed[2:])
	}
	return trimmed
}

// SanitizeDisplayPath replaces the user's home directory prefix with "~".
func SanitizeDisplayPath(dirPath string) string {
	trimmed := strings.TrimSpace(dirPath)
	if trimmed == "" {
		return "~/Downloads/AirBridge"
	}
	home, _ := os.UserHomeDir()
	if home == "" {
		return trimmed
	}
	candidates := []string{home}
	if realHome, err := filepath.EvalSymlinks(home); err == nil && realHome != "" && realHome != home {
		candidates = append(candidates, realHome)
	}
	sep := string(os.PathSeparator)
	for _, h := range candidates {
		if trimmed == h {
			return "~"
		}
		if strings.HasPrefix(trimmed, h+sep) {
			return "~" + trimmed[len(h):]
		}
	}
	return trimmed
}

// IsUsableDirectory reports whether dirPath exists, is a non-symlink directory, and is writable.
func IsUsableDirectory(dirPath string) bool {
	trimmed := strings.TrimSpace(dirPath)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return false
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return false
	}
	info, err := os.Lstat(abs)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return false
	}
	return probeDirWritable(abs) == nil
}

func probeDirWritableInRoot(root *os.Root, relDir string) error {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return err
	}
	probeName := ".airbridge-write-probe-" + hex.EncodeToString(b[:])
	probePath := probeName
	if relDir != "" && relDir != "." {
		probePath = filepath.Join(relDir, probeName)
	}
	f, err := root.OpenFile(probePath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_ = f.Close()
	_ = root.Remove(probePath)
	return nil
}

func probeDirWritable(dir string) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	return probeDirWritableInRoot(root, ".")
}

func allowedDestinationRoots(extraRoots ...string) []string {
	seen := make(map[string]struct{})
	var roots []string
	addRoot := func(candidate string) {
		c := strings.TrimSpace(candidate)
		if c == "" {
			return
		}
		abs, err := filepath.Abs(c)
		if err != nil {
			return
		}
		if _, ok := seen[abs]; !ok {
			seen[abs] = struct{}{}
			roots = append(roots, abs)
		}
		if realPath, err := filepath.EvalSymlinks(abs); err == nil && realPath != "" {
			if _, ok := seen[realPath]; !ok {
				seen[realPath] = struct{}{}
				roots = append(roots, realPath)
			}
		}
	}

	if home, err := os.UserHomeDir(); err == nil {
		addRoot(home)
	}
	addRoot(os.TempDir())
	if envDir := strings.TrimSpace(os.Getenv("AIRBRIDGE_UPLOADS_DIR")); envDir != "" {
		addRoot(envDir)
		addRoot(filepath.Dir(envDir))
	}
	for _, extra := range extraRoots {
		addRoot(extra)
		if strings.TrimSpace(extra) != "" {
			addRoot(filepath.Dir(extra))
		}
	}
	switch runtime.GOOS {
	case "darwin":
		addRoot("/Volumes")
	case "linux":
		addRoot("/mnt")
		addRoot("/media")
		addRoot("/run/media")
	}
	return roots
}

func confinePathToRoot(target string, roots []string) (rootDir string, relPath string, ok bool) {
	for _, root := range roots {
		rel, err := filepath.Rel(root, target)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		if info, statErr := os.Stat(root); statErr == nil && info.IsDir() {
			return root, rel, true
		}
	}
	return "", "", false
}

// ResolveExistingDestinationDir validates that rawPath lies inside an allowed
// destination root and points to an existing directory, returning its confined
// absolute path or "" if invalid or inaccessible.
func ResolveExistingDestinationDir(rawPath string, extraRoots ...string) string {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return ""
	}
	expanded := ExpandHomeDir(trimmed)
	if expanded == "" || strings.ContainsRune(expanded, '\x00') {
		return ""
	}
	resolved, err := filepath.Abs(expanded)
	if err != nil {
		return ""
	}

	roots := allowedDestinationRoots(extraRoots...)
	rootDir, relPath, ok := confinePathToRoot(resolved, roots)
	if !ok || !filepath.IsLocal(relPath) {
		return ""
	}

	root, openErr := os.OpenRoot(rootDir)
	if openErr != nil {
		return ""
	}
	defer root.Close()

	info, statErr := root.Stat(relPath)
	if statErr != nil || !info.IsDir() {
		return ""
	}

	if relPath == "." {
		return rootDir
	}
	return filepath.Join(rootDir, relPath)
}

// ValidateWritableDestination validates that rawPath is inside allowed storage roots,
// exists (or can be created) as a non-symlink directory, and is writable.
func ValidateWritableDestination(rawPath string, extraRoots ...string) (canonicalDir string, status int, errMsg string) {
	if strings.TrimSpace(rawPath) == "" {
		return "", http.StatusBadRequest, "Destination folder path is required"
	}
	expanded := ExpandHomeDir(rawPath)
	if expanded == "" || strings.ContainsRune(expanded, '\x00') {
		return "", http.StatusBadRequest, "Invalid destination folder path"
	}
	resolved, err := filepath.Abs(expanded)
	if err != nil {
		return "", http.StatusBadRequest, "Invalid destination folder path"
	}

	roots := allowedDestinationRoots(extraRoots...)
	rootDir, relPath, ok := confinePathToRoot(resolved, roots)
	if !ok || !filepath.IsLocal(relPath) {
		return "", http.StatusBadRequest, "Selected folder must be inside your home directory, mounted drive, or temporary directory"
	}

	root, openErr := os.OpenRoot(rootDir)
	if openErr != nil {
		if errors.Is(openErr, os.ErrPermission) {
			return "", http.StatusBadRequest, "Selected folder is not accessible"
		}
		return "", http.StatusBadRequest, "Failed to inspect selected folder"
	}
	defer root.Close()

	info, lstatErr := root.Lstat(relPath)
	if lstatErr != nil {
		if errors.Is(lstatErr, os.ErrNotExist) {
			if mkErr := root.MkdirAll(relPath, 0o755); mkErr != nil {
				return "", http.StatusBadRequest, "Selected folder is not writable"
			}
			info, lstatErr = root.Lstat(relPath)
			if lstatErr != nil {
				return "", http.StatusBadRequest, "Failed to inspect selected folder"
			}
		} else if errors.Is(lstatErr, os.ErrPermission) {
			return "", http.StatusBadRequest, "Selected folder is not accessible"
		} else {
			return "", http.StatusBadRequest, "Failed to inspect selected folder"
		}
	}

	if info.Mode()&os.ModeSymlink != 0 {
		return "", http.StatusBadRequest, "Symbolic links cannot be used as the save folder"
	}
	if !info.IsDir() {
		return "", http.StatusBadRequest, "Selected path is not a folder"
	}

	if err := probeDirWritableInRoot(root, relPath); err != nil {
		return "", http.StatusBadRequest, "Selected folder is not writable"
	}

	confined := rootDir
	if relPath != "." {
		confined = filepath.Join(rootDir, relPath)
	}
	canonical, err := filepath.EvalSymlinks(confined)
	if err != nil || canonical == "" {
		canonical = confined
	}
	canonRoot, canonRel, ok := confinePathToRoot(canonical, roots)
	if !ok || !filepath.IsLocal(canonRel) {
		return "", http.StatusBadRequest, "Selected folder resolves outside allowed storage directories"
	}

	if canonRel == "." {
		return canonRoot, http.StatusOK, ""
	}
	return filepath.Join(canonRoot, canonRel), http.StatusOK, ""
}

// StatForReveal confines a reveal lookup strictly inside the active os.Root,
// blocking traversal (".."), absolute paths, NUL bytes, and symlinks on the target or any parent segment.
func (s *Store) StatForReveal(rawRel string) (absPath string, isDir bool, err error) {
	if strings.ContainsRune(rawRel, '\x00') {
		return "", false, ErrForbidden
	}
	trimmed := strings.TrimSpace(rawRel)
	if trimmed == "" {
		return s.dir, true, nil
	}
	if strings.Contains(trimmed, "..") || filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) {
		return "", false, ErrForbidden
	}
	if len(trimmed) >= 2 && trimmed[1] == ':' && ((trimmed[0] >= 'a' && trimmed[0] <= 'z') || (trimmed[0] >= 'A' && trimmed[0] <= 'Z')) {
		return "", false, ErrForbidden
	}

	clean, err := normalizeRelPath(trimmed)
	if err != nil {
		return "", false, ErrForbidden
	}

	// Verify no intermediate segment is a symlink inside os.Root.
	segs := strings.Split(filepath.ToSlash(clean), "/")
	cur := ""
	for i, seg := range segs {
		if cur == "" {
			cur = seg
		} else {
			cur = filepath.Join(cur, seg)
		}
		info, lstatErr := s.root.Lstat(cur)
		if lstatErr != nil {
			if errors.Is(lstatErr, os.ErrNotExist) {
				return "", false, ErrNotFound
			}
			return "", false, ErrForbidden
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", false, ErrForbidden
		}
		if i == len(segs)-1 {
			isDir = info.IsDir()
		}
	}

	return filepath.Join(s.dir, clean), isDir, nil
}

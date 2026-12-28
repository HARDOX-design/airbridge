package vault

import (
	"errors"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
)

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

func (s *Store) lstatSafe(clean string) (os.FileInfo, error) {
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
	return info, nil
}

func (s *Store) resolveSafeEntry(rawRel string) (string, os.FileInfo, error) {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return "", nil, err
	}
	info, err := s.lstatSafe(clean)
	if err != nil {
		return "", nil, err
	}
	return clean, info, nil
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
		part = truncateSegment(part, i == len(parts)-1)
		clean = append(clean, part)
	}
	if len(clean) == 0 {
		return "", ErrForbidden
	}
	return strings.Join(clean, "/"), nil
}

// SanitizeUploadRelPath normalizes an uploaded relative path using the same
// sanitizer as SaveStreamRel so callers can perform ACL/existence checks on
// the exact canonical vault path that SaveStreamRel will write.
func SanitizeUploadRelPath(raw string) (string, error) {
	return sanitizeUploadRelPath(raw)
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
		part = truncateSegment(part, i == len(parts)-1)
		clean = append(clean, part)
	}
	if len(clean) == 0 {
		return "upload.bin", nil
	}
	return strings.Join(clean, "/"), nil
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
	return truncateSegment(raw, true)
}

func truncateSegment(seg string, preserveExt bool) string {
	runes := []rune(seg)
	if len(runes) <= 200 {
		return seg
	}
	if !preserveExt {
		return string(runes[:200])
	}
	extRunes := []rune(path.Ext(seg))
	if len(extRunes) > 16 {
		extRunes = nil
	}
	return string(runes[:200-len(extRunes)]) + string(extRunes)
}

func shouldSkipName(name string) bool {
	return name == "" || strings.HasPrefix(name, ".")
}

func encodeVaultSegment(name string) string {
	return url.PathEscape(name)
}

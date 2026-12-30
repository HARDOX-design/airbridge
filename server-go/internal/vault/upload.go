package vault

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// EnsureDir creates a safe non-hidden relative directory strictly inside the vault root.
func (s *Store) EnsureDir(rawRel string) error {
	clean, err := normalizeRelPath(rawRel)
	if err != nil {
		return err
	}
	err = s.mkdirAllRoot(filepath.ToSlash(clean))
	if err == nil {
		s.InvalidateListCache()
	}
	return err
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

	f, targetPosix, err := s.createUniqueFile(dirPosix, base)
	if err != nil {
		return "", 0, err
	}
	written, err := s.writeStreamToFile(f, filepath.FromSlash(targetPosix), r, true)
	if err != nil {
		s.InvalidateListCache()
		return "", 0, err
	}
	s.InvalidateListCache()
	return targetPosix, written, nil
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
		written, err := s.writeStreamToFile(f, targetOS, r, true)
		if err != nil {
			s.InvalidateListCache()
			return "", 0, false, err
		}
		s.InvalidateListCache()
		return relPosix, written, false, nil
	}

	if normPolicy == "overwrite" {
		targetOS := filepath.FromSlash(relPosix)
		info, statErr := s.root.Lstat(targetOS)
		existed := statErr == nil
		if existed && (info.Mode()&os.ModeSymlink != 0 || info.IsDir()) {
			return "", 0, false, ErrForbidden
		}
		f, err := s.root.OpenFile(targetOS, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if err != nil {
			return "", 0, false, err
		}
		written, err := s.writeStreamToFile(f, targetOS, r, !existed)
		if err != nil {
			s.InvalidateListCache()
			return "", 0, false, err
		}
		s.InvalidateListCache()
		return relPosix, written, false, nil
	}

	f, targetPosix, err := s.createUniqueFile(dirPosix, base)
	if err != nil {
		return "", 0, false, err
	}
	written, err := s.writeStreamToFile(f, filepath.FromSlash(targetPosix), r, true)
	if err != nil {
		s.InvalidateListCache()
		return "", 0, false, err
	}
	s.InvalidateListCache()
	return targetPosix, written, false, nil
}

// SetMtime updates the access and modification times of an existing regular file
// strictly inside the vault root.
func (s *Store) SetMtime(rawRel string, mtime time.Time) error {
	clean, info, err := s.resolveSafeEntry(rawRel)
	if err != nil {
		return err
	}
	if info.IsDir() || !info.Mode().IsRegular() {
		return ErrForbidden
	}
	if err := s.root.Chtimes(clean, mtime, mtime); err != nil {
		return err
	}
	s.InvalidateListCache()
	return nil
}

func (s *Store) createUniqueFile(dirPosix, base string) (*os.File, string, error) {
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for attempt := 0; attempt < 1000; attempt++ {
		name := base
		if attempt > 0 {
			name = fmt.Sprintf("%s (%d)%s", stem, attempt, ext)
		}
		targetPosix := name
		if dirPosix != "." && dirPosix != "" {
			targetPosix = dirPosix + "/" + name
		}
		f, err := s.root.OpenFile(filepath.FromSlash(targetPosix), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err == nil {
			return f, targetPosix, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return nil, "", err
		}
	}
	return nil, "", errors.New("could not allocate unique filename")
}

func (s *Store) writeStreamToFile(f *os.File, targetOS string, r io.Reader, removeOnErr bool) (int64, error) {
	written, copyErr := copyWithPool(f, r)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		if removeOnErr {
			_ = s.root.Remove(targetOS)
		}
		if copyErr != nil {
			return 0, copyErr
		}
		return 0, closeErr
	}
	return written, nil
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

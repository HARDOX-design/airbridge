package clipimg

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const MaxImageBytes = 10 * 1024 * 1024

var (
	ErrUnsupportedType = errors.New("unsupported clipboard image type")
	ErrTooLarge        = errors.New("clipboard image exceeds 10 MiB limit")
	ErrNotFound        = errors.New("clipboard image not found")

	reSafeID = regexp.MustCompile(`^clipimg_[0-9]+_[a-f0-9]+$`)
)

type Saved struct {
	ID        string
	ImageID   string
	ImageURL  string
	MimeType  string
	Ext       string
	Size      int64
	Filename  string
	SHA256    string
	FilePath  string
	Timestamp int64
}

type Resolved struct {
	File     *os.File
	FilePath string
	MimeType string
	Ext      string
	Size     int64
}

// Store keeps pasted clipboard images strictly inside an os.Root directory.
type Store struct {
	mu   sync.Mutex
	dir  string
	root *os.Root
}

func Open(dataDir string) (*Store, error) {
	dir := filepath.Join(dataDir, "clipboard-images")
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(abs)
	if err != nil {
		return nil, err
	}
	return &Store{dir: abs, root: root}, nil
}

func (s *Store) Close() error {
	if s.root == nil {
		return nil
	}
	return s.root.Close()
}

func SniffImage(data []byte) (mimeType, ext string, ok bool) {
	switch {
	case len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}):
		return "image/png", "png", true
	case len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		return "image/jpeg", "jpg", true
	case len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")):
		return "image/webp", "webp", true
	case len(data) >= 6 && (bytes.Equal(data[:6], []byte("GIF87a")) || bytes.Equal(data[:6], []byte("GIF89a"))):
		return "image/gif", "gif", true
	default:
		return "", "", false
	}
}

func (s *Store) Save(data []byte, rawName string) (Saved, error) {
	if len(data) == 0 {
		return Saved{}, ErrUnsupportedType
	}
	if len(data) > MaxImageBytes {
		return Saved{}, ErrTooLarge
	}
	mimeType, ext, ok := SniffImage(data)
	if !ok {
		return Saved{}, ErrUnsupportedType
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	var randBuf [4]byte
	_, _ = rand.Read(randBuf[:])
	ts := time.Now().UnixMilli()
	id := fmt.Sprintf("clipimg_%d_%s", ts, hex.EncodeToString(randBuf[:]))
	diskName := id + "." + ext

	if err := s.root.WriteFile(diskName, data, 0o600); err != nil {
		return Saved{}, err
	}

	sum := sha256.Sum256(data)
	name := sanitizeImageName(rawName, id+"."+ext)
	return Saved{
		ID:        id,
		ImageID:   id,
		ImageURL:  "/api/clipboard/image/" + id,
		MimeType:  mimeType,
		Ext:       ext,
		Size:      int64(len(data)),
		Filename:  name,
		SHA256:    hex.EncodeToString(sum[:]),
		FilePath:  filepath.Join(s.dir, diskName),
		Timestamp: ts,
	}, nil
}

func (s *Store) Resolve(id string) (*Resolved, error) {
	id = strings.TrimSpace(id)
	if !reSafeID.MatchString(id) {
		return nil, ErrNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	candidates := []struct {
		ext  string
		mime string
	}{
		{"png", "image/png"},
		{"jpg", "image/jpeg"},
		{"webp", "image/webp"},
		{"gif", "image/gif"},
	}
	for _, c := range candidates {
		fname := id + "." + c.ext
		info, err := s.root.Lstat(fname)
		if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			continue
		}
		f, err := s.root.Open(fname)
		if err != nil {
			continue
		}
		return &Resolved{
			File:     f,
			FilePath: filepath.Join(s.dir, fname),
			MimeType: c.mime,
			Ext:      c.ext,
			Size:     info.Size(),
		}, nil
	}
	return nil, ErrNotFound
}

func (s *Store) DeleteByID(id string) {
	id = strings.TrimSpace(id)
	if !reSafeID.MatchString(id) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, ext := range []string{"png", "jpg", "webp", "gif"} {
		_ = s.root.Remove(id + "." + ext)
	}
}

func (s *Store) PruneTo(keepIDs map[string]struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-30 * time.Second)
	for _, de := range entries {
		name := de.Name()
		ext := filepath.Ext(name)
		base := strings.TrimSuffix(name, ext)
		if !reSafeID.MatchString(base) {
			continue
		}
		if _, keep := keepIDs[base]; !keep {
			if info, statErr := de.Info(); statErr == nil && info.ModTime().After(cutoff) {
				continue
			}
			_ = s.root.Remove(name)
		}
	}
}

func sanitizeImageName(raw, fallback string) string {
	raw = strings.TrimSpace(filepath.Base(strings.ReplaceAll(raw, "\\", "/")))
	raw = strings.ReplaceAll(raw, "\x00", "")
	if raw == "" || raw == "." || raw == ".." {
		return fallback
	}
	if len(raw) > 120 {
		raw = raw[:120]
	}
	return raw
}

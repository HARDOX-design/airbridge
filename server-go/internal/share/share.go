package share

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/vault"
)

const (
	ABENC2HeaderBytes    = 38 // 6 magic + 16 salt + 12 nonce + 4 chunkSize
	ABENC2MaxMetaBytes   = 64 * 1024
	ABENC2GCMTagBytes    = 16
	ABENC2FixedPrefixLen = ABENC2HeaderBytes + 4
	ABENC2MaxPrefixLen   = ABENC2FixedPrefixLen + ABENC2MaxMetaBytes + ABENC2GCMTagBytes
)

var (
	abenc2Magic = []byte("ABENC2")

	ErrNotFound     = errors.New("share link not found")
	ErrExpired      = errors.New("share link expired")
	ErrExhausted    = errors.New("share link download limit reached")
	ErrRevoked      = errors.New("share link revoked")
	ErrBadPIN       = errors.New("incorrect share PIN")
	ErrNotAbenc     = errors.New("only encrypted .abenc files have an encrypted header")
	ErrNotAbenc2    = errors.New("file is not an ABENC2 encrypted payload")
	ErrCorruptHdr   = errors.New("invalid or truncated ABENC2 header")
	ErrIsDir        = errors.New("folders do not have an encrypted header")
)

type Link struct {
	ID            string `json:"id"`
	Token         string `json:"token"`
	Path          string `json:"path"`
	Name          string `json:"name"`
	IsDirectory   bool   `json:"isDirectory"`
	Size          int64  `json:"size"`
	RequiresPIN   bool   `json:"requiresPin"`
	RequirePIN    bool   `json:"requirePin"`
	pin           string
	MaxDownloads  int   `json:"maxDownloads"`
	DownloadCount int   `json:"downloadCount"`
	SingleUse     bool  `json:"singleUse"`
	ExpiresAt     int64 `json:"expiresAt"`
	Revoked       bool  `json:"revoked"`
	CreatedAt     int64 `json:"createdAt"`
}

type PublicMeta struct {
	Token              string `json:"token"`
	Name               string `json:"name"`
	IsDirectory        bool   `json:"isDirectory"`
	Size               int64  `json:"size"`
	RequiresPIN        bool   `json:"requiresPin"`
	RequirePIN         bool   `json:"requirePin"`
	SingleUse          bool   `json:"singleUse"`
	MaxDownloads       int    `json:"maxDownloads"`
	DownloadCount      int    `json:"downloadCount"`
	RemainingDownloads int    `json:"remainingDownloads"`
	ExpiresAt          int64  `json:"expiresAt"`
	Expired            bool   `json:"expired"`
	Exhausted          bool   `json:"exhausted"`
	Revoked            bool   `json:"revoked"`
}

type Store struct {
	mu      sync.Mutex
	byID    map[string]*Link
	byToken map[string]*Link
}

func New() *Store {
	return &Store{
		byID:    make(map[string]*Link),
		byToken: make(map[string]*Link),
	}
}

func (s *Store) Create(relPath, name string, isDir bool, size int64, pin string, maxDownloads int, singleUse bool, expiresMinutes int) *Link {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := randomHex("shr_", 6)
	tok := randomHex("", 12)
	now := time.Now().UnixMilli()
	if singleUse {
		maxDownloads = 1
	}
	if maxDownloads < 0 {
		maxDownloads = 0
	}
	var exp int64
	if expiresMinutes > 0 {
		exp = now + int64(expiresMinutes)*60*1000
	}
	if name == "" {
		name = path.Base(relPath)
	}
	l := &Link{
		ID:           id,
		Token:        tok,
		Path:         relPath,
		Name:         name,
		IsDirectory:  isDir,
		Size:         size,
		RequiresPIN:  pin != "",
		RequirePIN:   pin != "",
		pin:          pin,
		MaxDownloads: maxDownloads,
		SingleUse:    singleUse,
		ExpiresAt:    exp,
		CreatedAt:    now,
	}
	s.byID[id] = l
	s.byToken[tok] = l
	cp := *l
	return &cp
}

func (s *Store) List() []Link {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Link, 0, len(s.byID))
	for _, l := range s.byID {
		out = append(out, *l)
	}
	return out
}

func (s *Store) GetByID(id string) (Link, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok {
		return Link{}, false
	}
	return *l, true
}

func (s *Store) Delete(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok {
		return false
	}
	delete(s.byID, id)
	delete(s.byToken, l.Token)
	return true
}

func (s *Store) Revoke(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok {
		return false
	}
	l.Revoked = true
	return true
}

func (s *Store) Meta(token string) (PublicMeta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byToken[token]
	if !ok {
		return PublicMeta{}, ErrNotFound
	}
	expired := l.ExpiresAt > 0 && time.Now().UnixMilli() > l.ExpiresAt
	exhausted := l.MaxDownloads > 0 && l.DownloadCount >= l.MaxDownloads
	rem := 0
	if l.MaxDownloads > 0 && l.MaxDownloads > l.DownloadCount {
		rem = l.MaxDownloads - l.DownloadCount
	}
	return PublicMeta{
		Token:              l.Token,
		Name:               l.Name,
		IsDirectory:        l.IsDirectory,
		Size:               l.Size,
		RequiresPIN:        l.RequiresPIN,
		RequirePIN:         l.RequiresPIN,
		SingleUse:          l.SingleUse,
		MaxDownloads:       l.MaxDownloads,
		DownloadCount:      l.DownloadCount,
		RemainingDownloads: rem,
		ExpiresAt:          l.ExpiresAt,
		Expired:            expired,
		Exhausted:          exhausted,
		Revoked:            l.Revoked,
	}, nil
}

func (s *Store) VerifyPIN(token, candidate string) (Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveLocked(token)
	if err != nil {
		return Link{}, err
	}
	if l.RequiresPIN && subtle.ConstantTimeCompare([]byte(strings.TrimSpace(candidate)), []byte(l.pin)) != 1 {
		return Link{}, ErrBadPIN
	}
	return *l, nil
}

// ValidateActive ensures the link exists and is usable without consuming quota.
func (s *Store) ValidateActive(token string) (Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveLocked(token)
	if err != nil {
		return Link{}, err
	}
	return *l, nil
}

// ConsumeDownload atomically validates and increments downloadCount.
func (s *Store) ConsumeDownload(token string) (Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveLocked(token)
	if err != nil {
		return Link{}, err
	}
	l.DownloadCount++
	return *l, nil
}

func (s *Store) validateActiveLocked(token string) (*Link, error) {
	l, ok := s.byToken[token]
	if !ok {
		return nil, ErrNotFound
	}
	if l.Revoked {
		return nil, ErrRevoked
	}
	if l.ExpiresAt > 0 && time.Now().UnixMilli() > l.ExpiresAt {
		return nil, ErrExpired
	}
	if l.MaxDownloads > 0 && l.DownloadCount >= l.MaxDownloads {
		return nil, ErrExhausted
	}
	return l, nil
}

// ReadABENC2HeaderPrefix reads strictly the authenticated ABENC2 prefix (capped at 65594 bytes)
// without touching data chunks or consuming share link download quota.
func ReadABENC2HeaderPrefix(store *vault.Store, link Link) ([]byte, error) {
	if link.IsDirectory {
		return nil, ErrIsDir
	}
	if !strings.HasSuffix(strings.ToLower(strings.TrimSpace(link.Name)), ".abenc") {
		return nil, ErrNotAbenc
	}
	f, _, _, err := store.OpenFile(link.Path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	fixed := make([]byte, ABENC2FixedPrefixLen)
	n, err := io.ReadFull(f, fixed)
	if err != nil {
		if n >= len(abenc2Magic) && string(fixed[:len(abenc2Magic)]) != string(abenc2Magic) {
			return nil, ErrNotAbenc2
		}
		return nil, ErrCorruptHdr
	}
	if string(fixed[:len(abenc2Magic)]) != string(abenc2Magic) {
		return nil, ErrNotAbenc2
	}
	metaLen := int(binary.BigEndian.Uint32(fixed[ABENC2HeaderBytes:]))
	if metaLen < ABENC2GCMTagBytes || metaLen > ABENC2MaxMetaBytes+ABENC2GCMTagBytes {
		return nil, ErrCorruptHdr
	}
	totalLen := ABENC2FixedPrefixLen + metaLen
	if totalLen > ABENC2MaxPrefixLen {
		return nil, ErrCorruptHdr
	}
	out := make([]byte, totalLen)
	copy(out, fixed)
	if _, err := io.ReadFull(f, out[ABENC2FixedPrefixLen:]); err != nil {
		return nil, ErrCorruptHdr
	}
	return out, nil
}

func randomHex(prefix string, numBytes int) string {
	b := make([]byte, numBytes)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

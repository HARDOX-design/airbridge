package share

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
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

	ErrNotFound   = errors.New("share link not found")
	ErrExpired    = errors.New("share link expired")
	ErrExhausted  = errors.New("share link download limit reached")
	ErrRevoked    = errors.New("share link revoked")
	ErrBadPIN     = errors.New("incorrect share PIN")
	ErrNotAbenc   = errors.New("only encrypted .abenc files have an encrypted header")
	ErrNotAbenc2  = errors.New("file is not an ABENC2 encrypted payload")
	ErrCorruptHdr = errors.New("invalid or truncated ABENC2 header")
	ErrIsDir      = errors.New("folders do not have an encrypted header")
)

type LinkItem struct {
	Index       int    `json:"index"`
	RelPath     string `json:"relPath"`
	Name        string `json:"name"`
	IsDirectory bool   `json:"isDirectory"`
	Size        int64  `json:"size"`
	FileCount   *int   `json:"fileCount"`
}

type Link struct {
	ID            string `json:"id"`
	Token         string `json:"token"`
	SharePath     string `json:"sharePath"`
	Mode          string `json:"mode"`
	Path          string `json:"path"`
	Name          string `json:"name"`
	IsDirectory   bool   `json:"isDirectory"`
	Size          int64  `json:"size"`
	RequiresPIN   bool   `json:"requiresPin"`
	RequirePIN    bool   `json:"requirePin"`
	pin           string
	MaxDownloads  int    `json:"maxDownloads"`
	DownloadCount int    `json:"downloadCount"`
	SingleUse     bool   `json:"singleUse"`
	AutoAccept    bool   `json:"autoAccept"`
	ExpiresIn     string `json:"expiresIn"`
	ExpiresAt     int64  `json:"expiresAt"`
	Revoked       bool   `json:"revoked"`
	CreatedAt     int64  `json:"createdAt"`
}

func (l Link) HostPIN() *string {
	if !l.RequiresPIN || l.pin == "" {
		return nil
	}
	v := l.pin
	return &v
}

func (l Link) Items() []LinkItem {
	return []LinkItem{{
		Index:       0,
		RelPath:     l.Path,
		Name:        l.Name,
		IsDirectory: l.IsDirectory,
		Size:        l.Size,
		FileCount:   nil,
	}}
}

type PublicMeta struct {
	Token              string     `json:"token"`
	Mode               string     `json:"mode"`
	Name               string     `json:"name"`
	IsDirectory        bool       `json:"isDirectory"`
	Size               int64      `json:"size"`
	Items              []LinkItem `json:"items"`
	IsBundle           bool       `json:"isBundle"`
	RequiresPIN        bool       `json:"requiresPin"`
	RequirePIN         bool       `json:"requirePin"`
	Verified           bool       `json:"verified"`
	AutoAccept         bool       `json:"autoAccept"`
	SingleUse          bool       `json:"singleUse"`
	MaxDownloads       int        `json:"maxDownloads"`
	DownloadCount      int        `json:"downloadCount"`
	RemainingDownloads int        `json:"remainingDownloads"`
	ExpiresIn          string     `json:"expiresIn"`
	ExpiresAt          int64      `json:"expiresAt"`
	Expired            bool       `json:"expired"`
	Exhausted          bool       `json:"exhausted"`
	Revoked            bool       `json:"revoked"`
}

type UpdateParams struct {
	Revoked       *bool
	ExpiresIn     *string
	RequirePIN    *bool
	RegeneratePIN bool
	MaxDownloads  *int
	SingleUse     *bool
	AutoAccept    *bool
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

func ParseExpiresIn(raw string, fallbackMinutes int) (label string, minutes int) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "15m":
		return "15m", 15
	case "1h":
		return "1h", 60
	case "6h":
		return "6h", 360
	case "24h", "1d":
		return "24h", 1440
	case "7d":
		return "7d", 10080
	case "never", "0":
		return "never", 0
	default:
		if fallbackMinutes > 0 {
			return fmt.Sprintf("%dm", fallbackMinutes), fallbackMinutes
		}
		return "never", 0
	}
}

func generateFourDigitPIN() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%04d", binary.BigEndian.Uint32(b[:])%10000)
}

func (s *Store) Create(relPath, name string, isDir bool, size int64, pin string, maxDownloads int, singleUse bool, expiresMinutes int) *Link {
	return s.CreateWithOptions(relPath, name, isDir, size, pin, pin != "", maxDownloads, singleUse, true, "", expiresMinutes)
}

func (s *Store) CreateWithOptions(relPath, name string, isDir bool, size int64, pin string, requirePIN bool, maxDownloads int, singleUse, autoAccept bool, expiresIn string, expiresMinutes int) *Link {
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
	if requirePIN && strings.TrimSpace(pin) == "" {
		pin = generateFourDigitPIN()
	}
	if !requirePIN {
		pin = ""
	}
	expLabel, mins := ParseExpiresIn(expiresIn, expiresMinutes)
	var exp int64
	if mins > 0 {
		exp = now + int64(mins)*60*1000
	}
	if name == "" {
		name = path.Base(relPath)
	}
	l := &Link{
		ID:           id,
		Token:        tok,
		SharePath:    "/share/" + tok,
		Mode:         "send",
		Path:         relPath,
		Name:         name,
		IsDirectory:  isDir,
		Size:         size,
		RequiresPIN:  requirePIN,
		RequirePIN:   requirePIN,
		pin:          strings.TrimSpace(pin),
		MaxDownloads: maxDownloads,
		SingleUse:    singleUse,
		AutoAccept:   autoAccept,
		ExpiresIn:    expLabel,
		ExpiresAt:    exp,
		CreatedAt:    now,
	}
	s.byID[id] = l
	s.byToken[tok] = l
	cp := *l
	return &cp
}

func (s *Store) Update(id string, p UpdateParams) (Link, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok {
		return Link{}, false
	}
	if p.Revoked != nil && *p.Revoked {
		l.Revoked = true
	}
	if p.ExpiresIn != nil {
		label, mins := ParseExpiresIn(*p.ExpiresIn, 0)
		l.ExpiresIn = label
		if mins > 0 {
			l.ExpiresAt = time.Now().UnixMilli() + int64(mins)*60*1000
		} else {
			l.ExpiresAt = 0
		}
	}
	if p.RequirePIN != nil {
		l.RequiresPIN = *p.RequirePIN
		l.RequirePIN = *p.RequirePIN
		if *p.RequirePIN && l.pin == "" {
			l.pin = generateFourDigitPIN()
		} else if !*p.RequirePIN {
			l.pin = ""
		}
	}
	if p.RegeneratePIN && l.RequiresPIN {
		l.pin = generateFourDigitPIN()
	}
	if p.MaxDownloads != nil {
		if *p.MaxDownloads < 0 {
			l.MaxDownloads = 0
		} else {
			l.MaxDownloads = *p.MaxDownloads
		}
	}
	if p.SingleUse != nil {
		l.SingleUse = *p.SingleUse
		if *p.SingleUse {
			l.MaxDownloads = 1
		}
	}
	if p.AutoAccept != nil {
		l.AutoAccept = *p.AutoAccept
	}
	return *l, true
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
		Mode:               l.Mode,
		Name:               l.Name,
		IsDirectory:        l.IsDirectory,
		Size:               l.Size,
		Items:              l.Items(),
		IsBundle:           false,
		RequiresPIN:        l.RequiresPIN,
		RequirePIN:         l.RequiresPIN,
		Verified:           !l.RequiresPIN,
		AutoAccept:         l.AutoAccept,
		SingleUse:          l.SingleUse,
		MaxDownloads:       l.MaxDownloads,
		DownloadCount:      l.DownloadCount,
		RemainingDownloads: rem,
		ExpiresIn:          l.ExpiresIn,
		ExpiresAt:          l.ExpiresAt,
		Expired:            expired,
		Exhausted:          exhausted,
		Revoked:            l.Revoked,
	}, nil
}

func (s *Store) GetLinkByToken(token string) (Link, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byToken[token]
	if !ok {
		return Link{}, false
	}
	return *l, true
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

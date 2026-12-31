package share

import (
	"cmp"
	"container/list"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"path"
	"slices"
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

	MaxBundleItems      = 500
	MaxPendingPerLink   = 50
	MaxShareUploadFiles = 200
	PendingRequestTTL   = 2 * time.Minute
	ApprovalGrantTTL    = 5 * time.Minute
	MaxSSEPerToken      = 20
	MaxSSEPerIP         = 15
	MaxSSETotal         = 200
)

var (
	abenc2Magic = []byte("ABENC2")

	ErrNotFound         = errors.New("share link not found")
	ErrExpired          = errors.New("share link expired")
	ErrExhausted        = errors.New("share link download limit reached")
	ErrRevoked          = errors.New("share link revoked")
	ErrBadPIN           = errors.New("incorrect share PIN")
	ErrInvalidPIN       = errors.New("PIN must be exactly 4 digits")
	ErrInvalidPath      = errors.New("target path is required")
	ErrNotAbenc         = errors.New("only encrypted .abenc files have an encrypted header")
	ErrNotAbenc2        = errors.New("file is not an ABENC2 encrypted payload")
	ErrCorruptHdr       = errors.New("invalid or truncated ABENC2 header")
	ErrIsDir            = errors.New("folders do not have an encrypted header")
	ErrWrongMode        = errors.New("share link mode does not support this operation")
	ErrRequestNotFound  = errors.New("access request not found")
	ErrRequestExpired   = errors.New("access request has expired")
	ErrInvalidDecision  = errors.New("decision must be accept or decline")
	ErrTooManyRequests  = errors.New("too many pending approval requests for this share link")
	ErrTooManySSE       = errors.New("too many active status connections")
	ErrApprovalRequired = errors.New("host approval required")
	ErrApprovalUsed     = errors.New("upload approval token has already been used")
	ErrManifestInvalid  = errors.New("invalid upload approval manifest")
	ErrManifestMismatch = errors.New("uploaded files do not match the approved manifest")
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
	ID                 string `json:"id"`
	Token              string `json:"token"`
	SharePath          string `json:"sharePath"`
	Mode               string `json:"mode"`
	Path               string `json:"path"`
	items              []LinkItem
	IsBundle           bool   `json:"isBundle"`
	DropFolder         string `json:"dropFolder,omitempty"`
	Name               string `json:"name"`
	IsDirectory        bool   `json:"isDirectory"`
	Size               int64  `json:"size"`
	FileCount          *int   `json:"fileCount"`
	RequiresPIN        bool   `json:"requiresPin"`
	RequirePIN         bool   `json:"requirePin"`
	pin                string
	PINVersion         int    `json:"pinVersion,omitempty"`
	MaxDownloads       int    `json:"maxDownloads"`
	DownloadCount      int    `json:"downloadCount"`
	CompletedDownloads int    `json:"completedDownloads"`
	ActiveDownloads    int    `json:"activeDownloads"`
	UploadCount        int    `json:"uploadCount"`
	SingleUse          bool   `json:"singleUse"`
	Ephemeral          bool   `json:"ephemeral"`
	AutoAccept         bool   `json:"autoAccept"`
	ExpiresIn          string `json:"expiresIn"`
	ExpiresAt          int64  `json:"expiresAt"`
	Revoked            bool   `json:"revoked"`
	CreatedAt          int64  `json:"createdAt"`
	purgeRequested     bool
	purged             bool
}

// PersistedLink is the JSON representation written to state.json (with 0600 permissions)
// so PINs, items, drop folders, and counters survive server restarts.
type PersistedLink struct {
	ID                 string     `json:"id"`
	Token              string     `json:"token"`
	SharePath          string     `json:"sharePath"`
	Mode               string     `json:"mode"`
	Path               string     `json:"path"`
	Items              []LinkItem `json:"items,omitempty"`
	IsBundle           bool       `json:"isBundle"`
	DropFolder         string     `json:"dropFolder,omitempty"`
	Name               string     `json:"name"`
	IsDirectory        bool       `json:"isDirectory"`
	Size               int64      `json:"size"`
	FileCount          *int       `json:"fileCount,omitempty"`
	RequiresPIN        bool       `json:"requiresPin"`
	PIN                string     `json:"pin,omitempty"`
	PINVersion         int        `json:"pinVersion,omitempty"`
	MaxDownloads       int        `json:"maxDownloads"`
	DownloadCount      int        `json:"downloadCount"`
	CompletedDownloads int        `json:"completedDownloads,omitempty"`
	UploadCount        int        `json:"uploadCount"`
	SingleUse          bool       `json:"singleUse"`
	Ephemeral          bool       `json:"ephemeral,omitempty"`
	AutoAccept         bool       `json:"autoAccept"`
	ExpiresIn          string     `json:"expiresIn"`
	ExpiresAt          int64      `json:"expiresAt"`
	Revoked            bool       `json:"revoked"`
	CreatedAt          int64      `json:"createdAt"`
}

func (l Link) HostPIN() *string {
	if !l.RequiresPIN || l.pin == "" {
		return nil
	}
	v := l.pin
	return &v
}

func (l Link) DropFolderPtr() *string {
	if l.DropFolder == "" {
		return nil
	}
	v := l.DropFolder
	return &v
}

func (l Link) Items() []LinkItem {
	if l.Mode == "receive" {
		return []LinkItem{}
	}
	if len(l.items) > 0 {
		out := make([]LinkItem, len(l.items))
		copy(out, l.items)
		return out
	}
	if l.Path == "" {
		return []LinkItem{}
	}
	return []LinkItem{{
		Index:       0,
		RelPath:     l.Path,
		Name:        l.Name,
		IsDirectory: l.IsDirectory,
		Size:        l.Size,
		FileCount:   copyIntPtr(l.FileCount),
	}}
}

func (l Link) IsExhausted() bool {
	if l.MaxDownloads <= 0 {
		return false
	}
	if l.Mode == "receive" {
		return l.UploadCount >= l.MaxDownloads
	}
	return l.DownloadCount >= l.MaxDownloads
}

// IsCompletedExhausted reports whether all allowed downloads (or uploads for receive links)
// have actually completed. Used to gate exhausted SSE events and ephemeral vault purges.
func (l Link) IsCompletedExhausted() bool {
	if l.MaxDownloads <= 0 {
		return false
	}
	if l.Mode == "receive" {
		return l.UploadCount >= l.MaxDownloads
	}
	return l.CompletedDownloads >= l.MaxDownloads
}

func (l Link) clone() Link {
	cp := l
	if len(l.items) > 0 {
		cp.items = make([]LinkItem, len(l.items))
		for i, it := range l.items {
			it.FileCount = copyIntPtr(it.FileCount)
			cp.items[i] = it
		}
	}
	cp.FileCount = copyIntPtr(l.FileCount)
	return cp
}

type PublicMeta struct {
	Token              string     `json:"token"`
	Mode               string     `json:"mode"`
	Name               string     `json:"name"`
	IsDirectory        bool       `json:"isDirectory"`
	Size               int64      `json:"size"`
	FileCount          *int       `json:"fileCount"`
	Items              []LinkItem `json:"items"`
	IsBundle           bool       `json:"isBundle"`
	RequiresPIN        bool       `json:"requiresPin"`
	RequirePIN         bool       `json:"requirePin"`
	Verified           bool       `json:"verified"`
	AutoAccept         bool       `json:"autoAccept"`
	SingleUse          bool       `json:"singleUse"`
	MaxDownloads       any        `json:"maxDownloads"`
	DownloadCount      int        `json:"downloadCount"`
	UploadCount        int        `json:"uploadCount"`
	RemainingDownloads int        `json:"remainingDownloads"`
	ExpiresIn          string     `json:"expiresIn"`
	ExpiresAt          int64      `json:"expiresAt"`
	Expired            bool       `json:"expired"`
	Exhausted          bool       `json:"exhausted"`
	Revoked            bool       `json:"revoked"`
	HTTPSPort          *int       `json:"httpsPort"`
}

type CreateOptions struct {
	Mode           string
	Items          []LinkItem
	Name           string
	PIN            string
	RequirePIN     bool
	MaxDownloads   int
	SingleUse      bool
	Ephemeral      bool
	AutoAccept     bool
	ExpiresIn      string
	ExpiresMinutes int
}

type UpdateParams struct {
	Revoked           *bool
	ExpiresIn         *string
	RequirePIN        *bool
	PIN               *string
	RegeneratePIN     bool
	MaxDownloads      *int
	ClearMaxDownloads bool
	SingleUse         *bool
	AutoAccept        *bool
}

type UpdateResult struct {
	Link                Link
	PINChanged          bool
	ExpiryChanged       bool
	SingleUseChanged    bool
	MaxDownloadsChanged bool
	AutoAcceptChanged   bool
	RevokedChanged      bool
}

type downloadLease struct {
	linkID string
	ip     string
	grant  *RangeGrant
	fifoEl *list.Element
}

// DownloadLeaseHandle identifies an in-flight download slot or range reservation
// that must be settled via FinishDownloadWithLease when the HTTP response ends.
type DownloadLeaseHandle struct {
	LinkID        string
	ClientIP      string
	ReservationID uint64
	IsRange       bool
	lease         *downloadLease
}

// FinishDownloadResult describes the post-settlement state of a share link download.
type FinishDownloadResult struct {
	Link               Link
	DownloadCompleted  bool
	HasActiveLeases    bool
	CompletedExhausted bool
}

type Store struct {
	approvalSecret []byte

	mu                sync.Mutex
	byID              map[string]*Link
	byToken           map[string]*Link
	requestsByLink    map[string]map[string]*accessRequest
	leasesByLink      map[string]map[string]*downloadLease
	leaseOrder        *list.List
	activeLeaseCount  int
	nextReservationID uint64
	nowFunc           func() time.Time

	sseMu         sync.Mutex
	sseByLink     map[string]map[*sseSub]struct{}
	sseCountByIP  map[string]int
	sseTotalCount int
}

func New() *Store {
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	return &Store{
		approvalSecret: secret,
		byID:           make(map[string]*Link),
		byToken:        make(map[string]*Link),
		requestsByLink: make(map[string]map[string]*accessRequest),
		leasesByLink:   make(map[string]map[string]*downloadLease),
		leaseOrder:     list.New(),
		nowFunc:        time.Now,
		sseByLink:      make(map[string]map[*sseSub]struct{}),
		sseCountByIP:   make(map[string]int),
	}
}

func (s *Store) nowMillis() int64 {
	if s.nowFunc != nil {
		return s.nowFunc().UnixMilli()
	}
	return time.Now().UnixMilli()
}

func normalizeLeaseIP(ip string) string {
	n := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(ip)), "::ffff:")
	if n == "" {
		return "anon"
	}
	return n
}

func (s *Store) deleteLeaseLocked(lease *downloadLease, refund bool) {
	if lease == nil {
		return
	}
	if linkLeases, ok := s.leasesByLink[lease.linkID]; ok {
		if cur, exists := linkLeases[lease.ip]; exists && cur == lease {
			delete(linkLeases, lease.ip)
			s.activeLeaseCount--
			if len(linkLeases) == 0 {
				delete(s.leasesByLink, lease.linkID)
			}
		}
	}
	if lease.fifoEl != nil {
		s.leaseOrder.Remove(lease.fifoEl)
		lease.fifoEl = nil
	}
	if refund && lease.grant != nil && !lease.grant.completed {
		if l, ok := s.byID[lease.linkID]; ok && l.DownloadCount > l.CompletedDownloads {
			l.DownloadCount--
		}
	}
}

func (s *Store) clearLeasesForLinkLocked(linkID string) {
	linkLeases, ok := s.leasesByLink[linkID]
	if !ok {
		return
	}
	for _, lease := range linkLeases {
		if lease.fifoEl != nil {
			s.leaseOrder.Remove(lease.fifoEl)
			lease.fifoEl = nil
		}
		s.activeLeaseCount--
	}
	delete(s.leasesByLink, linkID)
}

func (s *Store) pruneExpiredLeasesForLinkLocked(linkID string, now int64) int {
	linkLeases, ok := s.leasesByLink[linkID]
	if !ok {
		return 0
	}
	pruned := 0
	for _, lease := range linkLeases {
		if lease.grant.expiresAt <= now {
			s.deleteLeaseLocked(lease, true)
			pruned++
		}
	}
	return pruned
}

func (s *Store) hasActiveLeaseLocked(linkID string, now int64) bool {
	s.pruneExpiredLeasesForLinkLocked(linkID, now)
	linkLeases, ok := s.leasesByLink[linkID]
	return ok && len(linkLeases) > 0
}

func (s *Store) hasActiveLeaseForIPLocked(linkID, ip string, now int64) bool {
	s.pruneExpiredLeasesForLinkLocked(linkID, now)
	linkLeases, ok := s.leasesByLink[linkID]
	if !ok {
		return false
	}
	_, exists := linkLeases[normalizeLeaseIP(ip)]
	return exists
}

func (s *Store) evictLeasesForCapacityLocked(now int64) {
	for el := s.leaseOrder.Front(); el != nil; {
		next := el.Next()
		lease := el.Value.(*downloadLease)
		if lease.grant.expiresAt <= now {
			s.deleteLeaseLocked(lease, true)
			el = next
			continue
		}
		break
	}
	for s.activeLeaseCount >= MaxActiveDownloadLeases && s.leaseOrder.Len() > 0 {
		el := s.leaseOrder.Front()
		lease := el.Value.(*downloadLease)
		s.deleteLeaseLocked(lease, false)
	}
}

func (s *Store) setLeaseLocked(linkID, ip string, grant *RangeGrant, now int64) *downloadLease {
	normIP := normalizeLeaseIP(ip)
	linkLeases := s.leasesByLink[linkID]
	if linkLeases != nil {
		if existing, ok := linkLeases[normIP]; ok {
			if existing.fifoEl != nil {
				s.leaseOrder.Remove(existing.fifoEl)
				existing.fifoEl = nil
			}
			nextLease := &downloadLease{
				linkID: linkID,
				ip:     normIP,
				grant:  grant,
			}
			nextLease.fifoEl = s.leaseOrder.PushBack(nextLease)
			linkLeases[normIP] = nextLease
			return nextLease
		}
	}

	if s.activeLeaseCount >= MaxActiveDownloadLeases {
		s.evictLeasesForCapacityLocked(now)
		linkLeases = s.leasesByLink[linkID]
	}
	if linkLeases == nil {
		linkLeases = make(map[string]*downloadLease)
		s.leasesByLink[linkID] = linkLeases
	}
	nextLease := &downloadLease{
		linkID: linkID,
		ip:     normIP,
		grant:  grant,
	}
	nextLease.fifoEl = s.leaseOrder.PushBack(nextLease)
	linkLeases[normIP] = nextLease
	s.activeLeaseCount++
	return nextLease
}

// PruneExpiredLeases removes all expired download leases across all links and refunds
// their uncompleted downloadCount slots.
func (s *Store) PruneExpiredLeases() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.nowMillis()
	pruned := 0
	for el := s.leaseOrder.Front(); el != nil; {
		next := el.Next()
		lease := el.Value.(*downloadLease)
		if lease.grant.expiresAt <= now {
			s.deleteLeaseLocked(lease, true)
			pruned++
			el = next
			continue
		}
		break
	}
	return pruned
}

func NormalizeCanonicalRelPath(relPath string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
	normalized = strings.Trim(normalized, "/")
	return normalized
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
	case "3d":
		return "3d", 4320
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

func isValidFourDigitPIN(pin string) bool {
	if len(pin) != 4 {
		return false
	}
	for i := 0; i < 4; i++ {
		if pin[i] < '0' || pin[i] > '9' {
			return false
		}
	}
	return true
}

func generateFourDigitPIN() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%04d", binary.BigEndian.Uint32(b[:])%10000)
}

func (s *Store) CreateFromOptions(opts CreateOptions) (*Link, error) {
	mode := "send"
	if strings.EqualFold(strings.TrimSpace(opts.Mode), "receive") {
		mode = "receive"
	}

	requirePIN := opts.RequirePIN
	pin := strings.TrimSpace(opts.PIN)
	if requirePIN {
		if pin != "" {
			if !isValidFourDigitPIN(pin) {
				return nil, ErrInvalidPIN
			}
		} else {
			pin = generateFourDigitPIN()
		}
	} else {
		pin = ""
	}

	maxDownloads := opts.MaxDownloads
	singleUse := opts.SingleUse
	if singleUse {
		maxDownloads = 1
	}
	if maxDownloads < 0 {
		maxDownloads = 0
	}
	if maxDownloads == 1 {
		singleUse = true
	}

	var normalizedItems []LinkItem
	if mode == "send" {
		seen := make(map[string]struct{}, len(opts.Items))
		for _, raw := range opts.Items {
			canon := NormalizeCanonicalRelPath(raw.RelPath)
			if canon == "" {
				continue
			}
			if _, dup := seen[canon]; dup {
				continue
			}
			seen[canon] = struct{}{}
			itemName := strings.TrimSpace(raw.Name)
			if itemName == "" {
				itemName = path.Base(canon)
			}
			var fc *int
			if raw.IsDirectory {
				v := 0
				if raw.FileCount != nil {
					v = *raw.FileCount
				}
				fc = &v
			}
			normalizedItems = append(normalizedItems, LinkItem{
				Index:       len(normalizedItems),
				RelPath:     canon,
				Name:        itemName,
				IsDirectory: raw.IsDirectory,
				Size:        raw.Size,
				FileCount:   fc,
			})
		}
		if len(normalizedItems) == 0 {
			return nil, ErrInvalidPath
		}
	} else {
		normalizedItems = []LinkItem{}
	}

	now := time.Now().UnixMilli()
	expLabel, mins := ParseExpiresIn(opts.ExpiresIn, opts.ExpiresMinutes)
	var exp int64
	if mins > 0 {
		exp = now + int64(mins)*60*1000
	}

	id := randomHex("shr_", 6)
	tok := randomHex("", 12)

	isBundle := mode == "send" && len(normalizedItems) > 1
	var primaryPath string
	var isDir bool
	var totalSize int64
	var fileCount *int
	dropFolder := ""
	name := strings.TrimSpace(opts.Name)

	if mode == "receive" {
		dropFolder = "Guest_Drop_" + id
		if name == "" {
			name = "Guest Dropbox"
		}
		if len(name) > 80 {
			name = name[:80]
		}
	} else {
		primary := normalizedItems[0]
		primaryPath = primary.RelPath
		isDir = !isBundle && primary.IsDirectory
		totalFiles := 0
		for _, it := range normalizedItems {
			totalSize += it.Size
			if it.IsDirectory {
				if it.FileCount != nil {
					totalFiles += *it.FileCount
				}
			} else {
				totalFiles++
			}
		}
		if isBundle {
			fileCount = &totalFiles
		} else if primary.IsDirectory {
			fileCount = copyIntPtr(primary.FileCount)
		}
		if name == "" {
			if isBundle {
				name = fmt.Sprintf("%d selected files", len(normalizedItems))
			} else {
				name = primary.Name
			}
		}
	}

	l := &Link{
		ID:           id,
		Token:        tok,
		SharePath:    "/share/" + tok,
		Mode:         mode,
		Path:         primaryPath,
		items:        normalizedItems,
		IsBundle:     isBundle,
		DropFolder:   dropFolder,
		Name:         name,
		IsDirectory:  isDir,
		Size:         totalSize,
		FileCount:    fileCount,
		RequiresPIN:  requirePIN,
		RequirePIN:   requirePIN,
		pin:          pin,
		PINVersion:   1,
		MaxDownloads: maxDownloads,
		SingleUse:    singleUse,
		Ephemeral:    mode == "send" && opts.Ephemeral,
		AutoAccept:   opts.AutoAccept,
		ExpiresIn:    expLabel,
		ExpiresAt:    exp,
		CreatedAt:    now,
	}

	s.mu.Lock()
	s.byID[id] = l
	s.byToken[tok] = l
	cp := l.clone()
	s.mu.Unlock()
	return &cp, nil
}

func (s *Store) UpdateWithMeta(id string, p UpdateParams) (UpdateResult, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok {
		return UpdateResult{}, false
	}
	res := UpdateResult{}
	now := time.Now().UnixMilli()

	if p.Revoked != nil && *p.Revoked && !l.Revoked {
		l.Revoked = true
		res.RevokedChanged = true
	}
	if p.ExpiresIn != nil {
		label, mins := ParseExpiresIn(*p.ExpiresIn, 0)
		l.ExpiresIn = label
		if mins > 0 {
			l.ExpiresAt = now + int64(mins)*60*1000
		} else {
			l.ExpiresAt = 0
		}
		res.ExpiryChanged = true
	}
	if p.RequirePIN != nil {
		nextReq := *p.RequirePIN
		if nextReq {
			customPIN := ""
			if p.PIN != nil {
				customPIN = strings.TrimSpace(*p.PIN)
			}
			if customPIN != "" && isValidFourDigitPIN(customPIN) {
				if l.pin != customPIN || !l.RequiresPIN {
					l.pin = customPIN
					res.PINChanged = true
				}
			} else if p.RegeneratePIN || l.pin == "" {
				l.pin = generateFourDigitPIN()
				res.PINChanged = true
			}
			if !l.RequiresPIN {
				res.PINChanged = true
			}
			l.RequiresPIN = true
			l.RequirePIN = true
		} else {
			if l.RequiresPIN || l.pin != "" {
				res.PINChanged = true
			}
			l.RequiresPIN = false
			l.RequirePIN = false
			l.pin = ""
		}
	} else if p.RegeneratePIN && l.RequiresPIN {
		l.pin = generateFourDigitPIN()
		res.PINChanged = true
	}
	if res.PINChanged {
		l.PINVersion++
	}
	if p.ClearMaxDownloads || p.MaxDownloads != nil {
		nextMax := 0
		if !p.ClearMaxDownloads && p.MaxDownloads != nil {
			nextMax = *p.MaxDownloads
			if nextMax < 0 {
				nextMax = 0
			}
		}
		if l.MaxDownloads != nextMax {
			l.MaxDownloads = nextMax
			res.MaxDownloadsChanged = true
		}
		nextSingle := nextMax == 1
		if l.SingleUse != nextSingle {
			l.SingleUse = nextSingle
			res.SingleUseChanged = true
		}
	}
	if p.SingleUse != nil {
		if l.SingleUse != *p.SingleUse {
			l.SingleUse = *p.SingleUse
			res.SingleUseChanged = true
		}
		if *p.SingleUse && l.MaxDownloads != 1 {
			l.MaxDownloads = 1
			res.MaxDownloadsChanged = true
		} else if !*p.SingleUse && !p.ClearMaxDownloads && p.MaxDownloads == nil && l.MaxDownloads == 1 {
			l.MaxDownloads = 0
			res.MaxDownloadsChanged = true
		}
	}
	if p.AutoAccept != nil {
		if l.AutoAccept != *p.AutoAccept {
			l.AutoAccept = *p.AutoAccept
			res.AutoAcceptChanged = true
		}
		if *p.AutoAccept {
			s.approveAllPendingLocked(l, now)
		}
	}

	res.Link = l.clone()
	return res, true
}

// ListFiltered returns active (non-revoked, non-expired, non-exhausted) links matching
// optional mode ("send"|"receive") and canonical relPath filters, sorted newest-first.
func (s *Store) ListFiltered(mode, relPath string) []Link {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.nowMillis()
	filterMode := strings.ToLower(strings.TrimSpace(mode))
	if filterMode != "send" && filterMode != "receive" {
		filterMode = ""
	}
	filterPath := NormalizeCanonicalRelPath(relPath)

	out := make([]Link, 0, len(s.byID))
	for _, l := range s.byID {
		s.pruneExpiredLeasesForLinkLocked(l.ID, now)
		if l.Revoked {
			continue
		}
		if l.ExpiresAt > 0 && now > l.ExpiresAt {
			continue
		}
		if l.IsExhausted() {
			continue
		}
		if filterMode != "" && l.Mode != filterMode {
			continue
		}
		if filterPath != "" {
			if l.IsBundle || l.Mode == "receive" || NormalizeCanonicalRelPath(l.Path) != filterPath {
				continue
			}
		}
		out = append(out, l.clone())
	}
	slices.SortFunc(out, func(a, b Link) int {
		return cmp.Compare(b.CreatedAt, a.CreatedAt)
	})
	return out
}

func (s *Store) GetByID(id string) (Link, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok {
		return Link{}, false
	}
	s.pruneExpiredLeasesForLinkLocked(id, s.nowMillis())
	return l.clone(), true
}

func (s *Store) Delete(id string) (Link, bool) {
	s.mu.Lock()
	l, ok := s.byID[id]
	if !ok {
		s.mu.Unlock()
		return Link{}, false
	}
	s.clearLeasesForLinkLocked(id)
	if l.Ephemeral && l.Mode == "send" && l.ActiveDownloads > 0 {
		l.Revoked = true
		l.purgeRequested = true
		cp := l.clone()
		s.mu.Unlock()
		s.NotifySSE(id, map[string]any{"status": "revoked", "mode": cp.Mode}, true)
		return cp, true
	}
	cp := l.clone()
	delete(s.byID, id)
	delete(s.byToken, l.Token)
	delete(s.requestsByLink, id)
	s.mu.Unlock()
	s.NotifySSE(id, map[string]any{"status": "revoked", "mode": cp.Mode}, true)
	return cp, true
}

// BeginDownload increments the active download stream count for linkID.
func (s *Store) BeginDownload(id string) (Link, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok {
		return Link{}, false
	}
	l.ActiveDownloads++
	return l.clone(), true
}

// FinishDownload decrements the active download stream count for linkID and
// increments CompletedDownloads when completed is true.
func (s *Store) FinishDownload(id string, completed bool) (Link, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok {
		return Link{}, false
	}
	if l.ActiveDownloads > 0 {
		l.ActiveDownloads--
	}
	if completed {
		if l.DownloadCount > l.CompletedDownloads || l.DownloadCount == 0 {
			l.CompletedDownloads++
		}
	}
	return l.clone(), true
}

// FinishDownloadWithLease settles an active download started via ConsumeDownloadWithRange.
// For ranged downloads, it commits or releases the in-flight range reservation and increments
// CompletedDownloads only when committed intervals cover [0, fileSize-1].
// For aborted non-ranged transfers or empty aborted range leases, it refunds DownloadCount.
func (s *Store) FinishDownloadWithLease(handle DownloadLeaseHandle, streamCompleted, servedFullFile bool) (FinishDownloadResult, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[handle.LinkID]
	if !ok {
		return FinishDownloadResult{}, false
	}
	now := s.nowMillis()
	if l.ActiveDownloads > 0 {
		l.ActiveDownloads--
	}

	downloadCompleted := false
	if handle.IsRange && handle.lease != nil && handle.lease.grant != nil {
		g := handle.lease.grant
		if streamCompleted {
			if servedFullFile && g.fileSize > 0 {
				g.ReleaseInFlight(handle.ReservationID)
				g.committedRanges = []rangeInterval{{0, g.fileSize - 1}}
			} else {
				g.CommitInFlight(handle.ReservationID, DefaultMaxCommittedRanges)
			}
			g.expiresAt = now + ShareDownloadLeaseTTL.Milliseconds()
			if handle.lease.fifoEl != nil {
				s.leaseOrder.MoveToBack(handle.lease.fifoEl)
			}
			if g.IsFullFileCovered() {
				g.completed = true
				s.deleteLeaseLocked(handle.lease, false)
				if l.DownloadCount > l.CompletedDownloads || l.DownloadCount == 0 {
					l.CompletedDownloads++
				}
				downloadCompleted = true
			}
		} else {
			g.ReleaseInFlight(handle.ReservationID)
			if g.IsEmpty() {
				s.deleteLeaseLocked(handle.lease, true)
			}
		}
	} else {
		if streamCompleted {
			if l.DownloadCount > l.CompletedDownloads || l.DownloadCount == 0 {
				l.CompletedDownloads++
			}
			downloadCompleted = true
		} else if l.DownloadCount > l.CompletedDownloads {
			l.DownloadCount--
		}
	}

	hasLeases := s.hasActiveLeaseLocked(l.ID, now)
	return FinishDownloadResult{
		Link:               l.clone(),
		DownloadCompleted:  downloadCompleted,
		HasActiveLeases:    hasLeases,
		CompletedExhausted: l.IsCompletedExhausted(),
	}, true
}

// RequestPurge marks an ephemeral send link as pending purge.
func (s *Store) RequestPurge(id string) (Link, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok || !l.Ephemeral || l.Mode != "send" || l.purged {
		return Link{}, false
	}
	l.purgeRequested = true
	return l.clone(), true
}

// TryClaimPurge atomically claims ephemeral purge once active download streams and active leases reach zero.
// If the link was revoked while a download was active, it is also removed from the store.
func (s *Store) TryClaimPurge(id string) (Link, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok || !l.Ephemeral || l.Mode != "send" || l.purged || l.ActiveDownloads > 0 {
		return Link{}, false
	}
	now := s.nowMillis()
	if s.hasActiveLeaseLocked(id, now) {
		return Link{}, false
	}
	l.purged = true
	l.purgeRequested = false
	cp := l.clone()
	if l.Revoked {
		s.clearLeasesForLinkLocked(id)
		delete(s.byID, id)
		delete(s.byToken, l.Token)
		delete(s.requestsByLink, id)
	}
	return cp, true
}

// ShouldPurgeOnFinish reports whether an ephemeral link is ready to purge after a download finishes.
func (s *Store) ShouldPurgeOnFinish(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[id]
	if !ok || !l.Ephemeral || l.Mode != "send" || l.purged || l.ActiveDownloads > 0 {
		return false
	}
	now := s.nowMillis()
	if s.hasActiveLeaseLocked(id, now) {
		return false
	}
	expired := l.ExpiresAt > 0 && now >= l.ExpiresAt
	return l.purgeRequested || l.Revoked || l.IsCompletedExhausted() || expired
}

// ListEphemeralLinks returns all unpurged ephemeral send links currently in the store.
func (s *Store) ListEphemeralLinks() []Link {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Link, 0)
	for _, l := range s.byID {
		if l.Ephemeral && l.Mode == "send" && !l.purged {
			out = append(out, l.clone())
		}
	}
	return out
}

func sharePathsOverlap(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

// IsPathReferencedByOtherActiveLink reports whether any other active send share link
// references relPath (or an ancestor/descendant of relPath).
func (s *Store) IsPathReferencedByOtherActiveLink(excludeLinkID, relPath string) bool {
	target := NormalizeCanonicalRelPath(relPath)
	if target == "" {
		return false
	}
	now := s.nowMillis()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, other := range s.byID {
		if other.ID == excludeLinkID || other.Mode == "receive" || other.Revoked {
			continue
		}
		if other.ExpiresAt > 0 && now > other.ExpiresAt {
			continue
		}
		if other.IsCompletedExhausted() && other.ActiveDownloads == 0 && !s.hasActiveLeaseLocked(other.ID, now) {
			continue
		}
		for _, item := range other.Items() {
			if sharePathsOverlap(target, NormalizeCanonicalRelPath(item.RelPath)) {
				return true
			}
		}
	}
	return false
}

func (s *Store) Meta(token string) (PublicMeta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byToken[token]
	if !ok {
		return PublicMeta{}, ErrNotFound
	}
	now := s.nowMillis()
	s.pruneExpiredLeasesForLinkLocked(l.ID, now)
	expired := l.ExpiresAt > 0 && now > l.ExpiresAt
	exhausted := l.IsExhausted()
	rem := 0
	var maxDL any
	if l.MaxDownloads > 0 {
		maxDL = l.MaxDownloads
		used := l.DownloadCount
		if l.Mode == "receive" {
			used = l.UploadCount
		}
		if l.MaxDownloads > used {
			rem = l.MaxDownloads - used
		}
	}
	return PublicMeta{
		Token:              l.Token,
		Mode:               l.Mode,
		Name:               l.Name,
		IsDirectory:        l.IsDirectory,
		Size:               l.Size,
		FileCount:          copyIntPtr(l.FileCount),
		Items:              l.Items(),
		IsBundle:           l.IsBundle,
		RequiresPIN:        l.RequiresPIN,
		RequirePIN:         l.RequiresPIN,
		Verified:           !l.RequiresPIN,
		AutoAccept:         l.AutoAccept,
		SingleUse:          l.SingleUse,
		MaxDownloads:       maxDL,
		DownloadCount:      l.DownloadCount,
		UploadCount:        l.UploadCount,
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
	return l.clone(), true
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
	return l.clone(), nil
}

// ValidateActive ensures the link exists and is usable without consuming quota.
func (s *Store) ValidateActive(token string) (Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveWithLeaseLocked(token, "")
	if err != nil {
		return Link{}, err
	}
	return l.clone(), nil
}

// ValidateActiveWithLease ensures the link exists and is usable, allowing an exhausted
// send link when clientIP holds an active non-expired byte-range lease.
func (s *Store) ValidateActiveWithLease(token, clientIP string) (Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveWithLeaseLocked(token, clientIP)
	if err != nil {
		return Link{}, err
	}
	return l.clone(), nil
}

// ConsumeDownload atomically validates and increments downloadCount.
func (s *Store) ConsumeDownload(token string) (Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveWithLeaseLocked(token, "")
	if err != nil {
		return Link{}, err
	}
	if l.Mode == "receive" {
		return Link{}, ErrWrongMode
	}
	l.DownloadCount++
	return l.clone(), nil
}

// ConsumeDownloadWithRange atomically validates the link, reserves a byte range in-flight
// (grouping non-overlapping Range requests per link + clientIP into one download lease),
// and increments ActiveDownloads.
func (s *Store) ConsumeDownloadWithRange(token, clientIP string, br *ByteRange) (Link, DownloadLeaseHandle, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.nowMillis()

	l, ok := s.byToken[token]
	if !ok {
		return Link{}, DownloadLeaseHandle{}, ErrNotFound
	}
	if l.Revoked {
		return Link{}, DownloadLeaseHandle{}, ErrRevoked
	}
	if l.ExpiresAt > 0 && now > l.ExpiresAt {
		return Link{}, DownloadLeaseHandle{}, ErrExpired
	}
	if l.Mode == "receive" {
		return Link{}, DownloadLeaseHandle{}, ErrWrongMode
	}

	s.pruneExpiredLeasesForLinkLocked(l.ID, now)
	normIP := normalizeLeaseIP(clientIP)

	if br != nil {
		if linkLeases, ok := s.leasesByLink[l.ID]; ok {
			if existing, exists := linkLeases[normIP]; exists {
				s.nextReservationID++
				resID := s.nextReservationID
				okRes, reason := existing.grant.ReserveInFlight(resID, br.Start, br.End, DefaultMaxCommittedRanges, DefaultMaxInFlightRanges)
				if okRes {
					if existing.grant.fileSize <= 0 && br.FileSize > 0 {
						existing.grant.fileSize = br.FileSize
					}
					existing.grant.expiresAt = now + ShareDownloadLeaseTTL.Milliseconds()
					if existing.fifoEl != nil {
						s.leaseOrder.MoveToBack(existing.fifoEl)
					}
					l.ActiveDownloads++
					return l.clone(), DownloadLeaseHandle{
						LinkID:        l.ID,
						ClientIP:      normIP,
						ReservationID: resID,
						IsRange:       true,
						lease:         existing,
					}, nil
				}
				if reason != rangeReasonOverlap {
					return Link{}, DownloadLeaseHandle{}, ErrExhausted
				}
			}
		}

		if l.IsExhausted() {
			return Link{}, DownloadLeaseHandle{}, ErrExhausted
		}

		nextGrant := newRangeGrant(now+ShareDownloadLeaseTTL.Milliseconds(), br.FileSize)
		s.nextReservationID++
		resID := s.nextReservationID
		if okRes, _ := nextGrant.ReserveInFlight(resID, br.Start, br.End, DefaultMaxCommittedRanges, DefaultMaxInFlightRanges); !okRes {
			return Link{}, DownloadLeaseHandle{}, ErrExhausted
		}
		l.DownloadCount++
		l.ActiveDownloads++
		lease := s.setLeaseLocked(l.ID, normIP, nextGrant, now)
		return l.clone(), DownloadLeaseHandle{
			LinkID:        l.ID,
			ClientIP:      normIP,
			ReservationID: resID,
			IsRange:       true,
			lease:         lease,
		}, nil
	}

	if l.IsExhausted() {
		return Link{}, DownloadLeaseHandle{}, ErrExhausted
	}
	l.DownloadCount++
	l.ActiveDownloads++
	return l.clone(), DownloadLeaseHandle{
		LinkID:   l.ID,
		ClientIP: normIP,
		IsRange:  false,
	}, nil
}

// ConsumeUpload atomically validates and increments uploadCount for a receive link.
func (s *Store) ConsumeUpload(token string) (Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveWithLeaseLocked(token, "")
	if err != nil {
		return Link{}, err
	}
	if l.Mode != "receive" {
		return Link{}, ErrWrongMode
	}
	l.UploadCount++
	return l.clone(), nil
}

func (s *Store) validateActiveLocked(token string) (*Link, error) {
	return s.validateActiveWithLeaseLocked(token, "")
}

func (s *Store) validateActiveWithLeaseLocked(token, leaseClientIP string) (*Link, error) {
	l, ok := s.byToken[token]
	if !ok {
		return nil, ErrNotFound
	}
	if l.Revoked {
		return nil, ErrRevoked
	}
	now := s.nowMillis()
	if l.ExpiresAt > 0 && now > l.ExpiresAt {
		return nil, ErrExpired
	}
	s.pruneExpiredLeasesForLinkLocked(l.ID, now)
	if l.IsExhausted() {
		if l.Mode != "receive" && leaseClientIP != "" && s.hasActiveLeaseForIPLocked(l.ID, leaseClientIP, now) {
			return l, nil
		}
		return nil, ErrExhausted
	}
	return l, nil
}

// Snapshot returns all links in a serializable format including PINs for state.json persistence.
func (s *Store) Snapshot() []PersistedLink {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]PersistedLink, 0, len(s.byID))
	for _, l := range s.byID {
		out = append(out, PersistedLink{
			ID:                 l.ID,
			Token:              l.Token,
			SharePath:          l.SharePath,
			Mode:               l.Mode,
			Path:               l.Path,
			Items:              l.Items(),
			IsBundle:           l.IsBundle,
			DropFolder:         l.DropFolder,
			Name:               l.Name,
			IsDirectory:        l.IsDirectory,
			Size:               l.Size,
			FileCount:          copyIntPtr(l.FileCount),
			RequiresPIN:        l.RequiresPIN,
			PIN:                l.pin,
			PINVersion:         l.PINVersion,
			MaxDownloads:       l.MaxDownloads,
			DownloadCount:      l.DownloadCount,
			CompletedDownloads: l.CompletedDownloads,
			UploadCount:        l.UploadCount,
			SingleUse:          l.SingleUse,
			Ephemeral:          l.Ephemeral,
			AutoAccept:         l.AutoAccept,
			ExpiresIn:          l.ExpiresIn,
			ExpiresAt:          l.ExpiresAt,
			Revoked:            l.Revoked,
			CreatedAt:          l.CreatedAt,
		})
	}
	slices.SortFunc(out, func(a, b PersistedLink) int {
		return cmp.Compare(b.CreatedAt, a.CreatedAt)
	})
	return out
}

// Restore loads persisted share links into the store on startup.
func (s *Store) Restore(links []PersistedLink) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.byID = make(map[string]*Link, len(links))
	s.byToken = make(map[string]*Link, len(links))
	for _, pl := range links {
		if pl.ID == "" || pl.Token == "" {
			continue
		}
		mode := pl.Mode
		if mode != "receive" {
			mode = "send"
		}
		sharePath := pl.SharePath
		if sharePath == "" {
			sharePath = "/share/" + pl.Token
		}
		pinVer := pl.PINVersion
		if pinVer <= 0 {
			pinVer = 1
		}
		items := make([]LinkItem, len(pl.Items))
		for i, it := range pl.Items {
			it.Index = i
			it.FileCount = copyIntPtr(it.FileCount)
			items[i] = it
		}
		if mode == "send" && len(items) == 0 && pl.Path != "" {
			items = []LinkItem{{
				Index:       0,
				RelPath:     pl.Path,
				Name:        pl.Name,
				IsDirectory: pl.IsDirectory,
				Size:        pl.Size,
				FileCount:   copyIntPtr(pl.FileCount),
			}}
		}
		l := &Link{
			ID:                 pl.ID,
			Token:              pl.Token,
			SharePath:          sharePath,
			Mode:               mode,
			Path:               pl.Path,
			items:              items,
			IsBundle:           pl.IsBundle || (mode == "send" && len(items) > 1),
			DropFolder:         pl.DropFolder,
			Name:               pl.Name,
			IsDirectory:        pl.IsDirectory,
			Size:               pl.Size,
			FileCount:          copyIntPtr(pl.FileCount),
			RequiresPIN:        pl.RequiresPIN,
			RequirePIN:         pl.RequiresPIN,
			pin:                pl.PIN,
			PINVersion:         pinVer,
			MaxDownloads:       pl.MaxDownloads,
			DownloadCount:      pl.DownloadCount,
			CompletedDownloads: pl.CompletedDownloads,
			UploadCount:        pl.UploadCount,
			SingleUse:          pl.SingleUse,
			Ephemeral:          mode == "send" && pl.Ephemeral,
			AutoAccept:         pl.AutoAccept,
			ExpiresIn:          pl.ExpiresIn,
			ExpiresAt:          pl.ExpiresAt,
			Revoked:            pl.Revoked,
			CreatedAt:          pl.CreatedAt,
		}
		s.byID[l.ID] = l
		s.byToken[l.Token] = l
	}
}

// MigratePath rewrites active send share link paths when a file or folder is moved
// from oldRel to newRel inside the vault. Returns true if any link was updated.
func (s *Store) MigratePath(oldRel, newRel string, isDir bool) bool {
	oldCanon := NormalizeCanonicalRelPath(oldRel)
	newCanon := NormalizeCanonicalRelPath(newRel)
	if oldCanon == "" || newCanon == "" || oldCanon == newCanon {
		return false
	}
	oldPrefix := oldCanon + "/"
	rewrite := func(candidate string) (string, bool) {
		canon := NormalizeCanonicalRelPath(candidate)
		if canon == "" {
			return "", false
		}
		if canon == oldCanon {
			return newCanon, true
		}
		if isDir && strings.HasPrefix(canon, oldPrefix) {
			return newCanon + canon[len(oldCanon):], true
		}
		return "", false
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	migrated := false
	for _, l := range s.byID {
		if l.Revoked || l.Mode == "receive" {
			continue
		}
		changed := false
		if len(l.items) > 0 {
			for i := range l.items {
				if updated, ok := rewrite(l.items[i].RelPath); ok {
					l.items[i].RelPath = updated
					l.items[i].Name = path.Base(updated)
					changed = true
				}
			}
			if changed && len(l.items) == 1 {
				l.Path = l.items[0].RelPath
				l.Name = l.items[0].Name
			}
		} else if updated, ok := rewrite(l.Path); ok {
			l.Path = updated
			l.Name = path.Base(updated)
			changed = true
		}
		if changed {
			migrated = true
		}
	}
	return migrated
}

// ReadABENC2HeaderPrefixForPath reads strictly the authenticated ABENC2 prefix for a specific
// vault file path without consuming share link download quota.
func ReadABENC2HeaderPrefixForPath(store *vault.Store, relPath, name string, isDir bool) ([]byte, error) {
	if isDir {
		return nil, ErrIsDir
	}
	if !strings.HasSuffix(strings.ToLower(strings.TrimSpace(name)), ".abenc") {
		return nil, ErrNotAbenc
	}
	f, _, _, err := store.OpenFile(relPath)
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

func copyIntPtr(p *int) *int {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func randomHex(prefix string, numBytes int) string {
	b := make([]byte, numBytes)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

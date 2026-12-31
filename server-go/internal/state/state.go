package state

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
)

const (
	MaxPinnedClips     = 20
	MaxUnpinnedClips   = 50
	MaxChatHistory     = 200
	MaxChatTextBytes   = 16384
	MaxChatAttachments = 20
	MaxClipboardBytes  = 256 * 1024
)

var (
	ErrClipNotFound = errors.New("clipboard item not found")
	ErrPinLimit     = errors.New("clipboard pin limit reached")
	ErrForbidden    = errors.New("forbidden")

	reURL   = regexp.MustCompile(`(?i)^https?://`)
	rePhone = regexp.MustCompile(`^\+?[0-9\s-]{7,15}$`)
)

type Battery struct {
	Level    int  `json:"level"`
	Charging bool `json:"charging"`
}

type DeviceInfo struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	OS          string   `json:"os"`
	DeviceType  string   `json:"deviceType,omitempty"`
	IP          string   `json:"ip"`
	ConnectedAt int64    `json:"connectedAt"`
	Battery     *Battery `json:"battery"`
	LastSeen    int64    `json:"lastSeen"`
}

type ClipboardItem struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	ImageID   string `json:"imageId,omitempty"`
	ImageURL  string `json:"imageUrl,omitempty"`
	MimeType  string `json:"mimeType,omitempty"`
	Size      int64  `json:"size,omitempty"`
	Filename  string `json:"filename,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	From      string `json:"from"`
	FromID    string `json:"fromId,omitempty"`
	Timestamp int64  `json:"timestamp"`
	IsURL     bool   `json:"isUrl"`
	IsPhone   bool   `json:"isPhone"`
	Pinned    bool   `json:"pinned,omitempty"`
	PinnedAt  int64  `json:"pinnedAt,omitempty"`
}

type ChatAttachment struct {
	Name         string `json:"name"`
	RelativePath string `json:"relativePath"`
	Path         string `json:"path"`
	Size         int64  `json:"size"`
	MimeType     string `json:"mimetype,omitempty"`
	UploadedAt   int64  `json:"uploadedAt,omitempty"`
}

type ChatMessage struct {
	ID          string           `json:"id"`
	Text        string           `json:"text"`
	From        string           `json:"from"`
	FromID      string           `json:"fromId,omitempty"`
	TargetID    string           `json:"targetId,omitempty"`
	TargetName  string           `json:"targetName,omitempty"`
	Timestamp   int64            `json:"timestamp"`
	Attachments []ChatAttachment `json:"attachments,omitempty"`
}

type RemoteHostCommandPresets struct {
	Lock       bool `json:"lock"`
	Sleep      bool `json:"sleep"`
	DisplayOff bool `json:"displayOff"`
}

type RoomSettings struct {
	RoomName                 string                   `json:"roomName"`
	MaxParticipants          int                      `json:"maxParticipants"`
	AllowUploads             bool                     `json:"allowUploads"`
	AllowChat                bool                     `json:"allowChat"`
	AllowClipboard           bool                     `json:"allowClipboard"`
	CollisionPolicy          string                   `json:"collisionPolicy"`
	RequireReceiveReview     bool                     `json:"requireReceiveReview"`
	AllowRemoteMediaControl  bool                     `json:"allowRemoteMediaControl"`
	AllowRemoteHostCommands  bool                     `json:"allowRemoteHostCommands"`
	RemoteHostCommandPresets RemoteHostCommandPresets `json:"remoteHostCommandPresets"`
	AllowRemoteInput         bool                     `json:"allowRemoteInput"`
}

type HostClipboardSyncPolicy struct {
	Paused           bool `json:"paused"`
	ExcludePasswords bool `json:"excludePasswords"`
}

func DefaultRoomSettings() RoomSettings {
	return RoomSettings{
		RoomName:                 "AirBridge Room",
		MaxParticipants:          0,
		AllowUploads:             true,
		AllowChat:                true,
		AllowClipboard:           true,
		CollisionPolicy:          "auto_suffix",
		RequireReceiveReview:     false,
		AllowRemoteMediaControl:  false,
		AllowRemoteHostCommands:  false,
		RemoteHostCommandPresets: RemoteHostCommandPresets{},
		AllowRemoteInput:         false,
	}
}

func IsValidCollisionPolicy(policy string) bool {
	switch strings.ToLower(strings.TrimSpace(policy)) {
	case "auto_suffix", "overwrite", "skip":
		return true
	default:
		return false
	}
}

func NormalizeCollisionPolicy(policy string) string {
	switch strings.ToLower(strings.TrimSpace(policy)) {
	case "overwrite":
		return "overwrite"
	case "skip":
		return "skip"
	default:
		return "auto_suffix"
	}
}

func NormalizeRoomSettings(in RoomSettings) RoomSettings {
	out := in
	name := truncateRunes(strings.TrimSpace(out.RoomName), 40)
	if name == "" {
		name = "AirBridge Room"
	}
	out.RoomName = name
	if out.MaxParticipants < 0 || out.MaxParticipants > 100 {
		out.MaxParticipants = 0
	}
	out.CollisionPolicy = NormalizeCollisionPolicy(out.CollisionPolicy)
	return out
}

// Store holds in-memory room state (persisted to state.json via internal/persist).
type Store struct {
	mu                sync.RWMutex
	clipboard         []ClipboardItem
	chat              []ChatMessage
	roomSettings      RoomSettings
	hostClipboardSync HostClipboardSyncPolicy
	networkSettings   netinfo.NetworkSettings
	vaultDestination  string
}

func DefaultHostClipboardSyncPolicy() HostClipboardSyncPolicy {
	return HostClipboardSyncPolicy{
		Paused:           false,
		ExcludePasswords: true,
	}
}

func New() *Store {
	return &Store{
		clipboard:         []ClipboardItem{},
		chat:              []ChatMessage{},
		roomSettings:      DefaultRoomSettings(),
		networkSettings:   netinfo.DefaultNetworkSettings(),
		hostClipboardSync: DefaultHostClipboardSyncPolicy(),
	}
}

func (s *Store) RoomSettings() RoomSettings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.roomSettings
}

func (s *Store) HostClipboardSync() HostClipboardSyncPolicy {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.hostClipboardSync
}

func (s *Store) SetHostClipboardSync(policy HostClipboardSyncPolicy) HostClipboardSyncPolicy {
	s.mu.Lock()
	s.hostClipboardSync = policy
	s.mu.Unlock()
	return policy
}

func (s *Store) UpdateHostClipboardSync(paused *bool, excludePasswords *bool) (prev, next HostClipboardSyncPolicy) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev = s.hostClipboardSync
	if paused != nil {
		s.hostClipboardSync.Paused = *paused
	}
	if excludePasswords != nil {
		s.hostClipboardSync.ExcludePasswords = *excludePasswords
	}
	next = s.hostClipboardSync
	return prev, next
}

func (s *Store) SetRoomSettings(rs RoomSettings) RoomSettings {
	norm := NormalizeRoomSettings(rs)
	s.mu.Lock()
	s.roomSettings = norm
	s.mu.Unlock()
	return norm
}

func (s *Store) NetworkSettings() netinfo.NetworkSettings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := s.networkSettings
	out.InterfacePatterns = append([]string{}, s.networkSettings.InterfacePatterns...)
	return out
}

func (s *Store) SetNetworkSettings(ns netinfo.NetworkSettings) netinfo.NetworkSettings {
	norm := netinfo.NormalizeNetworkSettings(ns)
	s.mu.Lock()
	s.networkSettings = norm
	s.mu.Unlock()
	out := norm
	out.InterfacePatterns = append([]string{}, norm.InterfacePatterns...)
	return out
}

func (s *Store) VaultDestination() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.vaultDestination
}

func (s *Store) SetVaultDestination(dir string) {
	s.mu.Lock()
	s.vaultDestination = strings.TrimSpace(dir)
	s.mu.Unlock()
}

func (s *Store) ClipboardHistory() []ClipboardItem {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return cloneClips(s.clipboard)
}

// ClipboardImageIDs returns the set of non-empty ImageID values present in items.
func ClipboardImageIDs(items []ClipboardItem) map[string]struct{} {
	ids := make(map[string]struct{}, len(items))
	for _, item := range items {
		if item.ImageID != "" {
			ids[item.ImageID] = struct{}{}
		}
	}
	return ids
}

func (s *Store) ClipboardForInit() []ClipboardItem {
	s.mu.RLock()
	defer s.mu.RUnlock()
	pinned := make([]ClipboardItem, 0)
	unpinned := make([]ClipboardItem, 0)
	for _, item := range s.clipboard {
		if item.Pinned {
			pinned = append(pinned, item)
		} else if len(unpinned) < MaxUnpinnedClips {
			unpinned = append(unpinned, item)
		}
	}
	return append(pinned, unpinned...)
}

func (s *Store) NewTextClip(text, from, fromID string, ts int64) ClipboardItem {
	trimmed := strings.TrimSpace(text)
	if ts <= 0 {
		ts = time.Now().UnixMilli()
	}
	from = truncateRunes(strings.TrimSpace(from), 80)
	if from == "" {
		from = "Host"
	}
	return ClipboardItem{
		ID:        GenerateID("clip"),
		Kind:      "text",
		Text:      text,
		From:      from,
		FromID:    fromID,
		Timestamp: ts,
		IsURL:     reURL.MatchString(trimmed),
		IsPhone:   rePhone.MatchString(trimmed),
	}
}

func (s *Store) Restore(clips []ClipboardItem, chat []ChatMessage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if clips != nil {
		s.clipboard = trimClips(cloneClips(clips))
	}
	if chat != nil {
		if len(chat) > MaxChatHistory {
			chat = chat[len(chat)-MaxChatHistory:]
		}
		s.chat = append([]ChatMessage(nil), chat...)
	}
}

func (s *Store) AddClipboard(item ClipboardItem) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make([]ClipboardItem, 0, len(s.clipboard)+1)
	next = append(next, item)
	next = append(next, s.clipboard...)
	s.clipboard = trimClips(next)
}

func (s *Store) FindClipboard(id string) (ClipboardItem, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, c := range s.clipboard {
		if c.ID == id || (c.ImageID != "" && c.ImageID == id) {
			return c, true
		}
	}
	return ClipboardItem{}, false
}

func (s *Store) PinClipboard(id string, setPinned *bool) (ClipboardItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	pinnedCount := 0
	for i, c := range s.clipboard {
		if c.ID == id {
			idx = i
		}
		if c.Pinned {
			pinnedCount++
		}
	}
	if idx == -1 {
		return ClipboardItem{}, ErrClipNotFound
	}
	target := s.clipboard[idx]
	nextPinned := !target.Pinned
	if setPinned != nil {
		nextPinned = *setPinned
	}
	if nextPinned && !target.Pinned && pinnedCount >= MaxPinnedClips {
		return ClipboardItem{}, ErrPinLimit
	}
	target.Pinned = nextPinned
	if nextPinned {
		target.PinnedAt = time.Now().UnixMilli()
	} else {
		target.PinnedAt = 0
	}
	s.clipboard[idx] = target
	s.clipboard = trimClips(s.clipboard)
	return target, nil
}

func (s *Store) DeleteClipboard(id string, isHost bool, requesterID string) (ClipboardItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, c := range s.clipboard {
		if c.ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		return ClipboardItem{}, ErrClipNotFound
	}
	target := s.clipboard[idx]
	if !isHost && (target.FromID == "" || target.FromID != requesterID) {
		return ClipboardItem{}, ErrForbidden
	}
	s.clipboard = append(s.clipboard[:idx], s.clipboard[idx+1:]...)
	return target, nil
}

// DeleteClipboardBatch atomically validates and deletes multiple clipboard items.
// If any existing target item is not authorized for deletion, it fails closed with ErrForbidden
// without mutating state. If none of the requested IDs exist, it returns ErrClipNotFound.
func (s *Store) DeleteClipboardBatch(ids []string, isHost bool, requesterID string) ([]ClipboardItem, []string, []string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	byID := make(map[string]ClipboardItem, len(s.clipboard))
	for _, c := range s.clipboard {
		byID[c.ID] = c
	}

	deletedSet := make(map[string]struct{}, len(ids))
	deleted := make([]ClipboardItem, 0, len(ids))
	notFound := make([]string, 0)
	forbidden := make([]string, 0)

	for _, id := range ids {
		target, ok := byID[id]
		if !ok {
			notFound = append(notFound, id)
			continue
		}
		if !isHost && (target.FromID == "" || target.FromID != requesterID) {
			forbidden = append(forbidden, id)
			continue
		}
		deletedSet[id] = struct{}{}
		deleted = append(deleted, target)
	}

	if len(forbidden) > 0 {
		return nil, notFound, forbidden, ErrForbidden
	}
	if len(deleted) == 0 {
		return nil, notFound, nil, ErrClipNotFound
	}

	kept := make([]ClipboardItem, 0, len(s.clipboard)-len(deleted))
	for _, c := range s.clipboard {
		if _, remove := deletedSet[c.ID]; !remove {
			kept = append(kept, c)
		}
	}
	s.clipboard = kept
	return deleted, notFound, nil, nil
}

// ClearClipboard removes unpinned clips (or all clips when includePinned is true).
// Returns the number of preserved pinned clips and the remaining clipboard slice.
func (s *Store) ClearClipboard(includePinned bool) (int, []ClipboardItem) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if includePinned {
		s.clipboard = []ClipboardItem{}
		return 0, []ClipboardItem{}
	}
	kept := make([]ClipboardItem, 0)
	for _, c := range s.clipboard {
		if c.Pinned {
			kept = append(kept, c)
		}
	}
	s.clipboard = kept
	return len(kept), cloneClips(kept)
}

func trimClips(items []ClipboardItem) []ClipboardItem {
	pinned := make([]ClipboardItem, 0, MaxPinnedClips)
	unpinned := make([]ClipboardItem, 0, MaxUnpinnedClips)
	for _, c := range items {
		if c.Pinned {
			if len(pinned) < MaxPinnedClips {
				pinned = append(pinned, c)
			}
		} else if len(unpinned) < MaxUnpinnedClips {
			unpinned = append(unpinned, c)
		}
	}
	return append(pinned, unpinned...)
}

func (s *Store) AddChatMessage(msg ChatMessage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.chat = append(s.chat, msg)
	if len(s.chat) > MaxChatHistory {
		s.chat = append([]ChatMessage(nil), s.chat[len(s.chat)-MaxChatHistory:]...)
	}
}

// AllChatHistory returns a snapshot of both broadcast and private 1:1 messages for persistence.
func (s *Store) AllChatHistory() []ChatMessage {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ChatMessage, len(s.chat))
	copy(out, s.chat)
	return out
}

func (s *Store) ChatHistoryFor(clientID string) []ChatMessage {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ChatMessage, 0, len(s.chat))
	norm := strings.TrimSpace(clientID)
	for _, m := range s.chat {
		if m.TargetID == "" {
			out = append(out, m)
			continue
		}
		if norm != "" && (m.FromID == norm || m.TargetID == norm) {
			out = append(out, m)
		}
	}
	return out
}

func (s *Store) ClearBroadcastChat() {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := make([]ChatMessage, 0)
	for _, m := range s.chat {
		if strings.TrimSpace(m.TargetID) != "" {
			kept = append(kept, m)
		}
	}
	s.chat = kept
}

func SanitizeChatAttachments(raw []ChatAttachment) []ChatAttachment {
	if len(raw) == 0 {
		return nil
	}
	out := make([]ChatAttachment, 0, len(raw))
	for _, item := range raw {
		if len(out) >= MaxChatAttachments {
			break
		}
		rel := strings.TrimSpace(item.RelativePath)
		if rel == "" {
			rel = strings.TrimSpace(item.Name)
		}
		if rel == "" || len(rel) > 512 || strings.ContainsRune(rel, '\x00') {
			continue
		}
		rel = strings.ReplaceAll(rel, "\\", "/")
		rel = strings.Trim(rel, "/")
		if rel == "" {
			continue
		}
		segs := strings.Split(rel, "/")
		bad := false
		encoded := make([]string, len(segs))
		for i, seg := range segs {
			if seg == "" || seg == "." || seg == ".." || strings.HasPrefix(seg, ".") {
				bad = true
				break
			}
			encoded[i] = url.PathEscape(seg)
		}
		if bad {
			continue
		}
		name := strings.TrimSpace(item.Name)
		if name == "" {
			name = segs[len(segs)-1]
		}
		if name == "" || strings.ContainsRune(name, '\x00') {
			continue
		}
		name = truncateRunes(name, 255)
		size := item.Size
		if size < 0 {
			size = 0
		}
		out = append(out, ChatAttachment{
			Name:         name,
			RelativePath: rel,
			Path:         "/api/files/" + strings.Join(encoded, "/"),
			Size:         size,
			MimeType:     truncateRunes(strings.TrimSpace(item.MimeType), 128),
			UploadedAt:   item.UploadedAt,
		})
	}
	return out
}

func GenerateID(prefix string) string {
	var buf [6]byte
	_, _ = rand.Read(buf[:])
	return fmt.Sprintf("%s_%d_%s", prefix, time.Now().UnixMilli(), hex.EncodeToString(buf[:]))
}

func cloneClips(in []ClipboardItem) []ClipboardItem {
	if len(in) == 0 {
		return []ClipboardItem{}
	}
	return slices.Clone(in)
}

func truncateRunes(s string, max int) string {
	if len(s) <= max {
		return s
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

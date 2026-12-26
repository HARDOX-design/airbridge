package security

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	DeviceCookieName  = "airbridge_device"
	SessionCookieName = "airbridge_session"
	MaxAuditEntries   = 200
)

type OfficeConfig struct {
	Enabled         bool   `json:"enabled"`
	PIN             string `json:"pin,omitempty"`
	RequireApproval bool   `json:"requireApproval"`
	SessionVersion  int    `json:"sessionVersion"`
}

type PendingRequest struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	IP          string `json:"ip"`
	OS          string `json:"os"`
	RequestedAt int64  `json:"requestedAt"`
}

type AuditEvent struct {
	Timestamp int64  `json:"timestamp"`
	Action    string `json:"action"`
	IP        string `json:"ip"`
	Detail    string `json:"detail"`
}

type TargetedMeta struct {
	RecipientIDs  []string `json:"recipientIds"`
	MaxDownloads  *int     `json:"maxDownloads"`
	DownloadCount int      `json:"downloadCount"`
	ExpiresAt     int64    `json:"expiresAt"`
}

type pairingCode struct {
	code      string
	expiresAt time.Time
	used      bool
}

type rateWindow struct {
	count   int
	resetAt time.Time
}

// Manager provides HMAC cookie signing, Office PIN/approval enforcement,
// single-use pairing codes, rate limiting, audit logging, and targeted-file deny markers.
type Manager struct {
	secret     []byte
	hostSecret string

	mu       sync.Mutex
	office   OfficeConfig
	approved map[string]struct{}
	pending  map[string]PendingRequest
	targeted map[string]TargetedMeta
	audit    []AuditEvent
	codes    map[string]pairingCode
	limiters map[string]map[string]rateWindow
}

func New() *Manager {
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	hostBytes := make([]byte, 24)
	_, _ = rand.Read(hostBytes)
	return &Manager{
		secret:     secret,
		hostSecret: hex.EncodeToString(hostBytes),
		office: OfficeConfig{
			Enabled:         false,
			PIN:             GeneratePIN(),
			RequireApproval: false,
			SessionVersion:  1,
		},
		approved: make(map[string]struct{}),
		pending:  make(map[string]PendingRequest),
		targeted: make(map[string]TargetedMeta),
		audit:    make([]AuditEvent, 0, 32),
		codes:    make(map[string]pairingCode),
		limiters: make(map[string]map[string]rateWindow),
	}
}

func (m *Manager) HostSecret() string {
	return m.hostSecret
}

func (m *Manager) VerifyHostToken(raw string) bool {
	if raw == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(raw), []byte(m.hostSecret)) == 1
}

func (m *Manager) SignToken(purpose, subject string, version int) string {
	exp := time.Now().Add(24 * time.Hour).Unix()
	payload := fmt.Sprintf("%s|%s|%d|%d", purpose, subject, version, exp)
	mac := hmac.New(sha256.New, m.secret)
	_, _ = mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return base64.RawURLEncoding.EncodeToString([]byte(payload)) + "." + sig
}

func (m *Manager) VerifyToken(raw, wantPurpose string) (subject string, version int, ok bool) {
	parts := strings.SplitN(raw, ".", 2)
	if len(parts) != 2 {
		return "", 0, false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", 0, false
	}
	mac := hmac.New(sha256.New, m.secret)
	_, _ = mac.Write(decoded)
	wantSig := mac.Sum(nil)
	gotSig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || !hmac.Equal(gotSig, wantSig) {
		return "", 0, false
	}
	fields := strings.Split(string(decoded), "|")
	if len(fields) != 4 || fields[0] != wantPurpose {
		return "", 0, false
	}
	var exp int64
	if _, err := fmt.Sscanf(fields[3], "%d", &exp); err != nil || time.Now().Unix() > exp {
		return "", 0, false
	}
	if _, err := fmt.Sscanf(fields[2], "%d", &version); err != nil {
		return "", 0, false
	}
	return fields[1], version, true
}

func (m *Manager) SetCookie(w http.ResponseWriter, name, value string, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   secure,
		MaxAge:   86400,
	})
}

func (m *Manager) OfficeStatus() OfficeConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.office
}

func (m *Manager) ConfigureOffice(enabled, requireApproval bool, pin string) OfficeConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	if pin != "" && isFourDigitPIN(pin) {
		m.office.PIN = pin
	} else if enabled && !isFourDigitPIN(m.office.PIN) {
		m.office.PIN = GeneratePIN()
	}
	// Rotating security settings invalidates older sessions cleanly.
	if m.office.Enabled != enabled || m.office.RequireApproval != requireApproval || (pin != "" && pin != m.office.PIN) {
		m.office.SessionVersion++
	}
	m.office.Enabled = enabled
	m.office.RequireApproval = requireApproval
	if !enabled {
		m.pending = make(map[string]PendingRequest)
	}
	return m.office
}

func (m *Manager) RestoreOffice(cfg OfficeConfig, approved []string, targeted map[string]TargetedMeta) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cfg.SessionVersion < 1 {
		cfg.SessionVersion = 1
	}
	if cfg.PIN == "" {
		cfg.PIN = GeneratePIN()
	}
	m.office = cfg
	m.approved = make(map[string]struct{}, len(approved))
	for _, id := range approved {
		if id != "" {
			m.approved[id] = struct{}{}
		}
	}
	m.targeted = make(map[string]TargetedMeta, len(targeted))
	for k, v := range targeted {
		m.targeted[k] = v
	}
}

func (m *Manager) ApprovedList() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.approved))
	for id := range m.approved {
		out = append(out, id)
	}
	return out
}

func (m *Manager) PendingList() []PendingRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]PendingRequest, 0, len(m.pending))
	for _, req := range m.pending {
		out = append(out, req)
	}
	return out
}

func (m *Manager) VerifyPIN(candidate string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.office.Enabled {
		return true
	}
	return subtle.ConstantTimeCompare([]byte(strings.TrimSpace(candidate)), []byte(m.office.PIN)) == 1
}

func (m *Manager) IsAuthorized(r *http.Request, isHost bool, devID string) (authed bool, pending bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.office.Enabled || isHost {
		return true, false
	}
	c, err := r.Cookie(SessionCookieName)
	if err != nil || c.Value == "" {
		_, isPend := m.pending[devID]
		return false, isPend
	}
	subj, ver, ok := m.VerifyToken(c.Value, "session")
	if !ok || ver != m.office.SessionVersion {
		return false, false
	}
	if m.office.RequireApproval {
		if _, isApp := m.approved[subj]; !isApp {
			_, isPend := m.pending[subj]
			return false, isPend
		}
	}
	return true, false
}

func (m *Manager) RequestApproval(devID, name, ip, osName string) PendingRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	req := PendingRequest{
		ID:          devID,
		Name:        name,
		IP:          ip,
		OS:          osName,
		RequestedAt: time.Now().UnixMilli(),
	}
	m.pending[devID] = req
	return req
}

func (m *Manager) DecideApproval(devID string, approve bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.pending, devID)
	if approve {
		m.approved[devID] = struct{}{}
	} else {
		delete(m.approved, devID)
	}
}

func (m *Manager) RevokeDevice(devID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.approved, devID)
	delete(m.pending, devID)
}

func (m *Manager) IssuePairingCode() (string, time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, _ := rand.Int(rand.Reader, big.NewInt(900000))
	code := fmt.Sprintf("%06d", 100000+n.Int64())
	exp := time.Now().Add(5 * time.Minute)
	m.codes[code] = pairingCode{code: code, expiresAt: exp}
	return code, exp
}

func (m *Manager) RedeemPairingCode(code string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	code = strings.TrimSpace(code)
	entry, ok := m.codes[code]
	if !ok || entry.used || time.Now().After(entry.expiresAt) {
		return false
	}
	entry.used = true
	m.codes[code] = entry
	return true
}

func (m *Manager) AllowRate(bucket, ip string, limit int, window time.Duration) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	b, ok := m.limiters[bucket]
	if !ok {
		b = make(map[string]rateWindow)
		m.limiters[bucket] = b
	}
	w, exists := b[ip]
	if !exists || now.After(w.resetAt) {
		b[ip] = rateWindow{count: 1, resetAt: now.Add(window)}
		return true
	}
	if w.count >= limit {
		return false
	}
	w.count++
	b[ip] = w
	return true
}

func (m *Manager) LogAudit(action, ip, detail string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.audit = append(m.audit, AuditEvent{
		Timestamp: time.Now().UnixMilli(),
		Action:    action,
		IP:        ip,
		Detail:    detail,
	})
	if len(m.audit) > MaxAuditEntries {
		m.audit = append([]AuditEvent(nil), m.audit[len(m.audit)-MaxAuditEntries:]...)
	}
}

func (m *Manager) AuditLog() []AuditEvent {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]AuditEvent, len(m.audit))
	copy(out, m.audit)
	return out
}

func (m *Manager) SetTargetedFile(relPath string, meta TargetedMeta) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.targeted[relPath] = meta
}

func (m *Manager) GetTargetedFile(relPath string) (TargetedMeta, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.targeted[relPath]
	return v, ok
}

func (m *Manager) TargetedSnapshot() map[string]TargetedMeta {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]TargetedMeta, len(m.targeted))
	for k, v := range m.targeted {
		out[k] = v
	}
	return out
}

// PruneExpiredTargeted replaces expired records with empty deny markers so
// non-recipient peers stay denied even after routine cleanup.
func (m *Manager) PruneExpiredTargeted(nowMs int64) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	expired := 0
	for key, meta := range m.targeted {
		if meta.ExpiresAt > 0 && meta.ExpiresAt <= nowMs {
			isDenyMarker := len(meta.RecipientIDs) == 0 && meta.MaxDownloads == nil && meta.DownloadCount == 0
			if !isDenyMarker {
				m.targeted[key] = TargetedMeta{
					RecipientIDs:  []string{},
					MaxDownloads:  nil,
					DownloadCount: 0,
					ExpiresAt:     meta.ExpiresAt,
				}
				expired++
			}
		}
	}
	return expired
}

func (m *Manager) IsPermittedForFile(relPath string, isHost bool, devID string) bool {
	if isHost {
		return true
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	meta, ok := m.targeted[relPath]
	if !ok {
		return true
	}
	if len(meta.RecipientIDs) == 0 {
		return false
	}
	for _, id := range meta.RecipientIDs {
		if id == devID {
			return true
		}
	}
	return false
}

func GeneratePIN() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	v := binary.BigEndian.Uint32(b[:]) % 10000
	return fmt.Sprintf("%04d", v)
}

func isFourDigitPIN(s string) bool {
	if len(s) != 4 {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

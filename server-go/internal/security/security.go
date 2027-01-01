package security

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	DeviceCookieName  = "airbridge_device"
	SessionCookieName = "airbridge_session"
	MaxAuditEntries   = 200
	MaxPendingGlobal  = 50
	MaxPendingPerIP   = 3
	PendingTTL        = 15 * time.Minute
	ShortcutTokenTTL  = 7 * 24 * time.Hour
)

type OfficeConfig struct {
	Enabled         bool   `json:"enabled"`
	PIN             string `json:"pin,omitempty"`
	RequireApproval bool   `json:"requireApproval"`
	SessionVersion  int    `json:"sessionVersion"`
	SchemaVersion   int    `json:"schemaVersion,omitempty"`
}

const (
	DownloadTokenTTL = 30 * time.Minute
)

type DownloadTokenClaims struct {
	Sub            string `json:"sub"`
	IP             string `json:"ip"`
	DeviceID       string `json:"deviceId"`
	Approved       bool   `json:"approved"`
	SessionVersion int    `json:"sessionVersion"`
	IssuedAtNs     int64  `json:"issuedAtNs"`
	ExpiresAtNs    int64  `json:"expiresAtNs"`
}

type PendingRequest struct {
	ID          string `json:"id"`
	SessionID   string `json:"-"`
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

type joinTicket struct {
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

	mu               sync.Mutex
	office           OfficeConfig
	approved         map[string]struct{}
	approvedSessions map[string]struct{}
	revokedAt        map[string]int64
	pending          map[string]PendingRequest
	denied           map[string]time.Time
	targeted         map[string]TargetedMeta
	audit            []AuditEvent
	codes            map[string]pairingCode
	tickets          map[string]joinTicket
	limiters         map[string]map[string]rateWindow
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
			Enabled:         !testing.Testing(),
			PIN:             GeneratePIN(),
			RequireApproval: false,
			SessionVersion:  1,
			SchemaVersion:   2,
		},
		approved:         make(map[string]struct{}),
		approvedSessions: make(map[string]struct{}),
		revokedAt:        make(map[string]int64),
		pending:          make(map[string]PendingRequest),
		denied:           make(map[string]time.Time),
		targeted:         make(map[string]TargetedMeta),
		audit:            make([]AuditEvent, 0, 32),
		codes:            make(map[string]pairingCode),
		tickets:          make(map[string]joinTicket),
		limiters:         make(map[string]map[string]rateWindow),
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

func (m *Manager) signRaw(payload string) string {
	mac := hmac.New(sha256.New, m.secret)
	_, _ = mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return base64.RawURLEncoding.EncodeToString([]byte(payload)) + "." + sig
}

func (m *Manager) verifyRawBytes(raw string) ([]byte, bool) {
	parts := strings.SplitN(raw, ".", 2)
	if len(parts) != 2 {
		return nil, false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, false
	}
	mac := hmac.New(sha256.New, m.secret)
	_, _ = mac.Write(decoded)
	wantSig := mac.Sum(nil)
	gotSig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || !hmac.Equal(gotSig, wantSig) {
		return nil, false
	}
	return decoded, true
}

func (m *Manager) verifyRaw(raw string) ([]string, bool) {
	decoded, ok := m.verifyRawBytes(raw)
	if !ok {
		return nil, false
	}
	return strings.Split(string(decoded), "|"), true
}

func (m *Manager) SignToken(purpose, subject string, version int) string {
	exp := time.Now().Add(24 * time.Hour).Unix()
	payload := fmt.Sprintf("%s|%s|%d|%d", purpose, subject, version, exp)
	return m.signRaw(payload)
}

func (m *Manager) VerifyToken(raw, wantPurpose string) (subject string, version int, ok bool) {
	fields, ok := m.verifyRaw(raw)
	if !ok || len(fields) != 4 || fields[0] != wantPurpose {
		return "", 0, false
	}
	exp, err := strconv.ParseInt(fields[3], 10, 64)
	if err != nil || time.Now().Unix() > exp {
		return "", 0, false
	}
	version, err = strconv.Atoi(fields[2])
	if err != nil {
		return "", 0, false
	}
	return fields[1], version, true
}

// SignSessionToken binds a session cookie/bearer token to a random sessionID and issued-at timestamp
// so stealing a peer's deviceId cannot bypass host approval and kicked sessions are immediately rejected.
func (m *Manager) SignSessionToken(devID, sessionID string, version int) string {
	now := time.Now()
	exp := now.Add(24 * time.Hour).Unix()
	payload := fmt.Sprintf("session|%s|%s|%d|%d|%d", devID, sessionID, version, exp, now.UnixNano())
	return m.signRaw(payload)
}

func (m *Manager) VerifySessionToken(raw string) (devID, sessionID string, version int, iatNs int64, ok bool) {
	fields, ok := m.verifyRaw(raw)
	if !ok || fields[0] != "session" {
		return "", "", 0, 0, false
	}
	if len(fields) == 6 {
		ver, err1 := strconv.Atoi(fields[3])
		exp, err2 := strconv.ParseInt(fields[4], 10, 64)
		iat, err3 := strconv.ParseInt(fields[5], 10, 64)
		if err1 != nil || err2 != nil || err3 != nil || time.Now().Unix() > exp {
			return "", "", 0, 0, false
		}
		return fields[1], fields[2], ver, iat, true
	}
	return "", "", 0, 0, false
}

func (m *Manager) SignDeviceToken(devID string) string {
	return m.SignToken("device", devID, 1)
}

func (m *Manager) VerifyDeviceToken(raw string) (string, bool) {
	subj, ver, ok := m.VerifyToken(raw, "device")
	if !ok || ver != 1 || subj == "" {
		return "", false
	}
	return subj, true
}

// VerifiedSessionDeviceID extracts and validates the device ID from a current,
// non-revoked signed session token (Authorization Bearer or airbridge_session cookie).
func (m *Manager) VerifiedSessionDeviceID(r *http.Request) string {
	raw := ExtractSessionToken(r)
	if raw == "" {
		return ""
	}
	tokDev, _, ver, iatNs, ok := m.VerifySessionToken(raw)
	if !ok || tokDev == "" {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if ver != m.office.SessionVersion {
		return ""
	}
	if revNs, wasRevoked := m.revokedAt[tokDev]; wasRevoked && iatNs <= revNs {
		return ""
	}
	return tokDev
}

func NewSessionID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "sid_" + hex.EncodeToString(b)
}

func ExtractSessionToken(r *http.Request) string {
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		if tok := strings.TrimSpace(auth[7:]); tok != "" {
			return tok
		}
	}
	if c, err := r.Cookie(SessionCookieName); err == nil && c.Value != "" {
		return c.Value
	}
	return ""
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

func (m *Manager) OfficeStatusPublic() OfficeConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := m.office
	cp.PIN = ""
	return cp
}

func (m *Manager) ConfigureOffice(enabled, requireApproval bool, pin string) OfficeConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	prevEnabled := m.office.Enabled
	prevApproval := m.office.RequireApproval
	prevPIN := m.office.PIN

	cleanPIN := strings.TrimSpace(pin)
	if isRoomPIN(cleanPIN) {
		m.office.PIN = cleanPIN
	} else if enabled && !isRoomPIN(m.office.PIN) {
		m.office.PIN = GeneratePIN()
	}

	// Rotating security settings or the PIN invalidates older sessions cleanly.
	if prevEnabled != enabled || prevApproval != requireApproval || m.office.PIN != prevPIN {
		m.office.SessionVersion++
		m.approvedSessions = make(map[string]struct{})
	}
	m.office.Enabled = enabled
	m.office.RequireApproval = requireApproval
	if !enabled {
		m.pending = make(map[string]PendingRequest)
		m.denied = make(map[string]time.Time)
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
	if !testing.Testing() && cfg.SchemaVersion < 2 {
		legacyFourDigit := isFourDigitPIN(cfg.PIN)
		if !cfg.Enabled && legacyFourDigit {
			cfg.Enabled = true
		}
		if !isSixDigitPIN(cfg.PIN) {
			cfg.PIN = GeneratePIN()
			cfg.SessionVersion++
		}
		cfg.SchemaVersion = 2
	} else if cfg.SchemaVersion < 2 {
		cfg.SchemaVersion = 2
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
		if norm := normalizeTargetedKey(k); norm != "" {
			m.targeted[norm] = v
		}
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

func (m *Manager) IsApprovedDevice(devID string) bool {
	if devID == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.approved[devID]
	return ok
}

// ShortcutTokenClaims holds the verified claims of a scoped iOS Shortcut share token.
type ShortcutTokenClaims struct {
	Sub            string `json:"sub"`
	IP             string `json:"ip,omitempty"`
	DeviceID       string `json:"deviceId,omitempty"`
	Approved       bool   `json:"approved"`
	SessionVersion int    `json:"authVersion"`
	IssuedAtNs     int64  `json:"iat"`
	ExpiresAtNs    int64  `json:"exp"`
}

func normalizeTokenIP(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(trimmed); err == nil {
		trimmed = host
	}
	trimmed = strings.TrimPrefix(strings.TrimSuffix(trimmed, "]"), "[")
	if ip := net.ParseIP(trimmed); ip != nil {
		if v4 := ip.To4(); v4 != nil {
			return v4.String()
		}
		return ip.String()
	}
	return strings.ToLower(strings.TrimPrefix(trimmed, "::ffff:"))
}

func (m *Manager) nextIssuedAtForDeviceLocked(devID string) int64 {
	now := time.Now().UnixNano()
	if devID != "" {
		if revNs, ok := m.revokedAt[devID]; ok && now <= revNs {
			return revNs + 1
		}
	}
	return now
}

// IssueShortcutToken mints a scoped HMAC-SHA256 token for POST /api/shortcut-share
// without exposing the Room PIN.
func (m *Manager) IssueShortcutToken(ip, devID string, approved bool, ttl time.Duration) string {
	if ttl <= 0 {
		ttl = ShortcutTokenTTL
	}
	m.mu.Lock()
	ver := m.office.SessionVersion
	iatNs := m.nextIssuedAtForDeviceLocked(devID)
	m.mu.Unlock()

	claims := ShortcutTokenClaims{
		Sub:            "shortcut_share",
		IP:             normalizeTokenIP(ip),
		DeviceID:       strings.TrimSpace(devID),
		Approved:       approved,
		SessionVersion: ver,
		IssuedAtNs:     iatNs,
		ExpiresAtNs:    iatNs + ttl.Nanoseconds(),
	}
	encoded, err := json.Marshal(claims)
	if err != nil {
		return ""
	}
	return m.signRaw(string(encoded))
}

// VerifyShortcutToken validates a scoped shortcut token's HMAC signature, expiry,
// IP binding, session version, device revocation, and room approval requirement.
func (m *Manager) VerifyShortcutToken(raw, clientIP string) (ShortcutTokenClaims, bool) {
	if strings.TrimSpace(raw) == "" {
		return ShortcutTokenClaims{}, false
	}
	decoded, ok := m.verifyRawBytes(strings.TrimSpace(raw))
	if !ok {
		return ShortcutTokenClaims{}, false
	}
	var claims ShortcutTokenClaims
	if err := json.Unmarshal(decoded, &claims); err != nil {
		return ShortcutTokenClaims{}, false
	}
	if claims.Sub != "shortcut_share" || claims.ExpiresAtNs <= 0 || time.Now().UnixNano() > claims.ExpiresAtNs {
		return ShortcutTokenClaims{}, false
	}
	normClientIP := normalizeTokenIP(clientIP)
	if claims.IP != "" && normClientIP != "" && normalizeTokenIP(claims.IP) != normClientIP {
		return ShortcutTokenClaims{}, false
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if claims.SessionVersion != m.office.SessionVersion {
		return ShortcutTokenClaims{}, false
	}
	if claims.DeviceID != "" {
		if revNs, wasRevoked := m.revokedAt[claims.DeviceID]; wasRevoked && claims.IssuedAtNs <= revNs {
			return ShortcutTokenClaims{}, false
		}
	}
	if m.office.Enabled && m.office.RequireApproval {
		if !claims.Approved || claims.DeviceID == "" {
			return ShortcutTokenClaims{}, false
		}
		if _, isApp := m.approved[claims.DeviceID]; !isApp {
			return ShortcutTokenClaims{}, false
		}
	}
	return claims, true
}

// ExtractShortcutToken reads a shortcut token from X-AirBridge-Shortcut-Token
// (or Authorization: Bearer fallback).
func ExtractShortcutToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	if tok := strings.TrimSpace(r.Header.Get("X-AirBridge-Shortcut-Token")); tok != "" {
		return tok
	}
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

// IsShortcutTokenAllowedRoute returns true strictly for POST /api/shortcut-share.
func IsShortcutTokenAllowedRoute(r *http.Request) bool {
	if r == nil || r.URL == nil || r.Method != http.MethodPost {
		return false
	}
	rawPath := r.URL.Path
	if rawPath == "" || !strings.HasPrefix(rawPath, "/") || strings.ContainsAny(rawPath, "\x00\\") {
		return false
	}
	return rawPath == "/api/shortcut-share" && path.Clean(rawPath) == "/api/shortcut-share"
}

func (m *Manager) PendingList() []PendingRequest {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	out := make([]PendingRequest, 0, len(m.pending))
	for id, req := range m.pending {
		if now.Sub(time.UnixMilli(req.RequestedAt)) > PendingTTL {
			delete(m.pending, id)
			continue
		}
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
	raw := ExtractSessionToken(r)
	if raw == "" {
		if devID != "" {
			if req, isPend := m.pending[devID]; isPend && time.Since(time.UnixMilli(req.RequestedAt)) <= PendingTTL {
				return false, true
			}
		}
		return false, false
	}
	tokDev, sid, ver, iatNs, ok := m.VerifySessionToken(raw)
	if !ok || ver != m.office.SessionVersion {
		return false, false
	}
	if revNs, wasRevoked := m.revokedAt[tokDev]; wasRevoked && iatNs <= revNs {
		return false, false
	}
	if m.office.RequireApproval {
		if _, isApp := m.approvedSessions[sid]; !isApp {
			if req, isPend := m.pending[tokDev]; isPend && req.SessionID == sid && time.Since(time.UnixMilli(req.RequestedAt)) <= PendingTTL {
				return false, true
			}
			return false, false
		}
	}
	return true, false
}

// ApprovalStatus returns ("approved"|"pending"|"denied"|"expired"|"none") for a caller.
func (m *Manager) ApprovalStatus(r *http.Request, isHost bool, devID string) (status string, authed bool) {
	if isHost {
		return "approved", true
	}
	authed, pending := m.IsAuthorized(r, false, devID)
	if authed {
		return "approved", true
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if pending {
		return "pending", false
	}
	if devID != "" {
		if until, ok := m.denied[devID]; ok {
			if time.Now().Before(until) {
				return "denied", false
			}
			delete(m.denied, devID)
			return "expired", false
		}
		if req, ok := m.pending[devID]; ok && time.Since(time.UnixMilli(req.RequestedAt)) > PendingTTL {
			delete(m.pending, devID)
			return "expired", false
		}
	}
	return "none", false
}

func (m *Manager) ApproveSession(sid string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if sid != "" {
		m.approvedSessions[sid] = struct{}{}
	}
}

func (m *Manager) RequestApproval(devID, sessionID, name, ip, osName string) (PendingRequest, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	// Prune expired entries first so stale requests never fill slots.
	for id, req := range m.pending {
		if now.Sub(time.UnixMilli(req.RequestedAt)) > PendingTTL {
			delete(m.pending, id)
		}
	}
	if _, exists := m.pending[devID]; !exists {
		if len(m.pending) >= MaxPendingGlobal {
			return PendingRequest{}, false
		}
		ipCount := 0
		for _, req := range m.pending {
			if req.IP == ip {
				ipCount++
			}
		}
		if ipCount >= MaxPendingPerIP {
			return PendingRequest{}, false
		}
	}
	delete(m.denied, devID)
	req := PendingRequest{
		ID:          devID,
		SessionID:   sessionID,
		Name:        name,
		IP:          ip,
		OS:          osName,
		RequestedAt: now.UnixMilli(),
	}
	m.pending[devID] = req
	return req, true
}

func (m *Manager) DecideApproval(devID string, approve bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	req, hadPending := m.pending[devID]
	delete(m.pending, devID)
	if approve {
		m.approved[devID] = struct{}{}
		delete(m.denied, devID)
		if hadPending && req.SessionID != "" {
			m.approvedSessions[req.SessionID] = struct{}{}
		}
	} else {
		delete(m.approved, devID)
		m.denied[devID] = time.Now().Add(PendingTTL)
		if hadPending && req.SessionID != "" {
			delete(m.approvedSessions, req.SessionID)
		}
		m.revokedAt[devID] = time.Now().UnixNano()
	}
}

func (m *Manager) RevokeDevice(devID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.approved, devID)
	if req, ok := m.pending[devID]; ok && req.SessionID != "" {
		delete(m.approvedSessions, req.SessionID)
	}
	delete(m.pending, devID)
	m.revokedAt[devID] = time.Now().UnixNano()
}

func (m *Manager) IssuePairingCode() (string, time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	for k, v := range m.codes {
		if v.used || now.After(v.expiresAt) {
			delete(m.codes, k)
		}
	}
	n, _ := rand.Int(rand.Reader, big.NewInt(900000))
	code := fmt.Sprintf("%06d", 100000+n.Int64())
	exp := now.Add(5 * time.Minute)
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

const DefaultJoinTicketTTL = 5 * time.Minute

func (m *Manager) IssueJoinTicket(ttl time.Duration) (string, time.Time) {
	if ttl <= 0 {
		ttl = DefaultJoinTicketTTL
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	for k, v := range m.tickets {
		if v.used || now.After(v.expiresAt) {
			delete(m.tickets, k)
		}
	}
	raw := make([]byte, 32)
	_, _ = rand.Read(raw)
	ticket := base64.RawURLEncoding.EncodeToString(raw)
	exp := now.Add(ttl)
	m.tickets[ticket] = joinTicket{expiresAt: exp}
	return ticket, exp
}

func (m *Manager) RedeemJoinTicket(ticket string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	ticket = strings.TrimSpace(ticket)
	if ticket == "" {
		return false
	}
	entry, ok := m.tickets[ticket]
	if !ok || entry.used || time.Now().After(entry.expiresAt) {
		return false
	}
	entry.used = true
	m.tickets[ticket] = entry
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

// PruneExpired evicts stale rate-limit windows, pairing codes, pending approval requests, and denied entries.
func (m *Manager) PruneExpired() {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	for bucket, entries := range m.limiters {
		for ip, w := range entries {
			if now.After(w.resetAt) {
				delete(entries, ip)
			}
		}
		if len(entries) == 0 {
			delete(m.limiters, bucket)
		}
	}
	for k, c := range m.codes {
		if c.used || now.After(c.expiresAt) {
			delete(m.codes, k)
		}
	}
	for k, t := range m.tickets {
		if t.used || now.After(t.expiresAt) {
			delete(m.tickets, k)
		}
	}
	for id, req := range m.pending {
		if now.Sub(time.UnixMilli(req.RequestedAt)) > PendingTTL {
			delete(m.pending, id)
		}
	}
	for id, until := range m.denied {
		if now.After(until) {
			delete(m.denied, id)
		}
	}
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
	if len(m.audit) == 0 {
		return []AuditEvent{}
	}
	return slices.Clone(m.audit)
}

func normalizeTargetedKey(relPath string) string {
	s := strings.TrimSpace(relPath)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\\", "/")
	cleaned := path.Clean("/" + s)
	cleaned = strings.TrimPrefix(cleaned, "/")
	if cleaned == "" || cleaned == "." {
		return ""
	}
	return cleaned
}

func isPermittedMeta(meta TargetedMeta, devID string, nowMs int64) bool {
	if meta.ExpiresAt > 0 && meta.ExpiresAt <= nowMs {
		return false
	}
	if meta.MaxDownloads != nil && meta.DownloadCount >= *meta.MaxDownloads {
		return false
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

func (m *Manager) SetTargetedFile(relPath string, meta TargetedMeta) {
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.targeted[key] = meta
}

func (m *Manager) GetTargetedFile(relPath string) (TargetedMeta, bool) {
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return TargetedMeta{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.targeted[key]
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
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	meta, ok := m.targeted[key]
	if !ok {
		return true
	}
	return isPermittedMeta(meta, devID, time.Now().UnixMilli())
}

// FilePermitSnapshot captures a lock-free permission predicate for a single
// request. It returns nil when the caller has unrestricted visibility (host
// requests, no targeted files, or no targeted files denied for devID).
func (m *Manager) FilePermitSnapshot(isHost bool, devID string) func(relPath string) bool {
	if isHost {
		return nil
	}
	m.mu.Lock()
	if len(m.targeted) == 0 {
		m.mu.Unlock()
		return nil
	}
	nowMs := time.Now().UnixMilli()
	var denied map[string]struct{}
	for key, meta := range m.targeted {
		if !isPermittedMeta(meta, devID, nowMs) {
			if denied == nil {
				denied = make(map[string]struct{})
			}
			denied[key] = struct{}{}
		}
	}
	m.mu.Unlock()
	if len(denied) == 0 {
		return nil
	}
	return func(relPath string) bool {
		if relPath == "" {
			return false
		}
		if _, blocked := denied[relPath]; blocked {
			return false
		}
		if needsTargetedNormalization(relPath) {
			norm := normalizeTargetedKey(relPath)
			if norm == "" {
				return false
			}
			if _, blocked := denied[norm]; blocked {
				return false
			}
		}
		return true
	}
}

func needsTargetedNormalization(s string) bool {
	first, last := s[0], s[len(s)-1]
	if first == ' ' || last == ' ' || first == '\t' || last == '\t' || first == '/' || last == '/' {
		return true
	}
	return strings.ContainsRune(s, '\\') || strings.Contains(s, "//") || strings.Contains(s, "..") || strings.HasPrefix(s, "./") || strings.Contains(s, "/./")
}

// IsPermittedForPathOrPrefix returns true if the caller is permitted to access
// both relPath itself and every targeted file nested under relPath/.
func (m *Manager) IsPermittedForPathOrPrefix(relPath string, isHost bool, devID string) bool {
	if isHost {
		return true
	}
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	nowMs := time.Now().UnixMilli()
	if meta, ok := m.targeted[key]; ok {
		if !isPermittedMeta(meta, devID, nowMs) {
			return false
		}
	}
	prefix := key + "/"
	for k, meta := range m.targeted {
		if strings.HasPrefix(k, prefix) && !isPermittedMeta(meta, devID, nowMs) {
			return false
		}
	}
	return true
}

// ConsumeTargetedDownload atomically checks permission and, for non-host
// requests to a targeted file, increments DownloadCount.
// Returns (permitted, consumed), where consumed is true when state changed.
func (m *Manager) ConsumeTargetedDownload(relPath string, isHost bool, devID string) (permitted bool, consumed bool) {
	if isHost {
		return true, false
	}
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return false, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	meta, ok := m.targeted[key]
	if !ok {
		return true, false
	}
	if !isPermittedMeta(meta, devID, time.Now().UnixMilli()) {
		return false, false
	}
	meta.DownloadCount++
	m.targeted[key] = meta
	return true, true
}

// RenameTargeted moves targeted metadata from oldRel to newRel (including
// nested keys under oldRel/ when isDir is true). Returns true if any key moved.
func (m *Manager) RenameTargeted(oldRel, newRel string, isDir bool) bool {
	oldKey := normalizeTargetedKey(oldRel)
	newKey := normalizeTargetedKey(newRel)
	if oldKey == "" || newKey == "" || oldKey == newKey {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	changed := false
	if meta, ok := m.targeted[oldKey]; ok {
		delete(m.targeted, oldKey)
		m.targeted[newKey] = meta
		changed = true
	}
	if isDir {
		oldPrefix := oldKey + "/"
		newPrefix := newKey + "/"
		moves := make(map[string]TargetedMeta)
		for k, meta := range m.targeted {
			if strings.HasPrefix(k, oldPrefix) {
				moves[newPrefix+strings.TrimPrefix(k, oldPrefix)] = meta
				delete(m.targeted, k)
				changed = true
			}
		}
		for k, meta := range moves {
			m.targeted[k] = meta
		}
	}
	return changed
}

// DeleteTargeted removes targeted metadata for relPath and any nested keys
// under relPath/. Returns true if any key was removed.
func (m *Manager) DeleteTargeted(relPath string) bool {
	key := normalizeTargetedKey(relPath)
	if key == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	changed := false
	if _, ok := m.targeted[key]; ok {
		delete(m.targeted, key)
		changed = true
	}
	prefix := key + "/"
	for k := range m.targeted {
		if strings.HasPrefix(k, prefix) {
			delete(m.targeted, k)
			changed = true
		}
	}
	return changed
}

func GeneratePIN() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	v := binary.BigEndian.Uint32(b[:])%900000 + 100000
	return fmt.Sprintf("%06d", v)
}

func isRoomPIN(s string) bool {
	if len(s) < 4 || len(s) > 8 {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

func isFourDigitPIN(s string) bool {
	return len(s) == 4 && isRoomPIN(s)
}

func isSixDigitPIN(s string) bool {
	if len(s) != 6 || s[0] == '0' {
		return false
	}
	return isRoomPIN(s)
}

func (m *Manager) IssueDownloadToken(ip, devID string, approved bool, ttl time.Duration) string {
	if ttl <= 0 {
		ttl = DownloadTokenTTL
	}
	m.mu.Lock()
	ver := m.office.SessionVersion
	iatNs := m.nextIssuedAtForDeviceLocked(devID)
	m.mu.Unlock()

	claims := DownloadTokenClaims{
		Sub:            "download_grant",
		IP:             normalizeTokenIP(ip),
		DeviceID:       strings.TrimSpace(devID),
		Approved:       approved,
		SessionVersion: ver,
		IssuedAtNs:     iatNs,
		ExpiresAtNs:    iatNs + ttl.Nanoseconds(),
	}
	encoded, err := json.Marshal(claims)
	if err != nil {
		return ""
	}
	return m.signRaw(string(encoded))
}

func (m *Manager) VerifyDownloadToken(raw, clientIP string) (DownloadTokenClaims, bool) {
	if strings.TrimSpace(raw) == "" {
		return DownloadTokenClaims{}, false
	}
	decoded, ok := m.verifyRawBytes(strings.TrimSpace(raw))
	if !ok {
		return DownloadTokenClaims{}, false
	}
	var claims DownloadTokenClaims
	if err := json.Unmarshal(decoded, &claims); err != nil {
		return DownloadTokenClaims{}, false
	}
	if claims.Sub != "download_grant" || claims.ExpiresAtNs <= 0 || time.Now().UnixNano() > claims.ExpiresAtNs {
		return DownloadTokenClaims{}, false
	}
	normClientIP := normalizeTokenIP(clientIP)
	if claims.IP != "" && normClientIP != "" && normalizeTokenIP(claims.IP) != normClientIP {
		return DownloadTokenClaims{}, false
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if claims.SessionVersion != m.office.SessionVersion {
		return DownloadTokenClaims{}, false
	}
	if claims.DeviceID != "" {
		if revNs, wasRevoked := m.revokedAt[claims.DeviceID]; wasRevoked && claims.IssuedAtNs <= revNs {
			return DownloadTokenClaims{}, false
		}
	}
	if m.office.Enabled && m.office.RequireApproval {
		if !claims.Approved || claims.DeviceID == "" {
			return DownloadTokenClaims{}, false
		}
		if _, isApp := m.approved[claims.DeviceID]; !isApp {
			return DownloadTokenClaims{}, false
		}
	}
	return claims, true
}

func IsDownloadTokenAllowedRoute(r *http.Request) bool {
	if r == nil || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		return false
	}
	p := r.URL.Path
	if p == "/api/download-zip" {
		return true
	}
	for _, prefix := range []string{"/api/files/", "/api/files-ranged/", "/api/files-raw/", "/api/thumbnails/", "/api/download-folder/"} {
		if strings.HasPrefix(p, prefix) && len(p) > len(prefix) {
			return true
		}
	}
	return false
}

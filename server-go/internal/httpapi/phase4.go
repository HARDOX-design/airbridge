package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func (s *Server) registerPhase4Routes() {
	s.mux.HandleFunc("POST /api/office/configure", s.handleOfficeConfigure)
	s.mux.HandleFunc("POST /api/office/verify-pin", s.handleOfficeVerifyPIN)
	s.mux.HandleFunc("GET /api/office/approval-status", s.handleOfficeApprovalStatus)
	s.mux.HandleFunc("POST /api/office/approve-device", s.handleOfficeApproveDevice)
	s.mux.HandleFunc("POST /api/office/kick-device", s.handleOfficeKickDevice)
	s.mux.HandleFunc("POST /api/office/pairing-code", s.handleOfficePairingCode)
	s.mux.HandleFunc("POST /api/office/redeem-code", s.handleOfficeRedeemCode)
	s.mux.HandleFunc("POST /api/office/join-ticket", s.handleOfficeJoinTicket)
	s.mux.HandleFunc("POST /api/office/redeem-ticket", s.handleOfficeRedeemTicket)
	s.mux.HandleFunc("GET /api/office/pairing-events", s.handleOfficePairingEvents)
	s.mux.HandleFunc("GET /api/office/security-audit", s.handleOfficeAudit)

	s.mux.HandleFunc("POST /api/share-links", s.handleShareCreate)
	s.mux.HandleFunc("GET /api/share-links", s.handleShareList)
	s.mux.HandleFunc("GET /api/share-links/{id}", s.handleShareGet)
	s.mux.HandleFunc("PATCH /api/share-links/{id}", s.handleSharePatch)
	s.mux.HandleFunc("DELETE /api/share-links/{id}", s.handleShareDelete)
	s.mux.HandleFunc("POST /api/share-links/{id}/requests/{requestId}/decision", s.handleShareRequestDecision)

	s.mux.HandleFunc("GET /api/share/{token}/meta", s.handleShareMeta)
	s.mux.HandleFunc("POST /api/share/{token}/verify", s.handleShareVerify)
	s.mux.HandleFunc("GET /api/share/{token}/encrypted-header", s.handleShareEncryptedHeader)
	s.mux.HandleFunc("GET /api/share/{token}/download", s.handleShareDownload)
	s.mux.HandleFunc("HEAD /api/share/{token}/download", s.handleShareDownload)
	s.mux.HandleFunc("GET /api/share/{token}/preview", s.handleSharePreview)
	s.mux.HandleFunc("HEAD /api/share/{token}/preview", s.handleSharePreview)
	s.mux.HandleFunc("GET /api/share/{token}/events", s.handleShareEvents)
	s.mux.HandleFunc("POST /api/share/{token}/request-access", s.handleShareRequestAccess)
	s.mux.HandleFunc("GET /api/share/{token}/request-status/{requestId}", s.handleShareRequestStatus)
	s.mux.HandleFunc("POST /api/share/{token}/upload", s.handleShareUpload)
}

func (s *Server) requiresAuthPath(p string) bool {
	if !strings.HasPrefix(p, "/api/") {
		return false
	}
	if p == "/api/health" || p == "/api/info" || p == "/api/update/status" || p == "/api/office/tls-cert" {
		return false
	}
	if strings.HasPrefix(p, "/api/office/verify-pin") ||
		strings.HasPrefix(p, "/api/office/redeem-code") ||
		strings.HasPrefix(p, "/api/office/redeem-ticket") ||
		strings.HasPrefix(p, "/api/office/pairing-events") ||
		strings.HasPrefix(p, "/api/office/approval-status") ||
		strings.HasPrefix(p, "/api/share/") {
		return false
	}
	return true
}

func (s *Server) isSecureCookie(r *http.Request) bool {
	return r.TLS != nil
}

func (s *Server) handleOfficeConfigure(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can configure office security"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Enabled         bool   `json:"enabled"`
		RequireApproval bool   `json:"requireApproval"`
		PIN             string `json:"pin"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	prevCfg := s.sec.OfficeStatus()
	cfg := s.sec.ConfigureOffice(body.Enabled, body.RequireApproval, body.PIN)
	peerCfg := s.sec.OfficeStatusPublic()
	s.sec.LogAudit("office_configured", clientIP(r), "Office security updated")
	s.saveConfigState()
	s.hub.BroadcastOfficeSecurity(cfg, peerCfg)
	if cfg.Enabled && cfg.SessionVersion != prevCfg.SessionVersion {
		s.hub.DisconnectNonHostPeers("office_security_updated")
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "officeSecurity": cfg})
}

func (s *Server) handleOfficeVerifyPIN(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("verify_pin", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many PIN attempts. Try again shortly."})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		PIN  string `json:"pin"`
		Name string `json:"name"`
		OS   string `json:"os"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	if !s.sec.VerifyPIN(body.PIN) {
		s.sec.LogAudit("pin_failed", ip, "Incorrect room PIN")
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid PIN"})
		return
	}

	devID := s.resolveClientDeviceID(r)
	if devID == "" {
		devID = state.GenerateID("dev")
	}
	devToken := s.sec.SignDeviceToken(devID)
	if s.verifiedCookieDeviceID(r) != devID {
		s.sec.SetCookie(w, security.DeviceCookieName, devToken, s.isSecureCookie(r))
	}
	off := s.sec.OfficeStatus()
	sid := security.NewSessionID()
	token := s.sec.SignSessionToken(devID, sid, off.SessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, token, s.isSecureCookie(r))

	if off.Enabled && off.RequireApproval && !isLoopbackRequest(r) {
		name := strings.TrimSpace(body.Name)
		if name == "" {
			name = "LAN Device"
		}
		osName := strings.TrimSpace(body.OS)
		if osName == "" {
			osName = sniffOSFromUA(r.UserAgent())
		}
		reqItem, accepted := s.sec.RequestApproval(devID, sid, name, ip, osName)
		if !accepted {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many pending approval requests"})
			return
		}
		s.sec.LogAudit("approval_requested", ip, devID)
		s.hub.Broadcast(map[string]any{
			"type":    "device_approval_requested",
			"device":  reqItem,
			"request": reqItem,
		})
		writeJSON(w, http.StatusAccepted, map[string]any{
			"success":           true,
			"deviceId":          devID,
			"deviceToken":       devToken,
			"token":             token,
			"approved":          false,
			"pendingApproval":   true,
			"isPendingApproval": true,
			"requiresApproval":  true,
		})
		return
	}

	s.sec.LogAudit("pin_verified", ip, devID)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":           true,
		"deviceId":          devID,
		"deviceToken":       devToken,
		"token":             token,
		"approved":          true,
		"pendingApproval":   false,
		"isPendingApproval": false,
	})
}

func (s *Server) handleOfficeApprovalStatus(w http.ResponseWriter, r *http.Request) {
	devID := s.resolveClientDeviceID(r)
	status, authed := s.sec.ApprovalStatus(r, isLoopbackRequest(r), devID)
	writeJSON(w, http.StatusOK, map[string]any{
		"status":     status,
		"authorized": authed,
		"approved":   authed,
		"pending":    status == "pending",
		"denied":     status == "denied",
		"expired":    status == "expired",
		"deviceId":   devID,
	})
}

func (s *Server) handleOfficeApproveDevice(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can approve devices"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		DeviceID string `json:"deviceId"`
		Approved *bool  `json:"approved"`
		Approve  *bool  `json:"approve"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil || strings.TrimSpace(body.DeviceID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "deviceId is required"})
		return
	}
	var decision *bool
	if body.Approved != nil {
		decision = body.Approved
	} else if body.Approve != nil {
		decision = body.Approve
	}
	if decision == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "approved boolean is required"})
		return
	}
	approve := *decision
	devID := strings.TrimSpace(body.DeviceID)
	s.sec.DecideApproval(devID, approve)
	s.sec.LogAudit("approval_decision", clientIP(r), devID)
	s.saveConfigState()
	status := "denied"
	if approve {
		status = "approved"
	}
	s.hub.Broadcast(map[string]any{
		"type":     "device_approval_resolved",
		"deviceId": devID,
		"approved": approve,
		"status":   status,
	})
	s.pairingSSE.emitApprovalResolved(devID, approve)
	if !approve {
		s.hub.KickDevice(devID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "deviceId": devID, "approved": approve})
}

func (s *Server) handleOfficeKickDevice(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can kick devices"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		DeviceID string `json:"deviceId"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil || strings.TrimSpace(body.DeviceID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "deviceId is required"})
		return
	}
	devID := strings.TrimSpace(body.DeviceID)
	s.sec.RevokeDevice(devID)
	s.sec.LogAudit("device_kicked", clientIP(r), devID)
	s.saveConfigState()
	s.hub.KickDevice(devID)
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "deviceId": devID})
}

func (s *Server) handleOfficePairingCode(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can create pairing codes"})
		return
	}
	code, exp := s.sec.IssuePairingCode()
	writeJSON(w, http.StatusOK, map[string]any{
		"code":      code,
		"expiresAt": exp.UnixMilli(),
	})
}

func (s *Server) handleOfficeRedeemCode(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("redeem_code", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many attempts"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Code       string `json:"code"`
		DeviceName string `json:"deviceName"`
		Name       string `json:"name"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	if !s.sec.RedeemPairingCode(body.Code) {
		s.sec.LogAudit("pairing_code_failed", ip, "Invalid or reused code")
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Invalid or expired pairing code"})
		return
	}
	devID := s.resolveClientDeviceID(r)
	if devID == "" {
		devID = state.GenerateID("dev")
	}
	devToken := s.sec.SignDeviceToken(devID)
	if s.verifiedCookieDeviceID(r) != devID {
		s.sec.SetCookie(w, security.DeviceCookieName, devToken, s.isSecureCookie(r))
	}
	devName := strings.TrimSpace(body.DeviceName)
	if devName == "" {
		devName = strings.TrimSpace(body.Name)
	}
	if devName == "" {
		devName = "LAN Device"
	}
	s.pairingSSE.emitCredentialConsumed("code", devID, devName)
	s.hub.Broadcast(map[string]any{
		"type":       "pairing_credential_consumed",
		"kind":       "code",
		"deviceName": devName,
		"consumedAt": time.Now().UnixMilli(),
	})
	off := s.sec.OfficeStatus()
	sid := security.NewSessionID()
	tok := s.sec.SignSessionToken(devID, sid, off.SessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, tok, s.isSecureCookie(r))
	// A host-issued single-use 6-digit pairing code grants session approval directly (matching Node).
	s.sec.ApproveSession(sid)
	s.sec.DecideApproval(devID, true)
	s.saveConfigState()
	s.sec.LogAudit("pairing_code_redeemed", ip, devID)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":           true,
		"deviceId":          devID,
		"deviceToken":       devToken,
		"token":             tok,
		"approved":          true,
		"pendingApproval":   false,
		"isPendingApproval": false,
	})
}

const (
	maxPairingSSEClientsTotal   = 64
	maxPairingSSEClientsPerIP   = 6
	pairingSSEHeartbeatInterval = 25 * time.Second
)

type pairingSSEEvent struct {
	Event   string
	Payload map[string]any
}

type pairingSSEClient struct {
	ch       chan pairingSSEEvent
	isHost   bool
	deviceID string
	ip       string
}

type pairingSSEBroker struct {
	mu          sync.Mutex
	hostClients map[*pairingSSEClient]struct{}
	peerClients map[string]map[*pairingSSEClient]struct{}
	byIP        map[string]int
	total       int
	maxTotal    int
	maxPerIP    int
}

func newPairingSSEBroker(maxTotal, maxPerIP int) *pairingSSEBroker {
	if maxTotal <= 0 {
		maxTotal = maxPairingSSEClientsTotal
	}
	if maxPerIP <= 0 {
		maxPerIP = maxPairingSSEClientsPerIP
	}
	return &pairingSSEBroker{
		hostClients: make(map[*pairingSSEClient]struct{}),
		peerClients: make(map[string]map[*pairingSSEClient]struct{}),
		byIP:        make(map[string]int),
		maxTotal:    maxTotal,
		maxPerIP:    maxPerIP,
	}
}

func (b *pairingSSEBroker) subscribe(isHost bool, deviceID, ip string) (*pairingSSEClient, func(), bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.total >= b.maxTotal || b.byIP[ip] >= b.maxPerIP {
		return nil, nil, false
	}
	c := &pairingSSEClient{
		ch:       make(chan pairingSSEEvent, 16),
		isHost:   isHost,
		deviceID: deviceID,
		ip:       ip,
	}
	b.total++
	b.byIP[ip]++
	if isHost {
		b.hostClients[c] = struct{}{}
	} else {
		peers, ok := b.peerClients[deviceID]
		if !ok {
			peers = make(map[*pairingSSEClient]struct{})
			b.peerClients[deviceID] = peers
		}
		peers[c] = struct{}{}
	}
	var once sync.Once
	unsubscribe := func() {
		once.Do(func() {
			b.mu.Lock()
			defer b.mu.Unlock()
			if c.isHost {
				delete(b.hostClients, c)
			} else if peers, ok := b.peerClients[c.deviceID]; ok {
				delete(peers, c)
				if len(peers) == 0 {
					delete(b.peerClients, c.deviceID)
				}
			}
			if b.total > 0 {
				b.total--
			}
			if rem := b.byIP[c.ip] - 1; rem <= 0 {
				delete(b.byIP, c.ip)
			} else {
				b.byIP[c.ip] = rem
			}
		})
	}
	return c, unsubscribe, true
}

func (b *pairingSSEBroker) emitCredentialConsumed(credentialType, deviceID, deviceName string) {
	if b == nil {
		return
	}
	payload := map[string]any{
		"credentialType": credentialType,
		"consumedAt":     time.Now().UnixMilli(),
	}
	if deviceID != "" {
		payload["deviceId"] = deviceID
	}
	if deviceName != "" {
		payload["deviceName"] = deviceName
	}
	ev := pairingSSEEvent{Event: "credential_consumed", Payload: payload}
	b.mu.Lock()
	defer b.mu.Unlock()
	for c := range b.hostClients {
		select {
		case c.ch <- ev:
		default:
		}
	}
}

func (b *pairingSSEBroker) emitApprovalResolved(deviceID string, approved bool) {
	if b == nil || deviceID == "" {
		return
	}
	status := "denied"
	if approved {
		status = "approved"
	}
	ev := pairingSSEEvent{
		Event: "approval_resolved",
		Payload: map[string]any{
			"deviceId":   deviceID,
			"approved":   approved,
			"status":     status,
			"resolvedAt": time.Now().UnixMilli(),
		},
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for c := range b.peerClients[deviceID] {
		select {
		case c.ch <- ev:
		default:
		}
	}
}

func (s *Server) handleOfficeJoinTicket(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can generate QR join tickets"})
		return
	}
	ttl := security.DefaultJoinTicketTTL
	ticket, exp := s.sec.IssueJoinTicket(ttl)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"ticket":      ticket,
		"expiresInMs": ttl.Milliseconds(),
		"expiresAt":   exp.UnixMilli(),
	})
}

func (s *Server) handleOfficeRedeemTicket(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("redeem_ticket", ip, 20, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many attempts"})
		return
	}
	var body struct {
		Ticket     string `json:"ticket"`
		DeviceName string `json:"deviceName"`
		Name       string `json:"name"`
		OS         string `json:"os"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	if !s.sec.RedeemJoinTicket(body.Ticket) {
		s.sec.LogAudit("ticket_rejected", ip, "Invalid, expired, or already-used QR join ticket")
		writeJSON(w, http.StatusUnauthorized, map[string]any{
			"error":     "QR join ticket is invalid, expired, or already used",
			"errorCode": "OFFICE_QR_TICKET_INVALID",
		})
		return
	}

	devID := s.resolveClientDeviceID(r)
	if devID == "" {
		devID = state.GenerateID("dev")
	}
	devToken := s.sec.SignDeviceToken(devID)
	if s.verifiedCookieDeviceID(r) != devID {
		s.sec.SetCookie(w, security.DeviceCookieName, devToken, s.isSecureCookie(r))
	}

	devName := strings.TrimSpace(body.DeviceName)
	if devName == "" {
		devName = strings.TrimSpace(body.Name)
	}
	if devName == "" {
		devName = "LAN Device"
	}

	s.pairingSSE.emitCredentialConsumed("ticket", devID, devName)
	s.hub.Broadcast(map[string]any{
		"type":       "pairing_credential_consumed",
		"kind":       "ticket",
		"deviceName": devName,
		"consumedAt": time.Now().UnixMilli(),
	})

	off := s.sec.OfficeStatus()
	alreadyAuthed, _ := s.sec.IsAuthorized(r, isLoopbackRequest(r), devID)
	sid := security.NewSessionID()
	tok := s.sec.SignSessionToken(devID, sid, off.SessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, tok, s.isSecureCookie(r))

	if off.Enabled && off.RequireApproval && !isLoopbackRequest(r) {
		if alreadyAuthed {
			s.sec.ApproveSession(sid)
			s.sec.LogAudit("ticket_redeemed", ip, devID)
			writeJSON(w, http.StatusOK, map[string]any{
				"success":           true,
				"enabled":           true,
				"deviceId":          devID,
				"deviceToken":       devToken,
				"token":             tok,
				"approved":          true,
				"pendingApproval":   false,
				"isPendingApproval": false,
			})
			return
		}
		osName := strings.TrimSpace(body.OS)
		if osName == "" {
			osName = sniffOSFromUA(r.UserAgent())
		}
		reqItem, accepted := s.sec.RequestApproval(devID, sid, devName, ip, osName)
		if !accepted {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many pending approval requests"})
			return
		}
		s.sec.LogAudit("ticket_redeemed_pending", ip, devID)
		s.hub.Broadcast(map[string]any{
			"type":    "device_approval_requested",
			"device":  reqItem,
			"request": reqItem,
		})
		writeJSON(w, http.StatusAccepted, map[string]any{
			"success":           true,
			"enabled":           true,
			"deviceId":          devID,
			"deviceToken":       devToken,
			"token":             tok,
			"approved":          false,
			"pendingApproval":   true,
			"isPendingApproval": true,
			"requiresApproval":  true,
			"statusCode":        "OFFICE_QR_TICKET_PENDING_APPROVAL",
			"message":           "QR join ticket verified. Waiting for host approval.",
		})
		return
	}

	s.sec.LogAudit("ticket_redeemed", ip, devID)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":           true,
		"enabled":           off.Enabled,
		"deviceId":          devID,
		"deviceToken":       devToken,
		"token":             tok,
		"approved":          true,
		"pendingApproval":   false,
		"isPendingApproval": false,
	})
}

func (s *Server) handleOfficePairingEvents(w http.ResponseWriter, r *http.Request) {
	isHost := s.isVerifiedHostRequest(r)
	devID := ""
	if !isHost {
		devID = s.resolveClientDeviceID(r)
	}
	if !isHost && devID == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error": "Verified device identity or host authentication required",
		})
		return
	}

	ip := clientIP(r)
	client, unsubscribe, ok := s.pairingSSE.subscribe(isHost, devID, ip)
	if !ok {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{
			"error": "Too many active pairing event streams",
		})
		return
	}
	defer unsubscribe()

	flusher, canFlush := w.(http.Flusher)
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate, private")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	if _, err := io.WriteString(w, ": connected\n\n"); err != nil {
		return
	}
	if canFlush {
		flusher.Flush()
	}

	// Immediately flush resolved approval status for peers to close any connect race.
	if !isHost && devID != "" {
		status, authed := s.sec.ApprovalStatus(r, false, devID)
		if authed {
			if !writeNamedSSEFrame(w, "approval_resolved", map[string]any{
				"deviceId":   devID,
				"approved":   true,
				"status":     "approved",
				"resolvedAt": time.Now().UnixMilli(),
			}) {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		} else if status == "denied" {
			if !writeNamedSSEFrame(w, "approval_resolved", map[string]any{
				"deviceId":   devID,
				"approved":   false,
				"status":     "denied",
				"resolvedAt": time.Now().UnixMilli(),
			}) {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		}
	}

	heartbeat := time.NewTicker(pairingSSEHeartbeatInterval)
	defer heartbeat.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case ev := <-client.ch:
			if !writeNamedSSEFrame(w, ev.Event, ev.Payload) {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		case <-heartbeat.C:
			if _, err := io.WriteString(w, ": heartbeat\n\n"); err != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		}
	}
}

func writeNamedSSEFrame(w http.ResponseWriter, eventName string, payload map[string]any) bool {
	data, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	if _, err := io.WriteString(w, "event: "+eventName+"\ndata: "+string(data)+"\n\n"); err != nil {
		return false
	}
	return true
}

func (s *Server) handleOfficeAudit(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can view security audit logs"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"events": s.sec.AuditLog()})
}

func (s *Server) handleShareCreate(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can create share links"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Mode           string   `json:"mode"`
		Name           string   `json:"name"`
		Path           string   `json:"path"`
		Paths          []string `json:"paths"`
		PIN            string   `json:"pin"`
		RequirePIN     *bool    `json:"requirePin"`
		MaxDownloads   *int     `json:"maxDownloads"`
		SingleUse      bool     `json:"singleUse"`
		AutoAccept     *bool    `json:"autoAccept"`
		ExpiresIn      string   `json:"expiresIn"`
		ExpiresMinutes int      `json:"expiresMinutes"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 256*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	mode := "send"
	if strings.EqualFold(strings.TrimSpace(body.Mode), "receive") {
		mode = "receive"
	}

	requirePIN := strings.TrimSpace(body.PIN) != ""
	if body.RequirePIN != nil {
		requirePIN = *body.RequirePIN
	}
	maxDL := 0
	if body.MaxDownloads != nil {
		maxDL = *body.MaxDownloads
	}
	autoAccept := true
	if body.AutoAccept != nil {
		autoAccept = *body.AutoAccept
	}

	if mode == "receive" {
		link, err := s.shares.CreateFromOptions(share.CreateOptions{
			Mode:           "receive",
			Name:           strings.TrimSpace(body.Name),
			PIN:            strings.TrimSpace(body.PIN),
			RequirePIN:     requirePIN,
			MaxDownloads:   maxDL,
			SingleUse:      body.SingleUse,
			AutoAccept:     autoAccept,
			ExpiresIn:      body.ExpiresIn,
			ExpiresMinutes: body.ExpiresMinutes,
		})
		if err != nil {
			if errors.Is(err, share.ErrInvalidPIN) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error(), "errorCode": "SHARE_INVALID_PIN_FORMAT"})
				return
			}
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		store, release := s.acquireStore()
		err = store.EnsureDir(link.DropFolder)
		release()
		if err != nil {
			_, _ = s.shares.Delete(link.ID)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to create drop folder"})
			return
		}
		s.saveConfigState()
		s.hub.Broadcast(map[string]any{
			"type":   "share_links_updated",
			"action": "created",
			"id":     link.ID,
			"path":   link.Path,
		})
		writeJSON(w, http.StatusCreated, s.shareLinkResponse(*link))
		return
	}

	rawPaths := make([]string, 0, len(body.Paths)+1)
	if len(body.Paths) > 0 {
		for _, p := range body.Paths {
			if trimmed := strings.TrimSpace(p); trimmed != "" {
				rawPaths = append(rawPaths, trimmed)
			}
		}
	} else if trimmed := strings.TrimSpace(body.Path); trimmed != "" {
		rawPaths = append(rawPaths, trimmed)
	}
	if len(rawPaths) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path is required", "errorCode": "SHARE_TARGET_PATH_REQUIRED"})
		return
	}
	if len(rawPaths) > share.MaxBundleItems {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":     fmt.Sprintf("Cannot share more than %d items in one bundle", share.MaxBundleItems),
			"errorCode": "SHARE_BUNDLE_TOO_MANY_ITEMS",
			"maxItems":  share.MaxBundleItems,
		})
		return
	}

	store, release := s.acquireStore()
	defer release()

	items := make([]share.LinkItem, 0, len(rawPaths))
	seen := make(map[string]struct{}, len(rawPaths))
	for _, targetPath := range rawPaths {
		st, err := store.StatEntry(targetPath)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
		if !st.Exists {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "File or folder not found"})
			return
		}
		canon := share.NormalizeCanonicalRelPath(st.Path)
		if _, dup := seen[canon]; dup {
			continue
		}
		seen[canon] = struct{}{}
		var fc *int
		if st.IsDirectory {
			v := st.FileCount
			fc = &v
		}
		items = append(items, share.LinkItem{
			Index:       len(items),
			RelPath:     canon,
			Name:        path.Base(canon),
			IsDirectory: st.IsDirectory,
			Size:        st.Size,
			FileCount:   fc,
		})
	}
	if len(items) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path is required"})
		return
	}

	link, err := s.shares.CreateFromOptions(share.CreateOptions{
		Mode:           "send",
		Items:          items,
		Name:           strings.TrimSpace(body.Name),
		PIN:            strings.TrimSpace(body.PIN),
		RequirePIN:     requirePIN,
		MaxDownloads:   maxDL,
		SingleUse:      body.SingleUse,
		AutoAccept:     autoAccept,
		ExpiresIn:      body.ExpiresIn,
		ExpiresMinutes: body.ExpiresMinutes,
	})
	if err != nil {
		if errors.Is(err, share.ErrInvalidPIN) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error(), "errorCode": "SHARE_INVALID_PIN_FORMAT"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	s.saveConfigState()
	s.hub.Broadcast(map[string]any{
		"type":   "share_links_updated",
		"action": "created",
		"id":     link.ID,
		"path":   link.Path,
	})
	writeJSON(w, http.StatusCreated, s.shareLinkResponse(*link))
}

func (s *Server) shareLinkResponse(l share.Link) map[string]any {
	var maxDL any
	if l.MaxDownloads > 0 {
		maxDL = l.MaxDownloads
	}
	pending := s.shares.PendingRequestsForOwner(l.ID)
	if pending == nil {
		pending = []share.OwnerAccessRequest{}
	}
	return map[string]any{
		"success":         true,
		"link":            l,
		"id":              l.ID,
		"token":           l.Token,
		"sharePath":       l.SharePath,
		"mode":            l.Mode,
		"path":            l.Path,
		"items":           l.Items(),
		"isBundle":        l.IsBundle,
		"dropFolder":      l.DropFolderPtr(),
		"name":            l.Name,
		"isDirectory":     l.IsDirectory,
		"size":            l.Size,
		"fileCount":       l.FileCount,
		"createdAt":       l.CreatedAt,
		"expiresAt":       l.ExpiresAt,
		"expiresIn":       l.ExpiresIn,
		"requiresPin":     l.RequiresPIN,
		"requirePin":      l.RequiresPIN,
		"pin":             l.HostPIN(),
		"maxDownloads":    maxDL,
		"singleUse":       l.SingleUse,
		"autoAccept":      l.AutoAccept,
		"downloadCount":   l.DownloadCount,
		"uploadCount":     l.UploadCount,
		"pendingRequests": pending,
		"revoked":         l.Revoked,
	}
}

func (s *Server) handleShareList(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can list share links"})
		return
	}
	filterMode := strings.TrimSpace(r.URL.Query().Get("mode"))
	filterPath := strings.TrimSpace(r.URL.Query().Get("path"))
	raw := s.shares.ListFiltered(filterMode, filterPath)
	links := make([]map[string]any, 0, len(raw))
	for _, l := range raw {
		links = append(links, s.shareLinkResponse(l))
	}
	writeJSON(w, http.StatusOK, map[string]any{"links": links})
}

func (s *Server) handleShareGet(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	l, ok := s.shares.GetByID(r.PathValue("id"))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	writeJSON(w, http.StatusOK, s.shareLinkResponse(l))
}

type nullableInt struct {
	Set   bool
	Valid bool
	Value int
}

func (n *nullableInt) UnmarshalJSON(data []byte) error {
	n.Set = true
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		n.Valid = false
		n.Value = 0
		return nil
	}
	var v int
	if err := json.Unmarshal(trimmed, &v); err != nil {
		return err
	}
	n.Valid = true
	n.Value = v
	return nil
}

func (s *Server) handleSharePatch(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Revoked       *bool       `json:"revoked"`
		ExpiresIn     *string     `json:"expiresIn"`
		RequirePIN    *bool       `json:"requirePin"`
		PIN           *string     `json:"pin"`
		RegeneratePIN bool        `json:"regeneratePin"`
		MaxDownloads  nullableInt `json:"maxDownloads"`
		SingleUse     *bool       `json:"singleUse"`
		AutoAccept    *bool       `json:"autoAccept"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	var maxDownloadsPtr *int
	clearMaxDownloads := false
	if body.MaxDownloads.Set {
		if !body.MaxDownloads.Valid || body.MaxDownloads.Value <= 0 {
			clearMaxDownloads = true
		} else {
			v := body.MaxDownloads.Value
			maxDownloadsPtr = &v
		}
	}
	res, ok := s.shares.UpdateWithMeta(r.PathValue("id"), share.UpdateParams{
		Revoked:           body.Revoked,
		ExpiresIn:         body.ExpiresIn,
		RequirePIN:        body.RequirePIN,
		PIN:               body.PIN,
		RegeneratePIN:     body.RegeneratePIN,
		MaxDownloads:      maxDownloadsPtr,
		ClearMaxDownloads: clearMaxDownloads,
		SingleUse:         body.SingleUse,
		AutoAccept:        body.AutoAccept,
	})
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	updated := res.Link
	s.saveConfigState()
	s.hub.Broadcast(map[string]any{
		"type":   "share_links_updated",
		"action": "updated",
		"id":     updated.ID,
		"path":   updated.Path,
	})

	if res.RevokedChanged {
		s.shares.NotifySSE(updated.ID, map[string]any{
			"status": "revoked",
			"mode":   updated.Mode,
		}, true)
	} else if res.PINChanged || res.ExpiryChanged || res.SingleUseChanged || res.MaxDownloadsChanged || res.AutoAcceptChanged {
		var maxDL any
		if updated.MaxDownloads > 0 {
			maxDL = updated.MaxDownloads
		}
		status := "updated"
		if res.PINChanged {
			status = "pin_updated"
		}
		s.shares.NotifySSE(updated.ID, map[string]any{
			"status":       status,
			"requirePin":   updated.RequiresPIN,
			"expiresAt":    updated.ExpiresAt,
			"maxDownloads": maxDL,
			"singleUse":    updated.SingleUse,
			"autoAccept":   updated.AutoAccept,
		}, false)
	}
	writeJSON(w, http.StatusOK, s.shareLinkResponse(updated))
}

func (s *Server) handleShareDelete(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	deleted, ok := s.shares.Delete(r.PathValue("id"))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	s.saveConfigState()
	s.hub.Broadcast(map[string]any{
		"type":   "share_links_updated",
		"action": "revoked",
		"id":     deleted.ID,
		"path":   deleted.Path,
	})
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "id": deleted.ID})
}

func (s *Server) handleShareRequestDecision(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can decide share access requests"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Decision string `json:"decision"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	reqRec, link, err := s.shares.DecideAccessRequest(r.PathValue("id"), r.PathValue("requestId"), body.Decision)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	s.hub.Broadcast(map[string]any{
		"type":   "share_links_updated",
		"action": "updated",
		"id":     link.ID,
		"path":   link.Path,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"request": reqRec,
		"link":    s.shareLinkResponse(link),
	})
}

func (s *Server) handleShareMeta(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		mode := ""
		if inactiveLink, ok := s.shares.GetLinkByToken(tok); ok {
			mode = inactiveLink.Mode
		}
		writeShareErrWithMode(w, err, mode)
		return
	}
	meta, err := s.shares.Meta(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if meta.RequiresPIN {
		meta.Verified = s.checkShareAccess(r, link)
	}
	if rt := s.activeRuntimePorts(); rt.HTTPSPort != nil && *rt.HTTPSPort > 0 {
		p := *rt.HTTPSPort
		meta.HTTPSPort = &p
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleShareVerify(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("share_verify", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many PIN attempts"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		PIN string `json:"pin"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	link, err := s.shares.VerifyPIN(r.PathValue("token"), body.PIN)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	accessTok := s.sec.SignToken("share:"+link.ID, link.Token, link.PINVersion)
	http.SetCookie(w, &http.Cookie{
		Name:     "airbridge_share_" + link.ID,
		Value:    accessTok,
		Path:     "/api/share/" + url.PathEscape(link.Token),
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   s.isSecureCookie(r),
		MaxAge:   900,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"verified":    true,
		"accessToken": accessTok,
	})
}

func (s *Server) checkShareAccess(r *http.Request, link share.Link) bool {
	if !link.RequiresPIN {
		return true
	}
	tok := r.URL.Query().Get("access")
	if tok == "" {
		tok = r.Header.Get("x-airbridge-share-access")
	}
	if tok == "" {
		tok = r.Header.Get("X-Share-Access-Token")
	}
	if tok == "" {
		if c, err := r.Cookie("airbridge_share_" + link.ID); err == nil {
			tok = c.Value
		}
	}
	subj, ver, ok := s.sec.VerifyToken(tok, "share:"+link.ID)
	return ok && subj == link.Token && ver == link.PINVersion
}

func extractShareApprovalToken(r *http.Request) string {
	if tok := strings.TrimSpace(r.URL.Query().Get("approval")); tok != "" {
		return tok
	}
	if tok := strings.TrimSpace(r.Header.Get("x-airbridge-share-approval")); tok != "" {
		return tok
	}
	return strings.TrimSpace(r.Header.Get("X-Airbridge-Share-Approval"))
}

func parseRequestedItemIndex(r *http.Request, itemCount int) (*int, bool) {
	raw := strings.TrimSpace(r.URL.Query().Get("item"))
	if raw == "" {
		return nil, true
	}
	idx, err := strconv.Atoi(raw)
	if err != nil || idx < 0 || idx >= itemCount {
		return nil, false
	}
	return &idx, true
}

func (s *Server) notifyTransferConsumed(consumed share.Link) {
	var maxDL any
	if consumed.MaxDownloads > 0 {
		maxDL = consumed.MaxDownloads
	}
	if consumed.IsExhausted() {
		payload := map[string]any{
			"status":       "exhausted",
			"mode":         consumed.Mode,
			"maxDownloads": maxDL,
			"singleUse":    consumed.SingleUse,
		}
		if consumed.Mode == "receive" {
			payload["uploadCount"] = consumed.UploadCount
		} else {
			payload["downloadCount"] = consumed.DownloadCount
		}
		s.shares.NotifySSE(consumed.ID, payload, true)
		return
	}
	if consumed.MaxDownloads > 0 {
		payload := map[string]any{
			"status":       "updated",
			"maxDownloads": maxDL,
		}
		if consumed.Mode == "receive" {
			payload["uploadCount"] = consumed.UploadCount
		} else {
			payload["downloadCount"] = consumed.DownloadCount
		}
		s.shares.NotifySSE(consumed.ID, payload, false)
	}
}

func (s *Server) handleShareRequestAccess(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("share_req_access", ip, 60, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many access requests"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	tok := r.PathValue("token")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Share PIN verification required", "requirePin": true})
		return
	}

	var body struct {
		Action      string   `json:"action"`
		ItemIndex   *int     `json:"itemIndex"`
		DeviceLabel string   `json:"deviceLabel"`
		FileNames   []string `json:"fileNames"`
		FileCount   *int     `json:"fileCount"`
		TotalSize   int64    `json:"totalSize"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 256*1024)).Decode(&body)

	action := "download"
	if link.Mode == "receive" {
		action = "upload"
	}

	var itemIdx *int
	var summary string
	var manifest *share.UploadManifest

	if action == "download" {
		items := link.Items()
		if body.ItemIndex != nil {
			idx := *body.ItemIndex
			if idx < 0 || idx >= len(items) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid item index", "errorCode": "SHARE_INVALID_ITEM_INDEX"})
				return
			}
			itemIdx = &idx
			summary = fmt.Sprintf("%s (%s)", items[idx].Name, formatBytesCompact(items[idx].Size))
		} else if link.IsBundle {
			noun := "files"
			if len(items) == 1 {
				noun = "file"
			}
			summary = fmt.Sprintf("Download All (%d %s)", len(items), noun)
		} else if len(items) > 0 {
			summary = fmt.Sprintf("%s (%s)", items[0].Name, formatBytesCompact(items[0].Size))
		}
	} else {
		if len(body.FileNames) > 0 || body.TotalSize < 0 || body.FileCount != nil {
			m, mErr := share.NormalizeUploadManifest(body.FileNames, body.FileCount, body.TotalSize)
			if mErr != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": mErr.Error(), "errorCode": "SHARE_INVALID_UPLOAD_MANIFEST"})
				return
			}
			manifest = m
			if m.FileCount == 1 && len(m.Files) == 1 {
				summary = fmt.Sprintf("Upload %s (%s)", m.Files[0], formatBytesCompact(m.TotalSize))
			} else {
				summary = fmt.Sprintf("Upload %d files (%s)", m.FileCount, formatBytesCompact(m.TotalSize))
			}
		} else {
			summary = "Upload files"
		}
	}

	deviceLabel := strings.TrimSpace(body.DeviceLabel)
	if deviceLabel == "" {
		deviceLabel = sniffOSFromUA(r.UserAgent())
	}

	guestReq, updatedLink, err := s.shares.CreateAccessRequest(tok, ip, deviceLabel, action, itemIdx, summary, manifest)
	if err != nil {
		writeShareErr(w, err)
		return
	}

	broadcastPayload := map[string]any{
		"type":   "share_links_updated",
		"action": "updated",
		"id":     updatedLink.ID,
		"path":   updatedLink.Path,
	}
	if guestReq.Status == "pending" {
		broadcastPayload["pendingRequest"] = map[string]any{
			"requestId":   guestReq.RequestID,
			"deviceLabel": deviceLabel,
			"action":      action,
			"summary":     summary,
		}
	}
	s.hub.Broadcast(broadcastPayload)

	status := http.StatusAccepted
	if guestReq.Status == "approved" {
		status = http.StatusOK
	}
	writeJSON(w, status, guestReq)
}

func (s *Server) handleShareRequestStatus(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Share PIN verification required", "requirePin": true})
		return
	}
	statusRes, err := s.shares.GetAccessRequestStatus(tok, r.PathValue("requestId"), clientIP(r))
	if err != nil {
		writeShareErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, statusRes)
}

func (s *Server) handleShareEvents(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	acceptsSSE := strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		if acceptsSSE && (errors.Is(err, share.ErrRevoked) || errors.Is(err, share.ErrExpired) || errors.Is(err, share.ErrExhausted)) {
			statusName := "revoked"
			if errors.Is(err, share.ErrExpired) {
				statusName = "expired"
			} else if errors.Is(err, share.ErrExhausted) {
				statusName = "exhausted"
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Connection", "keep-alive")
			w.Header().Set("X-Accel-Buffering", "no")
			w.WriteHeader(http.StatusOK)
			writeSSEFrame(w, map[string]any{"status": statusName})
			return
		}
		writeShareErr(w, err)
		return
	}

	ch, unsubscribe, subErr := s.shares.SubscribeSSE(link.ID, clientIP(r))
	if subErr != nil {
		writeShareErr(w, subErr)
		return
	}
	defer unsubscribe()

	flusher, canFlush := w.(http.Flusher)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, ": connected\n\n")
	if canFlush {
		flusher.Flush()
	}

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	var expiryTimer *time.Timer
	var expiryCh <-chan time.Time
	resetExpiryTimer := func(expiresAt int64) {
		if expiryTimer != nil {
			if !expiryTimer.Stop() {
				select {
				case <-expiryTimer.C:
				default:
				}
			}
			expiryTimer = nil
			expiryCh = nil
		}
		if expiresAt > 0 {
			wait := time.Until(time.UnixMilli(expiresAt))
			if wait < 0 {
				wait = 0
			}
			expiryTimer = time.NewTimer(wait)
			expiryCh = expiryTimer.C
		}
	}
	resetExpiryTimer(link.ExpiresAt)
	defer func() {
		if expiryTimer != nil {
			expiryTimer.Stop()
		}
	}()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-ch:
			if !ok {
				return
			}
			if !writeSSEFrame(w, ev.Payload) {
				return
			}
			if canFlush {
				flusher.Flush()
			}
			if ev.Close {
				return
			}
			if expVal, hasExp := ev.Payload["expiresAt"]; hasExp {
				if expMs, ok := expVal.(int64); ok {
					resetExpiryTimer(expMs)
				}
			}
		case <-heartbeat.C:
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		case <-expiryCh:
			if cur, exists := s.shares.GetByID(link.ID); exists && !cur.Revoked && (cur.ExpiresAt == 0 || time.Now().UnixMilli() < cur.ExpiresAt) {
				resetExpiryTimer(cur.ExpiresAt)
				continue
			}
			writeSSEFrame(w, map[string]any{"status": "expired", "mode": link.Mode})
			if canFlush {
				flusher.Flush()
			}
			return
		}
	}
}

func writeSSEFrame(w http.ResponseWriter, payload map[string]any) bool {
	data, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	if _, err := io.WriteString(w, "event: status\ndata: "+string(data)+"\n\n"); err != nil {
		return false
	}
	return true
}

func (s *Server) handleShareEncryptedHeader(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("enc_hdr", ip, 30, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Rate limit exceeded"})
		return
	}
	link, err := s.shares.ValidateActive(r.PathValue("token"))
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if link.Mode == "receive" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "This link is configured for receiving uploads only"})
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Share PIN verification required"})
		return
	}
	items := link.Items()
	itemIdx, ok := parseRequestedItemIndex(r, len(items))
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid item index", "status": "bad_request"})
		return
	}
	if link.IsBundle && len(items) > 1 && itemIdx == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Specify an item index to read an encrypted header in a bundle", "status": "bad_request"})
		return
	}
	if !link.AutoAccept {
		approvalTok := extractShareApprovalToken(r)
		if !s.shares.VerifyApprovalToken(approvalTok, link.ID, ip, "download", itemIdx) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Host approval required before downloading", "status": "approval_required"})
			return
		}
	}
	target := items[0]
	if itemIdx != nil {
		target = items[*itemIdx]
	}

	store, release := s.acquireStore()
	defer release()
	prefix, err := share.ReadABENC2HeaderPrefixForPath(store, target.RelPath, target.Name, target.IsDirectory)
	if err != nil {
		switch {
		case errors.Is(err, share.ErrIsDir), errors.Is(err, share.ErrCorruptHdr):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		case errors.Is(err, share.ErrNotAbenc), errors.Is(err, share.ErrNotAbenc2):
			writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": err.Error()})
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to read encrypted header"})
		}
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(prefix)
}

func (s *Server) handleSharePreview(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if link.Mode == "receive" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "This link is configured for receiving uploads only"})
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Share PIN verification required", "requirePin": true})
		return
	}
	if link.SingleUse || link.MaxDownloads > 0 {
		msg := "Inline preview is disabled for download-limited share links"
		if link.SingleUse || link.MaxDownloads == 1 {
			msg = "Inline preview is disabled for single-use share links"
		}
		writeJSON(w, http.StatusForbidden, map[string]string{"status": "preview_disabled", "error": msg})
		return
	}
	if !link.AutoAccept {
		writeJSON(w, http.StatusForbidden, map[string]string{"status": "approval_required", "error": "Host approval is required before previewing"})
		return
	}

	items := link.Items()
	itemIdx, ok := parseRequestedItemIndex(r, len(items))
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Invalid item index"})
		return
	}
	if link.IsBundle && len(items) > 1 && itemIdx == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Specify an item index to preview a file in a bundle"})
		return
	}
	if len(items) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		return
	}
	target := items[0]
	if itemIdx != nil {
		target = items[*itemIdx]
	}
	if target.IsDirectory {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Folders cannot be previewed inline"})
		return
	}
	if strings.HasSuffix(strings.ToLower(strings.TrimSpace(target.Name)), ".abenc") {
		writeJSON(w, http.StatusForbidden, map[string]string{"status": "preview_disabled", "error": "Encrypted files cannot be previewed inline"})
		return
	}

	store, release := s.acquireStore()
	defer release()
	f, info, baseName, err := store.OpenFile(target.RelPath)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		return
	}
	defer f.Close()

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "sandbox")
	w.Header().Set("Content-Disposition", `inline; filename="`+strings.ReplaceAll(baseName, `"`, "_")+`"`)
	http.ServeContent(w, r, baseName, info.ModTime(), f)
}

func (s *Server) handleShareDownload(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if link.Mode == "receive" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "This link is configured for receiving uploads only"})
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Share PIN verification required"})
		return
	}

	items := link.Items()
	itemIdx, ok := parseRequestedItemIndex(r, len(items))
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Invalid item index"})
		return
	}
	if !link.AutoAccept {
		approvalTok := extractShareApprovalToken(r)
		if !s.shares.VerifyApprovalToken(approvalTok, link.ID, clientIP(r), "download", itemIdx) {
			writeJSON(w, http.StatusForbidden, map[string]string{
				"error":     "Host approval required before downloading",
				"status":    "approval_required",
				"errorCode": "SHARE_APPROVAL_REQUIRED",
			})
			return
		}
	}

	store, release := s.acquireStore()
	defer release()

	// Full bundle download (multi-item ZIP)
	if itemIdx == nil && link.IsBundle && len(items) > 1 {
		rawPaths := make([]string, 0, len(items))
		for _, it := range items {
			rawPaths = append(rawPaths, it.RelPath)
		}
		plan, err := store.PlanBatchPaths(rawPaths)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
			return
		}
		if len(plan.Entries) == 0 {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "No files available in shared bundle"})
			return
		}
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Type", "application/zip")
			w.Header().Set("Content-Length", strconv.FormatInt(plan.TotalSize, 10))
			w.WriteHeader(http.StatusOK)
			return
		}
		consumed, err := s.shares.ConsumeDownload(tok)
		if err != nil {
			writeShareErr(w, err)
			return
		}
		s.saveConfigState()
		s.hub.Broadcast(map[string]any{
			"type":          "share_links_updated",
			"action":        "consumed",
			"id":            consumed.ID,
			"path":          consumed.Path,
			"downloadCount": consumed.DownloadCount,
		})
		s.notifyTransferConsumed(consumed)
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Length", strconv.FormatInt(plan.TotalSize, 10))
		w.Header().Set("Content-Disposition", `attachment; filename="AirBridge_Share_`+strings.ReplaceAll(consumed.ID, `"`, "_")+`.zip"`)
		w.Header().Set("Cache-Control", "no-store")
		_ = store.StreamPlannedZip(s.rateLimiter.WrapWriter(r.Context(), w), plan)
		return
	}

	if len(items) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		return
	}
	target := items[0]
	if itemIdx != nil {
		target = items[*itemIdx]
	}

	if target.IsDirectory {
		plan, err := store.PlanFolderZip(target.RelPath)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
			return
		}
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Type", "application/zip")
			w.Header().Set("Content-Length", strconv.FormatInt(plan.TotalSize, 10))
			w.WriteHeader(http.StatusOK)
			return
		}
		consumed, err := s.shares.ConsumeDownload(tok)
		if err != nil {
			writeShareErr(w, err)
			return
		}
		s.saveConfigState()
		s.hub.Broadcast(map[string]any{
			"type":          "share_links_updated",
			"action":        "consumed",
			"id":            consumed.ID,
			"path":          consumed.Path,
			"downloadCount": consumed.DownloadCount,
		})
		s.notifyTransferConsumed(consumed)
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Length", strconv.FormatInt(plan.TotalSize, 10))
		w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(target.Name, `"`, "_")+`.zip"`)
		w.Header().Set("Cache-Control", "no-store")
		_ = store.StreamPlannedZip(s.rateLimiter.WrapWriter(r.Context(), w), plan)
		return
	}

	f, info, baseName, err := store.OpenFile(target.RelPath)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		return
	}
	defer f.Close()
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(baseName, `"`, "_")+`"`)
		http.ServeContent(w, r, baseName, info.ModTime(), f)
		return
	}
	consumed, err := s.shares.ConsumeDownload(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	s.saveConfigState()
	s.hub.Broadcast(map[string]any{
		"type":          "share_links_updated",
		"action":        "consumed",
		"id":            consumed.ID,
		"path":          consumed.Path,
		"downloadCount": consumed.DownloadCount,
	})
	s.notifyTransferConsumed(consumed)
	w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(baseName, `"`, "_")+`"`)
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, baseName, info.ModTime(), f)
}

func (s *Server) handleShareUpload(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if link.Mode != "receive" || link.DropFolder == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "This share link does not accept uploads"})
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Share PIN verification required", "requirePin": true})
		return
	}

	var claim *share.UploadApprovalClaim
	if !link.AutoAccept {
		approvalTok := extractShareApprovalToken(r)
		c, cErr := s.shares.ClaimUploadApproval(link.ID, approvalTok, clientIP(r))
		if cErr != nil {
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error":           cErr.Error(),
				"requireApproval": true,
				"status":          "approval_required",
			})
			return
		}
		claim = c
	}

	mr, err := r.MultipartReader()
	if err != nil {
		if claim != nil {
			claim.Release()
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Expected multipart/form-data upload"})
		return
	}

	type uploadedFileResp struct {
		Name         string `json:"name"`
		OriginalName string `json:"originalName"`
		RelativePath string `json:"relativePath"`
		Size         int64  `json:"size"`
	}
	store, release := s.acquireStore()
	defer release()

	savedFiles := make([]uploadedFileResp, 0)
	writtenRels := make([]string, 0)
	cleanupWritten := func() {
		for _, rel := range writtenRels {
			_ = store.Delete(rel)
		}
	}

	var pathsList []string
	fileIdx := 0
	var totalBytes int64

	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			cleanupWritten()
			if claim != nil {
				claim.Release()
			}
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid multipart upload stream"})
			return
		}
		fileName := part.FileName()
		if fileName == "" {
			val, _ := io.ReadAll(io.LimitReader(part, 256*1024))
			_ = part.Close()
			if part.FormName() == "paths" {
				_ = json.Unmarshal(val, &pathsList)
			}
			continue
		}

		if fileIdx >= share.MaxShareUploadFiles {
			_ = part.Close()
			cleanupWritten()
			if claim != nil {
				claim.Consume()
			}
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Too many files in upload batch"})
			return
		}

		relCandidate := fileName
		if fileIdx < len(pathsList) && strings.TrimSpace(pathsList[fileIdx]) != "" {
			relCandidate = pathsList[fileIdx]
		}
		fileIdx++

		if claim != nil {
			if mErr := claim.MatchFilePath(relCandidate); mErr != nil {
				_ = part.Close()
				cleanupWritten()
				claim.Consume()
				writeJSON(w, http.StatusForbidden, map[string]string{"error": mErr.Error()})
				return
			}
		}

		savedRel, written, saveErr := store.SaveStreamInSubdir(link.DropFolder, relCandidate, s.rateLimiter.WrapReader(r.Context(), part))
		_ = part.Close()
		if saveErr != nil {
			cleanupWritten()
			if errors.Is(saveErr, vault.ErrForbidden) {
				if claim != nil {
					claim.Consume()
				}
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: invalid upload path"})
				return
			}
			if claim != nil {
				claim.Release()
			}
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to save uploaded file"})
			return
		}

		writtenRels = append(writtenRels, savedRel)
		totalBytes += written
		savedFiles = append(savedFiles, uploadedFileResp{
			Name:         path.Base(savedRel),
			OriginalName: fileName,
			RelativePath: savedRel,
			Size:         written,
		})
	}

	if len(savedFiles) == 0 {
		if claim != nil {
			claim.Release()
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No files uploaded"})
		return
	}

	if claim != nil {
		if bErr := claim.VerifyBatch(len(savedFiles), totalBytes); bErr != nil {
			cleanupWritten()
			claim.Consume()
			writeJSON(w, http.StatusForbidden, map[string]string{"error": bErr.Error()})
			return
		}
	}

	consumed, err := s.shares.ConsumeUpload(tok)
	if err != nil {
		cleanupWritten()
		if claim != nil {
			claim.Consume()
		}
		writeShareErr(w, err)
		return
	}
	if claim != nil {
		claim.Consume()
	}

	s.saveConfigState()
	s.hub.Broadcast(map[string]any{
		"type":  "files_uploaded",
		"files": savedFiles,
	})
	s.hub.Broadcast(map[string]any{
		"type":        "share_links_updated",
		"action":      "consumed",
		"id":          consumed.ID,
		"path":        consumed.Path,
		"uploadCount": consumed.UploadCount,
	})
	s.notifyTransferConsumed(consumed)

	writeJSON(w, http.StatusCreated, map[string]any{
		"success":       true,
		"uploadedCount": len(savedFiles),
		"files":         savedFiles,
	})
}

func formatBytesCompact(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	if n < 1024*1024 {
		return fmt.Sprintf("%.1f KB", float64(n)/1024)
	}
	if n < 1024*1024*1024 {
		return fmt.Sprintf("%.1f MB", float64(n)/(1024*1024))
	}
	return fmt.Sprintf("%.2f GB", float64(n)/(1024*1024*1024))
}

func writeShareErr(w http.ResponseWriter, err error) {
	writeShareErrWithMode(w, err, "")
}

func writeShareErrWithMode(w http.ResponseWriter, err error, mode string) {
	switch {
	case errors.Is(err, share.ErrNotFound), errors.Is(err, share.ErrRequestNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{
			"error":  err.Error(),
			"status": "not_found",
		})
	case errors.Is(err, share.ErrRevoked), errors.Is(err, share.ErrExpired), errors.Is(err, share.ErrExhausted), errors.Is(err, share.ErrRequestExpired):
		status := "expired"
		switch {
		case errors.Is(err, share.ErrRevoked):
			status = "revoked"
		case errors.Is(err, share.ErrExhausted):
			status = "exhausted"
		}
		payload := map[string]string{
			"error":  err.Error(),
			"status": status,
		}
		if mode != "" {
			payload["mode"] = mode
		}
		writeJSON(w, http.StatusGone, payload)
	case errors.Is(err, share.ErrBadPIN):
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": err.Error()})
	case errors.Is(err, share.ErrInvalidPIN), errors.Is(err, share.ErrInvalidPath), errors.Is(err, share.ErrInvalidDecision), errors.Is(err, share.ErrWrongMode), errors.Is(err, share.ErrManifestInvalid):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, share.ErrTooManyRequests), errors.Is(err, share.ErrTooManySSE):
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": err.Error()})
	case errors.Is(err, share.ErrApprovalRequired), errors.Is(err, share.ErrApprovalUsed), errors.Is(err, share.ErrManifestMismatch):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Share error"})
	}
}

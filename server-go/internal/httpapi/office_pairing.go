package httpapi

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func (s *Server) registerOfficeRoutes() {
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
	s.mux.HandleFunc("POST /api/office/download-token", s.handleOfficeDownloadToken)
}

func (s *Server) handleOfficeDownloadToken(w http.ResponseWriter, r *http.Request) {
	devID := s.resolveClientDeviceID(r)
	approved := true
	off := s.sec.OfficeStatus()
	if off.RequireApproval && !isLoopbackRequest(r) {
		approved = s.sec.IsApprovedDevice(devID)
	}
	token := s.sec.IssueDownloadToken(clientIP(r), devID, approved, security.DownloadTokenTTL)
	if token == "" {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to mint download token"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"token":       token,
		"expiresInMs": security.DownloadTokenTTL.Milliseconds(),
	})
}

func (s *Server) issueOfficeDeviceIdentity(w http.ResponseWriter, r *http.Request) (devID, devToken string) {
	devID = s.resolveClientDeviceID(r)
	if devID == "" {
		devID = state.GenerateID("dev")
	}
	devToken = s.sec.SignDeviceToken(devID)
	if s.verifiedCookieDeviceID(r) != devID {
		s.sec.SetCookie(w, security.DeviceCookieName, devToken, s.isSecureCookie(r))
	}
	return devID, devToken
}

func (s *Server) issueOfficeSession(w http.ResponseWriter, r *http.Request, devID string, sessionVersion int) (sid, token string) {
	sid = security.NewSessionID()
	token = s.sec.SignSessionToken(devID, sid, sessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, token, s.isSecureCookie(r))
	return sid, token
}

func resolveOfficeDeviceName(candidates ...string) string {
	for _, c := range candidates {
		if trimmed := strings.TrimSpace(c); trimmed != "" {
			return trimmed
		}
	}
	return "LAN Device"
}

func (s *Server) notifyPairingCredentialConsumed(kind, devID, devName string) {
	s.pairingSSE.emitCredentialConsumed(kind, devID, devName)
	s.hub.BroadcastHostOnly(map[string]any{
		"type":       "pairing_credential_consumed",
		"kind":       kind,
		"deviceName": devName,
		"consumedAt": time.Now().UnixMilli(),
	})
}

func (s *Server) requestOfficeApproval(
	w http.ResponseWriter,
	r *http.Request,
	ip, devID, devToken, sid, sessionToken, devName, rawOS, auditEvent string,
	extraFields map[string]any,
) {
	osName := strings.TrimSpace(rawOS)
	if osName == "" {
		osName = sniffOSFromUA(r.UserAgent())
	}
	reqItem, accepted := s.sec.RequestApproval(devID, sid, devName, ip, osName)
	if !accepted {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many pending approval requests"})
		return
	}
	s.sec.LogAudit(auditEvent, ip, devID)
	s.hub.BroadcastHostOnly(map[string]any{
		"type":    "device_approval_requested",
		"device":  reqItem,
		"request": reqItem,
	})
	resp := map[string]any{
		"success":           true,
		"deviceId":          devID,
		"deviceToken":       devToken,
		"token":             sessionToken,
		"approved":          false,
		"pendingApproval":   true,
		"isPendingApproval": true,
		"requiresApproval":  true,
	}
	for k, v := range extraFields {
		resp[k] = v
	}
	writeJSON(w, http.StatusAccepted, resp)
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
	s.notifyTrayRefresh()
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

	devID, devToken := s.issueOfficeDeviceIdentity(w, r)
	off := s.sec.OfficeStatus()
	sid, token := s.issueOfficeSession(w, r, devID, off.SessionVersion)

	if off.Enabled && off.RequireApproval && !isLoopbackRequest(r) {
		name := resolveOfficeDeviceName(body.Name)
		s.requestOfficeApproval(w, r, ip, devID, devToken, sid, token, name, body.OS, "approval_requested", nil)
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
	s.hub.BroadcastHostOnly(map[string]any{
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
	devID, devToken := s.issueOfficeDeviceIdentity(w, r)
	devName := resolveOfficeDeviceName(body.DeviceName, body.Name)
	s.notifyPairingCredentialConsumed("code", devID, devName)
	off := s.sec.OfficeStatus()
	sid, tok := s.issueOfficeSession(w, r, devID, off.SessionVersion)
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

	devID, devToken := s.issueOfficeDeviceIdentity(w, r)
	devName := resolveOfficeDeviceName(body.DeviceName, body.Name)
	s.notifyPairingCredentialConsumed("ticket", devID, devName)

	off := s.sec.OfficeStatus()
	alreadyAuthed, _ := s.sec.IsAuthorized(r, isLoopbackRequest(r), devID)
	sid, tok := s.issueOfficeSession(w, r, devID, off.SessionVersion)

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
		s.requestOfficeApproval(w, r, ip, devID, devToken, sid, tok, devName, body.OS, "ticket_redeemed_pending", map[string]any{
			"enabled":    true,
			"statusCode": "OFFICE_QR_TICKET_PENDING_APPROVAL",
			"message":    "QR join ticket verified. Waiting for host approval.",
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
	isHost := s.isVerifiedHostSSERequest(r)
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

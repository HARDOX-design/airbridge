package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
	"github.com/ursishant/airbridge/server-go/internal/share"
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
	s.mux.HandleFunc("GET /api/office/security-audit", s.handleOfficeAudit)

	s.mux.HandleFunc("POST /api/share-links", s.handleShareCreate)
	s.mux.HandleFunc("GET /api/share-links", s.handleShareList)
	s.mux.HandleFunc("GET /api/share-links/{id}", s.handleShareGet)
	s.mux.HandleFunc("PATCH /api/share-links/{id}", s.handleSharePatch)
	s.mux.HandleFunc("DELETE /api/share-links/{id}", s.handleShareDelete)

	s.mux.HandleFunc("GET /api/share/{token}/meta", s.handleShareMeta)
	s.mux.HandleFunc("POST /api/share/{token}/verify", s.handleShareVerify)
	s.mux.HandleFunc("GET /api/share/{token}/encrypted-header", s.handleShareEncryptedHeader)
	s.mux.HandleFunc("GET /api/share/{token}/download", s.handleShareDownload)
	s.mux.HandleFunc("HEAD /api/share/{token}/download", s.handleShareDownload)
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
		strings.HasPrefix(p, "/api/office/approval-status") ||
		strings.HasPrefix(p, "/api/share/") {
		return false
	}
	return true
}

func (s *Server) savePersistentState() {
	if s.cfg.DataDir == "" {
		return
	}
	_ = persist.Save(s.cfg.DataDir, persist.Snapshot{
		OfficeSecurity:  s.sec.OfficeStatus(),
		ApprovedDevices: s.sec.ApprovedList(),
		TargetedFiles:   s.sec.TargetedSnapshot(),
		Clipboard:       s.state.ClipboardHistory(),
		Chat:            s.state.ChatHistoryFor(""),
	})
}

func (s *Server) isSecureCookie(r *http.Request) bool {
	return r.TLS != nil
}

func (s *Server) handleOfficeConfigure(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can configure office security"})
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
	cfg := s.sec.ConfigureOffice(body.Enabled, body.RequireApproval, body.PIN)
	s.sec.LogAudit("office_configured", clientIP(r), "Office security updated")
	s.savePersistentState()
	s.hub.Broadcast(map[string]any{
		"type":           "office_security_updated",
		"officeSecurity": cfg,
	})
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "officeSecurity": cfg})
}

func (s *Server) handleOfficeVerifyPIN(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("verify_pin", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many PIN attempts. Try again shortly."})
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

	devID := requestDeviceID(r)
	if devID == "" {
		devID = "dev_" + strings.ReplaceAll(time.Now().Format("150405.000000"), ".", "")
	}
	off := s.sec.OfficeStatus()
	token := s.sec.SignToken("session", devID, off.SessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, token, s.isSecureCookie(r))

	if off.Enabled && off.RequireApproval && !isLoopbackRequest(r) {
		authed, _ := s.sec.IsAuthorized(r, false, devID)
		if !authed {
			name := strings.TrimSpace(body.Name)
			if name == "" {
				name = "LAN Device"
			}
			osName := strings.TrimSpace(body.OS)
			if osName == "" {
				osName = sniffOSFromUA(r.UserAgent())
			}
			reqItem := s.sec.RequestApproval(devID, name, ip, osName)
			s.sec.LogAudit("approval_requested", ip, devID)
			s.hub.Broadcast(map[string]any{
				"type":    "pending_approval",
				"request": reqItem,
			})
			writeJSON(w, http.StatusAccepted, map[string]any{
				"success":           true,
				"deviceId":          devID,
				"isPendingApproval": true,
				"requiresApproval":  true,
			})
			return
		}
	}

	s.sec.LogAudit("pin_verified", ip, devID)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":           true,
		"deviceId":          devID,
		"isPendingApproval": false,
	})
}

func (s *Server) handleOfficeApprovalStatus(w http.ResponseWriter, r *http.Request) {
	devID := requestDeviceID(r)
	authed, pending := s.sec.IsAuthorized(r, isLoopbackRequest(r), devID)
	writeJSON(w, http.StatusOK, map[string]any{
		"authorized": authed,
		"pending":    pending,
		"deviceId":   devID,
	})
}

func (s *Server) handleOfficeApproveDevice(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can approve devices"})
		return
	}
	var body struct {
		DeviceID string `json:"deviceId"`
		Approve  *bool  `json:"approve"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil || strings.TrimSpace(body.DeviceID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "deviceId is required"})
		return
	}
	approve := true
	if body.Approve != nil {
		approve = *body.Approve
	}
	devID := strings.TrimSpace(body.DeviceID)
	s.sec.DecideApproval(devID, approve)
	s.sec.LogAudit("approval_decision", clientIP(r), devID)
	s.savePersistentState()
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "deviceId": devID, "approved": approve})
}

func (s *Server) handleOfficeKickDevice(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can kick devices"})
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
	s.savePersistentState()
	s.hub.Broadcast(map[string]any{"type": "device_kicked", "deviceId": devID})
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "deviceId": devID})
}

func (s *Server) handleOfficePairingCode(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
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
	var body struct {
		Code string `json:"code"`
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
	devID := requestDeviceID(r)
	if devID == "" {
		devID = "dev_pair_" + strings.ReplaceAll(time.Now().Format("150405.000000"), ".", "")
	}
	off := s.sec.OfficeStatus()
	s.sec.DecideApproval(devID, true)
	tok := s.sec.SignToken("session", devID, off.SessionVersion)
	s.sec.SetCookie(w, security.SessionCookieName, tok, s.isSecureCookie(r))
	s.sec.LogAudit("pairing_code_redeemed", ip, devID)
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "deviceId": devID})
}

func (s *Server) handleOfficeAudit(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can view security audit logs"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"events": s.sec.AuditLog()})
}

func (s *Server) handleShareCreate(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can create share links"})
		return
	}
	var body struct {
		Path           string `json:"path"`
		PIN            string `json:"pin"`
		MaxDownloads   int    `json:"maxDownloads"`
		SingleUse      bool   `json:"singleUse"`
		ExpiresMinutes int    `json:"expiresMinutes"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil || strings.TrimSpace(body.Path) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path is required"})
		return
	}
	st, err := s.store.StatEntry(strings.TrimSpace(body.Path))
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	if !st.Exists {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "File or folder not found"})
		return
	}
	link := s.shares.Create(strings.TrimSpace(body.Path), "", st.IsDirectory, st.Size, strings.TrimSpace(body.PIN), body.MaxDownloads, body.SingleUse, body.ExpiresMinutes)
	writeJSON(w, http.StatusCreated, map[string]any{"success": true, "link": link})
}

func (s *Server) handleShareList(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can list share links"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"links": s.shares.List()})
}

func (s *Server) handleShareGet(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	l, ok := s.shares.GetByID(r.PathValue("id"))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"link": l})
}

func (s *Server) handleSharePatch(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	var body struct {
		Revoked bool `json:"revoked"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if body.Revoked && !s.shares.Revoke(r.PathValue("id")) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	l, ok := s.shares.GetByID(r.PathValue("id"))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "link": l})
}

func (s *Server) handleShareDelete(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	if !s.shares.Delete(r.PathValue("id")) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true})
}

func (s *Server) handleShareMeta(w http.ResponseWriter, r *http.Request) {
	meta, err := s.shares.Meta(r.PathValue("token"))
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Share link not found"})
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Server) handleShareVerify(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if !isLoopbackRequest(r) && !s.sec.AllowRate("share_verify", ip, 10, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many PIN attempts"})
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
	accessTok := s.sec.SignToken("share:"+link.ID, link.Token, 1)
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "accessToken": accessTok})
}

func (s *Server) checkShareAccess(r *http.Request, link share.Link) bool {
	if !link.RequiresPIN {
		return true
	}
	tok := r.URL.Query().Get("access")
	if tok == "" {
		tok = r.Header.Get("X-Share-Access-Token")
	}
	subj, _, ok := s.sec.VerifyToken(tok, "share:"+link.ID)
	return ok && subj == link.Token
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
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Share PIN verification required"})
		return
	}
	prefix, err := share.ReadABENC2HeaderPrefix(s.store, link)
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

func (s *Server) handleShareDownload(w http.ResponseWriter, r *http.Request) {
	tok := r.PathValue("token")
	link, err := s.shares.ValidateActive(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if !s.checkShareAccess(r, link) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Share PIN verification required"})
		return
	}
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	consumed, err := s.shares.ConsumeDownload(tok)
	if err != nil {
		writeShareErr(w, err)
		return
	}
	if consumed.IsDirectory {
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(consumed.Name, `"`, "_")+`.zip"`)
		w.Header().Set("Cache-Control", "no-store")
		_ = s.store.StreamFolderZip(w, consumed.Path)
		return
	}
	f, info, baseName, err := s.store.OpenFile(consumed.Path)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		return
	}
	defer f.Close()
	w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(baseName, `"`, "_")+`"`)
	http.ServeContent(w, r, baseName, info.ModTime(), f)
}

func writeShareErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, share.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, share.ErrExpired), errors.Is(err, share.ErrExhausted), errors.Is(err, share.ErrRevoked):
		writeJSON(w, http.StatusGone, map[string]string{"error": err.Error()})
	case errors.Is(err, share.ErrBadPIN):
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Share error"})
	}
}

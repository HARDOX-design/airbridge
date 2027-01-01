package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/ursishant/airbridge/server-go/internal/diskinfo"
	"github.com/ursishant/airbridge/server-go/internal/preflight"
	"github.com/ursishant/airbridge/server-go/internal/tlscert"
)

func (s *Server) registerPhase5Routes() {
	s.mux.HandleFunc("GET /api/office/tls-cert", s.handleTLSCert)
	s.mux.HandleFunc("GET /api/office/tls-cert.mobileconfig", s.handleTLSCert)
	s.mux.HandleFunc("POST /api/update/check", s.handleUpdateCheck)
	s.mux.HandleFunc("GET /api/office/room-directory", s.handleRoomDirectoryList)
	s.mux.HandleFunc("PATCH /api/office/room-directory/{deviceId}", s.handleRoomDirectoryPatch)
	s.mux.HandleFunc("DELETE /api/office/room-directory/{deviceId}", s.handleRoomDirectoryDelete)
	s.mux.HandleFunc("POST /api/upload-preflight", s.handleUploadPreflight)
	s.mux.HandleFunc("GET /api/upload-preflight/{sessionId}/status", s.handleUploadPreflightStatus)
	s.mux.HandleFunc("POST /api/upload-preflight/{sessionId}/preview", s.handleUploadPreflightPreview)
	s.mux.HandleFunc("POST /api/upload-preflight/{sessionId}/decision", s.handleUploadPreflightDecision)
	s.mux.HandleFunc("POST /api/upload-snap", s.handleUploadSnap)
}

func writePreflightErr(w http.ResponseWriter, err *preflight.Error) {
	status := err.Status
	if status == 0 {
		status = http.StatusBadRequest
	}
	payload := map[string]any{"error": err.Message}
	if err.Code != "" {
		payload["errorCode"] = err.Code
	}
	writeJSON(w, status, payload)
}

func (s *Server) handleUploadPreflight(w http.ResponseWriter, r *http.Request) {
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Sender string                   `json:"sender"`
		Files  []preflight.ManifestFile `json:"files"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 50*1024*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	store, release := s.acquireStore()
	defer release()

	var totalBytes uint64
	overflow := false
	for _, f := range body.Files {
		if f.Size > 0 {
			add := uint64(f.Size)
			if add > ^uint64(0)-totalBytes {
				overflow = true
			} else {
				totalBytes += add
			}
		}
	}

	sp, hasDisk := diskinfo.Stat(store.Dir())
	if hasDisk && (overflow || (totalBytes > 0 && totalBytes > sp.AvailableBytes)) {
		writeJSON(w, http.StatusInsufficientStorage, map[string]any{
			"error":                "Insufficient disk space on host storage",
			"freeDiskBytes":        sp.FreeBytes,
			"availableUploadBytes": sp.AvailableBytes,
			"requiredBytes":        totalBytes,
		})
		return
	}

	res, pfErr := s.preflight.CreateSession(preflight.CreateParams{
		Files:                body.Files,
		Sender:               body.Sender,
		Requester:            s.preflightRequester(r),
		DestinationDir:       store.Dir(),
		RequireReceiveReview: s.state.RoomSettings().RequireReceiveReview,
	})
	if pfErr != nil {
		writePreflightErr(w, pfErr)
		return
	}

	if res.Status == "pending" && res.ReviewPayload != nil {
		s.hub.BroadcastHostOnly(map[string]any{
			"type":    "incoming_transfer_review",
			"session": res.ReviewPayload,
		})
	}

	resp := map[string]any{
		"success":        true,
		"status":         res.Status,
		"sessionId":      res.SessionID,
		"expiresAt":      res.ExpiresAt,
		"collisionCount": res.CollisionCount,
		"files":          res.Files,
	}
	if res.TransferToken != "" {
		resp["transferToken"] = res.TransferToken
	}
	if res.DestinationDisplay != "" {
		resp["destinationDisplay"] = res.DestinationDisplay
	}
	if res.TimeoutMs > 0 {
		resp["timeoutMs"] = res.TimeoutMs
	}
	if hasDisk {
		resp["freeDiskBytes"] = sp.FreeBytes
		resp["availableUploadBytes"] = sp.AvailableBytes
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleUploadPreflightStatus(w http.ResponseWriter, r *http.Request) {
	sessionID := strings.TrimSpace(r.PathValue("sessionId"))
	if sessionID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Missing sessionId"})
		return
	}
	var waitMs int64
	if raw := strings.TrimSpace(r.URL.Query().Get("waitMs")); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed > 0 {
			waitMs = parsed
		}
	}
	res, pfErr := s.preflight.GetSessionStatus(r.Context(), sessionID, s.preflightRequester(r), waitMs)
	if pfErr != nil {
		writePreflightErr(w, pfErr)
		return
	}
	out := map[string]any{
		"success":   true,
		"status":    res.Status,
		"sessionId": res.SessionID,
	}
	if res.TransferToken != "" {
		out["transferToken"] = res.TransferToken
	}
	if res.DestinationDisplay != "" {
		out["destinationDisplay"] = res.DestinationDisplay
	}
	if res.Renames != nil {
		out["renames"] = res.Renames
	}
	if res.ConflictActions != nil {
		out["conflictActions"] = res.ConflictActions
	}
	if res.ExpiresAt > 0 {
		out["expiresAt"] = res.ExpiresAt
	}
	if res.ErrorCode != "" {
		out["errorCode"] = res.ErrorCode
	}
	if res.Error != "" {
		out["error"] = res.Error
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleUploadPreflightPreview(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can preview incoming transfer collisions",
		})
		return
	}
	sessionID := strings.TrimSpace(r.PathValue("sessionId"))
	if sessionID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Missing sessionId"})
		return
	}
	var body struct {
		DestinationOverride string            `json:"destinationOverride"`
		Renames             map[string]string `json:"renames"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 256*1024)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	res, pfErr := s.preflight.PreviewSession(
		sessionID,
		strings.TrimSpace(body.DestinationOverride),
		body.Renames,
		s.activeStoreDir(),
		s.cfg.UploadsDir,
	)
	if pfErr != nil {
		writePreflightErr(w, pfErr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":            true,
		"sessionId":          res.SessionID,
		"destinationDisplay": res.DestinationDisplay,
		"collisionCount":     res.CollisionCount,
		"files":              res.Files,
		"renames":            res.Renames,
	})
}

func (s *Server) handleUploadPreflightDecision(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"errorCode": preflight.ErrCodeHostOnlyDecision,
			"error":     "Only the host machine can approve or decline incoming transfers",
		})
		return
	}
	sessionID := strings.TrimSpace(r.PathValue("sessionId"))
	if sessionID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Missing sessionId"})
		return
	}
	var body struct {
		Approved            bool              `json:"approved"`
		DestinationOverride string            `json:"destinationOverride"`
		Renames             map[string]string `json:"renames"`
		ConflictActions     map[string]string `json:"conflictActions"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 256*1024)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	res, pfErr := s.preflight.ResolveSession(
		sessionID,
		body.Approved,
		strings.TrimSpace(body.DestinationOverride),
		body.Renames,
		body.ConflictActions,
		s.activeStoreDir(),
		s.cfg.UploadsDir,
	)
	if pfErr != nil {
		writePreflightErr(w, pfErr)
		return
	}

	s.hub.BroadcastHostOnly(map[string]any{
		"type":      "incoming_transfer_review_resolved",
		"sessionId": sessionID,
		"status":    res.Status,
	})

	out := map[string]any{
		"success":   true,
		"status":    res.Status,
		"sessionId": res.SessionID,
	}
	if res.TransferToken != "" {
		out["transferToken"] = res.TransferToken
	}
	if res.DestinationDisplay != "" {
		out["destinationDisplay"] = res.DestinationDisplay
	}
	if res.Renames != nil {
		out["renames"] = res.Renames
	}
	if res.ConflictActions != nil {
		out["conflictActions"] = res.ConflictActions
	}
	if res.ExpiresAt > 0 {
		out["expiresAt"] = res.ExpiresAt
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleRoomDirectoryList(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"roomDirectory": s.hub.RoomDirectory(),
	})
}

func (s *Server) handleRoomDirectoryPatch(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can manage the room directory"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	deviceID := strings.TrimSpace(r.PathValue("deviceId"))
	if deviceID == "" || len(deviceID) > 128 || deviceID == "__proto__" || deviceID == "constructor" || deviceID == "prototype" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid deviceId"})
		return
	}
	var raw map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	aliasRaw, hasAlias := raw["roomAlias"]
	pinnedRaw, hasPinned := raw["isPinned"]
	if !hasAlias && !hasPinned {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Provide roomAlias and/or isPinned to update"})
		return
	}
	var aliasPtr *string
	if hasAlias && string(aliasRaw) != "null" {
		var alias string
		if err := json.Unmarshal(aliasRaw, &alias); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "roomAlias must be a string or null"})
			return
		}
		aliasPtr = &alias
	}
	var pinned bool
	if hasPinned {
		if err := json.Unmarshal(pinnedRaw, &pinned); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "isPinned must be a boolean"})
			return
		}
	}
	entry, dir := s.hub.UpdateRoomDirectoryEntry(deviceID, hasAlias, aliasPtr, hasPinned, pinned)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"entry":         entry,
		"roomDirectory": dir,
	})
}

func (s *Server) handleRoomDirectoryDelete(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can manage the room directory"})
		return
	}
	deviceID := strings.TrimSpace(r.PathValue("deviceId"))
	if deviceID == "" || len(deviceID) > 128 || deviceID == "__proto__" || deviceID == "constructor" || deviceID == "prototype" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid deviceId"})
		return
	}
	dir := s.hub.RemoveRoomDirectoryEntry(deviceID)
	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"removed":       deviceID,
		"roomDirectory": dir,
	})
}

func (s *Server) handleTLSCert(w http.ResponseWriter, r *http.Request) {
	s.runtimeMu.RLock()
	pemBytes := s.tlsCertPEM
	fingerprint := s.tlsFingerprint
	s.runtimeMu.RUnlock()
	if len(pemBytes) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "HTTPS is not enabled"})
		return
	}
	if fingerprint != "" {
		w.Header().Set("X-Certificate-SHA256", fingerprint)
	}
	w.Header().Set("Cache-Control", "no-store")

	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "mobileconfig" || strings.HasSuffix(r.URL.Path, ".mobileconfig") {
		profile, err := tlscert.BuildMobileConfig(pemBytes, s.net.Hostname)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Unable to build iOS configuration profile"})
			return
		}
		w.Header().Set("Content-Type", "application/x-apple-aspen-config")
		w.Header().Set("Content-Disposition", `inline; filename="airbridge-local-ca.mobileconfig"`)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(profile)
		return
	}

	w.Header().Set("Content-Type", "application/x-x509-ca-cert")
	w.Header().Set("Content-Disposition", `inline; filename="airbridge-root-ca.crt"`)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(pemBytes)
}

func (s *Server) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	if !s.isHostAuthorized(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can trigger update checks"})
		return
	}
	if s.upd == nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"status":         "disabled",
			"enabled":        false,
			"currentVersion": s.cfg.Version,
		})
		return
	}
	writeJSON(w, http.StatusOK, s.upd.CheckAndUpdate())
}

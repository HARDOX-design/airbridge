package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"path"
	"strconv"
	"strings"

	"github.com/ursishant/airbridge/server-go/internal/diskinfo"
	"github.com/ursishant/airbridge/server-go/internal/preflight"
)

func (s *Server) registerPhase5Routes() {
	s.mux.HandleFunc("GET /api/office/tls-cert", s.handleTLSCert)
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
	if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(&body); err != nil {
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

func (s *Server) handleUploadSnap(w http.ResponseWriter, r *http.Request) {
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	approved, ok := s.verifyUploadPreflight(w, r)
	if !ok {
		return
	}
	if approved != nil {
		if pfErr := s.preflight.CheckRequestContentLength(approved.SessionID, r.ContentLength); pfErr != nil {
			writePreflightErr(w, pfErr)
			return
		}
	}
	mr, err := r.MultipartReader()
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Expected multipart/form-data upload"})
		return
	}
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid multipart upload stream"})
			return
		}
		if part.FileName() == "" {
			_ = part.Close()
			continue
		}
		store, release, storeErr := s.acquireUploadStore(approved)
		if storeErr != nil {
			_ = part.Close()
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Approved save folder is unavailable"})
			return
		}
		defer release()
		relName := part.FileName()
		effectivePolicy := s.resolveUploadCollisionPolicy(r, "")
		var reservation *preflight.UploadReservation
		if approved != nil {
			var pfErr *preflight.Error
			reservation, pfErr = s.preflight.ReserveUploadSlot(approved.SessionID, relName, effectivePolicy, parsePartContentLength(part))
			if pfErr != nil {
				_ = part.Close()
				writePreflightErr(w, pfErr)
				return
			}
			relName = reservation.Target.RelativePath
			effectivePolicy = reservation.Target.Policy
		}
		if effectivePolicy == "overwrite" {
			if status, msg := s.checkUploadOverwriteAllowed(r, store, relName); status != 0 {
				if reservation != nil {
					s.preflight.ReleaseUploadSlot(reservation)
				}
				_ = part.Close()
				writeJSON(w, status, map[string]string{"error": msg})
				return
			}
		}
		var reader io.Reader = s.rateLimiter.WrapReader(r.Context(), part)
		if reservation != nil {
			reader = s.preflight.WrapBudgetReader(reservation, reader)
		}
		savedName, written, wasSkipped, saveErr := store.SaveStreamRel(relName, effectivePolicy, reader)
		_ = part.Close()
		if saveErr != nil {
			if reservation != nil {
				s.preflight.ReleaseUploadSlot(reservation)
			}
			var pfErr *preflight.Error
			if errors.As(saveErr, &pfErr) {
				writePreflightErr(w, pfErr)
				return
			}
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to save snap"})
			return
		}
		if reservation != nil {
			if pfErr := s.preflight.CompleteUploadSlot(reservation, written); pfErr != nil {
				if !wasSkipped {
					_ = store.Delete(savedName)
				}
				s.preflight.ReleaseUploadSlot(reservation)
				writePreflightErr(w, pfErr)
				return
			}
		}
		item := map[string]any{"name": path.Base(savedName), "relativePath": savedName, "size": written}
		s.hub.Broadcast(map[string]any{"type": "files_uploaded", "files": []map[string]any{item}})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "success": true, "file": item, "files": []map[string]any{item}})
		return
	}
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No file provided"})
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

func (s *Server) handleTLSCert(w http.ResponseWriter, _ *http.Request) {
	s.runtimeMu.RLock()
	pemBytes := s.tlsCertPEM
	s.runtimeMu.RUnlock()
	if len(pemBytes) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "HTTPS is not enabled"})
		return
	}
	w.Header().Set("Content-Type", "application/x-pem-file")
	w.Header().Set("Content-Disposition", `attachment; filename="airbridge-cert.pem"`)
	w.Header().Set("Cache-Control", "no-store")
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

func (s *Server) serveEmbeddedStatic(w http.ResponseWriter, r *http.Request, fsys fs.FS) bool {
	rel := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if rel != "" && rel != "." {
		for _, seg := range strings.Split(rel, "/") {
			if strings.HasPrefix(seg, ".") {
				http.NotFound(w, r)
				return true
			}
		}
		if f, err := fsys.Open(rel); err == nil {
			defer f.Close()
			if st, statErr := f.Stat(); statErr == nil && !st.IsDir() {
				if strings.HasPrefix(rel, "assets/") {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				} else if isNoCacheFile(rel) {
					w.Header().Set("Cache-Control", "no-cache")
				}
				if rs, ok := f.(io.ReadSeeker); ok {
					http.ServeContent(w, r, path.Base(rel), st.ModTime(), rs)
				} else {
					_, _ = io.Copy(w, f)
				}
				return true
			}
		}
	}

	idx, err := fsys.Open("index.html")
	if err != nil {
		return false
	}
	defer idx.Close()
	st, err := idx.Stat()
	if err != nil {
		return false
	}
	w.Header().Set("Cache-Control", "no-cache")
	if rs, ok := idx.(io.ReadSeeker); ok {
		http.ServeContent(w, r, "index.html", st.ModTime(), rs)
		return true
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = io.Copy(w, idx)
	return true
}

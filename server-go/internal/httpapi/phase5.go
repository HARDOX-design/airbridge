package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/diskinfo"
	"github.com/ursishant/airbridge/server-go/internal/state"
)

func (s *Server) registerPhase5Routes() {
	s.mux.HandleFunc("GET /api/office/tls-cert", s.handleTLSCert)
	s.mux.HandleFunc("POST /api/update/check", s.handleUpdateCheck)
	s.mux.HandleFunc("GET /api/office/room-directory", s.handleRoomDirectoryList)
	s.mux.HandleFunc("PATCH /api/office/room-directory/{deviceId}", s.handleRoomDirectoryPatch)
	s.mux.HandleFunc("DELETE /api/office/room-directory/{deviceId}", s.handleRoomDirectoryDelete)
	s.mux.HandleFunc("POST /api/upload-preflight", s.handleUploadPreflight)
	s.mux.HandleFunc("GET /api/upload-preflight/{sessionId}/status", s.handleUploadPreflightStatus)
	s.mux.HandleFunc("POST /api/upload-snap", s.handleUploadSnap)
}

func (s *Server) handleUploadPreflight(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) && !s.state.RoomSettings().AllowUploads {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Uploads are disabled by the room host"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Sender string `json:"sender"`
		Files  []struct {
			RelativePath string `json:"relativePath"`
			Name         string `json:"name"`
			Size         int64  `json:"size"`
		} `json:"files"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	store, release := s.acquireStore()
	defer release()

	var totalBytes uint64
	overflow := false
	collisionCount := 0
	type fileOut struct {
		RelativePath string `json:"relativePath"`
		Name         string `json:"name"`
		Size         int64  `json:"size"`
		Collision    bool   `json:"collision"`
	}
	filesOut := make([]fileOut, 0, len(body.Files))
	for _, f := range body.Files {
		if f.Size > 0 {
			add := uint64(f.Size)
			if add > ^uint64(0)-totalBytes {
				overflow = true
			} else {
				totalBytes += add
			}
		}
		rel := strings.TrimSpace(f.RelativePath)
		if rel == "" {
			rel = strings.TrimSpace(f.Name)
		}
		coll := rel != "" && store.Exists(rel)
		if coll {
			collisionCount++
		}
		filesOut = append(filesOut, fileOut{
			RelativePath: rel,
			Name:         f.Name,
			Size:         f.Size,
			Collision:    coll,
		})
	}

	resp := map[string]any{
		"success":        true,
		"status":         "approved",
		"sessionId":      state.GenerateID("pf"),
		"expiresAt":      time.Now().Add(15 * time.Minute).UnixMilli(),
		"collisionCount": collisionCount,
		"files":          filesOut,
	}
	if sp, ok := diskinfo.Stat(store.Dir()); ok {
		resp["freeDiskBytes"] = sp.FreeBytes
		resp["availableUploadBytes"] = sp.AvailableBytes
		if overflow || (totalBytes > 0 && totalBytes > sp.AvailableBytes) {
			writeJSON(w, http.StatusInsufficientStorage, map[string]any{
				"error":                "Insufficient disk space on host storage",
				"freeDiskBytes":        sp.FreeBytes,
				"availableUploadBytes": sp.AvailableBytes,
				"requiredBytes":        totalBytes,
			})
			return
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleUploadPreflightStatus(w http.ResponseWriter, r *http.Request) {
	sessionID := strings.TrimSpace(r.PathValue("sessionId"))
	if sessionID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Missing sessionId"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":   true,
		"status":    "approved",
		"sessionId": sessionID,
	})
}

func (s *Server) handleUploadSnap(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) && !s.state.RoomSettings().AllowUploads {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Uploads are disabled by the room host"})
		return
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
		store, release := s.acquireStore()
		defer release()
		effectivePolicy := s.resolveUploadCollisionPolicy(r, "")
		if effectivePolicy == "overwrite" {
			if status, msg := s.checkUploadOverwriteAllowed(r, store, part.FileName()); status != 0 {
				_ = part.Close()
				writeJSON(w, status, map[string]string{"error": msg})
				return
			}
		}
		reader := s.rateLimiter.WrapReader(r.Context(), part)
		savedName, written, _, saveErr := store.SaveStreamRel(part.FileName(), effectivePolicy, reader)
		_ = part.Close()
		if saveErr != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to save snap"})
			return
		}
		item := map[string]any{"name": savedName, "relativePath": savedName, "size": written}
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

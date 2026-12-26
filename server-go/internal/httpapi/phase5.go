package httpapi

import (
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"path"
	"strings"
)

func (s *Server) registerPhase5Routes() {
	s.mux.HandleFunc("GET /api/office/tls-cert", s.handleTLSCert)
	s.mux.HandleFunc("POST /api/update/check", s.handleUpdateCheck)
	s.mux.HandleFunc("GET /api/office/room-directory", s.handleRoomDirectoryList)
	s.mux.HandleFunc("PATCH /api/office/room-directory/{deviceId}", s.handleRoomDirectoryPatch)
	s.mux.HandleFunc("DELETE /api/office/room-directory/{deviceId}", s.handleRoomDirectoryDelete)
}

func (s *Server) handleRoomDirectoryList(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"roomDirectory": s.hub.RoomDirectory(),
	})
}

func (s *Server) handleRoomDirectoryPatch(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Only the host machine can manage the room directory"})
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
	if !isLoopbackRequest(r) {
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
	if len(s.tlsCertPEM) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "HTTPS is not enabled"})
		return
	}
	w.Header().Set("Content-Type", "application/x-pem-file")
	w.Header().Set("Content-Disposition", `attachment; filename="airbridge-cert.pem"`)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(s.tlsCertPEM)
}

func (s *Server) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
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

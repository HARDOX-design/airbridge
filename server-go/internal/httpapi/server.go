package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

type Server struct {
	cfg    config.Config
	store  *vault.Store
	net    netinfo.Info
	mux    *http.ServeMux
	pubAbs string
}

func New(cfg config.Config, store *vault.Store, info netinfo.Info) *Server {
	pubAbs := ""
	if cfg.PublicDir != "" {
		if abs, err := filepath.Abs(cfg.PublicDir); err == nil {
			if st, statErr := os.Stat(abs); statErr == nil && st.IsDir() {
				pubAbs = abs
			}
		}
	}

	s := &Server{
		cfg:    cfg,
		store:  store,
		net:    info,
		mux:    http.NewServeMux(),
		pubAbs: pubAbs,
	}
	s.routes()
	return s
}

func (s *Server) Handler() http.Handler {
	return withSecurityHeaders(s.mux)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/info", s.handleInfo)
	s.mux.HandleFunc("GET /api/update/status", s.handleUpdateStatus)
	s.mux.HandleFunc("GET /api/files", s.handleListFiles)
	s.mux.HandleFunc("POST /api/upload", s.handleUpload)
	s.mux.HandleFunc("GET /api/files/", s.handleServeFile("/api/files/"))
	s.mux.HandleFunc("GET /api/files-ranged/", s.handleServeFile("/api/files-ranged/"))
	s.mux.HandleFunc("DELETE /api/files/", s.handleDeleteFile)
	s.mux.HandleFunc("GET /", s.handleStatic)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":  "ok",
		"engine":  "go",
		"version": s.cfg.Version,
	})
}

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	hostOnly := r.RemoteAddr
	if h, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		hostOnly = h
	}
	ip := net.ParseIP(hostOnly)
	isHost := ip != nil && ip.IsLoopback()

	allIPs := s.net.AllIPs
	if allIPs == nil {
		allIPs = []string{}
	}

	baseURL := fmt.Sprintf("http://%s:%d", s.net.PrimaryIP, s.cfg.Port)
	writeJSON(w, http.StatusOK, map[string]any{
		"primaryIp":      s.net.PrimaryIP,
		"allIps":         allIPs,
		"port":           s.cfg.Port,
		"httpsPort":      nil,
		"tls":            map[string]any{"enabled": false},
		"url":            baseURL,
		"localHostname":  s.net.LocalHostname,
		"hostname":       s.net.Hostname,
		"platform":       runtimePlatform(),
		"os":             s.net.OSDisplay,
		"isWindows":      s.net.IsWindows,
		"isMac":          s.net.IsMac,
		"isLinux":        s.net.IsLinux,
		"isHost":         isHost,
		"downloadsDir":   s.store.Dir(),
		"connectedCount": 0,
		"roomSettings": map[string]any{
			"name": "AirBridge Room",
		},
		"officeSecurity": map[string]any{
			"enabled":           false,
			"requiresAuth":      false,
			"requireApproval":   false,
			"isPendingApproval": false,
		},
	})
}

func (s *Server) handleUpdateStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":         "disabled",
		"enabled":        false,
		"currentVersion": s.cfg.Version,
	})
}

func (s *Server) handleListFiles(w http.ResponseWriter, _ *http.Request) {
	files, err := s.store.List()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to read directory"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"files": files})
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	mr, err := r.MultipartReader()
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Expected multipart/form-data upload"})
		return
	}

	type uploadedItem struct {
		Name string `json:"name"`
		Size int64  `json:"size"`
	}
	var saved []uploadedItem

	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid multipart upload stream"})
			return
		}
		name := part.FileName()
		if name == "" {
			_ = part.Close()
			continue
		}
		savedName, written, saveErr := s.store.SaveStream(name, part)
		_ = part.Close()
		if saveErr != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to save uploaded file"})
			return
		}
		saved = append(saved, uploadedItem{Name: savedName, Size: written})
	}

	if len(saved) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No files provided"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"files": saved,
	})
}

func (s *Server) handleServeFile(prefix string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		rawRel, err := decodeRequestSubpath(r, prefix)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
		f, info, baseName, err := s.store.OpenFile(rawRel)
		if err != nil {
			switch {
			case errors.Is(err, vault.ErrNotFound):
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "File not found"})
			case errors.Is(err, vault.ErrIsDir):
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Cannot serve directory as file"})
			default:
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			}
			return
		}
		defer f.Close()

		if r.URL.Query().Get("download") == "1" {
			w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, strings.ReplaceAll(baseName, `"`, "_")))
		}
		http.ServeContent(w, r, baseName, info.ModTime(), f)
	}
}

func (s *Server) handleDeleteFile(w http.ResponseWriter, r *http.Request) {
	rawRel, err := decodeRequestSubpath(r, "/api/files/")
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	if err := s.store.Delete(rawRel); err != nil {
		switch {
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "File not found"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Not implemented in Phase 1 Go server"})
		return
	}
	if strings.HasPrefix(r.URL.Path, "/sw-download/") {
		http.Error(w, "Service worker download stream unavailable", http.StatusNotFound)
		return
	}
	if s.pubAbs == "" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = io.WriteString(w, "<!doctype html><html><body><h1>AirBridge Go Server</h1><p>Phase 1 API ready. Pass AIRBRIDGE_PUBLIC_DIR to serve the React UI.</p></body></html>")
		return
	}

	// Block dot-prefixed segments inside publicDir while allowing parent dirs like ~/.cache/...
	rel := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if rel != "" && rel != "." {
		for _, seg := range strings.Split(rel, "/") {
			if strings.HasPrefix(seg, ".") {
				http.NotFound(w, r)
				return
			}
		}
		full := filepath.Join(s.pubAbs, filepath.FromSlash(rel))
		if st, err := os.Stat(full); err == nil && !st.IsDir() {
			if strings.HasPrefix(rel, "assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			} else if isNoCacheFile(rel) {
				w.Header().Set("Cache-Control", "no-cache")
			}
			http.ServeFile(w, r, full)
			return
		}
	}

	indexPath := filepath.Join(s.pubAbs, "index.html")
	if _, err := os.Stat(indexPath); err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, indexPath)
}

func isNoCacheFile(rel string) bool {
	switch rel {
	case "index.html", "sw.js", "boot.js", "manifest.webmanifest":
		return true
	default:
		return false
	}
}

func decodeRequestSubpath(r *http.Request, prefix string) (string, error) {
	rawPath := r.URL.EscapedPath()
	if !strings.HasPrefix(rawPath, prefix) {
		return "", vault.ErrForbidden
	}
	rest := strings.TrimPrefix(rawPath, prefix)
	decoded, err := url.PathUnescape(rest)
	if err != nil {
		return "", vault.ErrForbidden
	}
	return decoded, nil
}

func withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

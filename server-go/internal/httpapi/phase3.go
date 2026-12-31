package httpapi

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"path"
	"slices"
	"strconv"
	"strings"

	"github.com/ursishant/airbridge/server-go/internal/preflight"
	"github.com/ursishant/airbridge/server-go/internal/uploads"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

const (
	maxBatchZipPaths = 500
	maxStatPaths     = 500
)

func (s *Server) registerPhase3Routes() {
	s.mux.HandleFunc("POST /api/files/stat", s.handleFilesStat)
	s.mux.HandleFunc("POST /api/files/rename", s.handleFileRename)
	s.mux.HandleFunc("POST /api/files/mkdir", s.handleFileMkdir)
	s.mux.HandleFunc("POST /api/files/move", s.handleFileMove)
	s.mux.HandleFunc("POST /api/files/bulk-delete", s.handleBulkDelete)
	s.mux.HandleFunc("DELETE /api/files/bulk-delete", s.handleBulkDelete)
	s.mux.HandleFunc("POST /api/files/delete", s.handlePostDelete)

	s.mux.HandleFunc("GET /api/download-zip", s.handleDownloadZipRoot)
	s.mux.HandleFunc("GET /api/download-folder/", s.handleDownloadFolder)
	s.mux.HandleFunc("POST /api/download-batch-zip", s.handleDownloadBatchZip)

	s.mux.HandleFunc("GET /api/folder-manifest", s.handleFolderManifestRoot)
	s.mux.HandleFunc("GET /api/folder-manifest/", s.handleFolderManifestSub)

	s.mux.HandleFunc("POST /api/upload-parallel", s.handleUploadParallel)
	s.mux.HandleFunc("GET /api/upload-parallel/{fileId}/status", s.handleUploadParallelStatus)
	s.mux.HandleFunc("POST /api/upload-parallel/{fileId}/pause", s.handleUploadParallelPause)
	s.mux.HandleFunc("POST /api/upload-parallel/abort", s.handleUploadParallelAbortBody)
	s.mux.HandleFunc("DELETE /api/upload-parallel/{fileId}", s.handleUploadParallelAbortPath)
}

func (s *Server) handleFilesStat(w http.ResponseWriter, r *http.Request) {
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 512*1024)).Decode(&body); err != nil || len(body.Paths) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "paths must be a non-empty array"})
		return
	}
	if len(body.Paths) > maxStatPaths {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("Stat request exceeds maximum of %d paths", maxStatPaths)})
		return
	}

	store, release := s.acquireStore()
	defer release()

	permit := s.filePermitFunc(r)
	results := make([]vault.StatResult, 0, len(body.Paths))
	for _, raw := range body.Paths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Each requested path must be a non-empty string"})
			return
		}
		norm, err := vault.NormalizeRelPath(trimmed)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
		if !s.isFilePermitted(r, norm) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
		st, err := store.StatEntryFiltered(trimmed, permit)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
		results = append(results, st)
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

func (s *Server) handleFileRename(w http.ResponseWriter, r *http.Request) {
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Path     string `json:"path"`
		Filename string `json:"filename"`
		OldPath  string `json:"oldPath"`
		NewName  string `json:"newName"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	oldRel := body.Path
	if strings.TrimSpace(oldRel) == "" {
		oldRel = body.Filename
	}
	if strings.TrimSpace(oldRel) == "" {
		oldRel = body.OldPath
	}
	if strings.TrimSpace(oldRel) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Source path is required"})
		return
	}

	trimmedOld := strings.TrimSpace(oldRel)
	normOld, err := vault.NormalizeRelPath(trimmedOld)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
		return
	}
	if !s.isPathOrPrefixPermitted(r, normOld) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}

	store, release := s.acquireStore()
	defer release()

	newRel, isDir, err := store.Rename(normOld, body.NewName)
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrInvalidName):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid new filename"})
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "File or folder not found"})
		case errors.Is(err, vault.ErrConflict):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "An item with that name already exists"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
		}
		return
	}
	if s.sec.RenameTargeted(normOld, newRel, isDir) {
		s.persistConfig()
	}
	s.hub.Broadcast(map[string]any{
		"type":    "files_renamed",
		"oldPath": trimmedOld,
		"newPath": newRel,
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"oldPath":     trimmedOld,
		"newPath":     newRel,
		"isDirectory": isDir,
	})
}

func (s *Server) handleFileMkdir(w http.ResponseWriter, r *http.Request) {
	if !requireJSONContentType(w, r) {
		return
	}
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	var body struct {
		Dir       string `json:"dir"`
		ParentDir string `json:"parentDir"`
		Name      string `json:"name"`
		Path      string `json:"path"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	parentDir := strings.TrimSpace(body.Dir)
	if parentDir == "" {
		parentDir = strings.TrimSpace(body.ParentDir)
	}
	leafName := strings.TrimSpace(body.Name)
	if leafName == "" && strings.TrimSpace(body.Path) != "" {
		normFull, err := vault.NormalizeRelPath(strings.TrimSpace(body.Path))
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
			return
		}
		leafName = path.Base(normFull)
		parentCandidate := path.Dir(normFull)
		if parentCandidate != "." {
			parentDir = parentCandidate
		} else {
			parentDir = ""
		}
	}

	if parentDir != "" {
		normParent, err := vault.NormalizeRelPath(parentDir)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
			return
		}
		if !s.isPathOrPrefixPermitted(r, normParent) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
		parentDir = normParent
	}

	store, release := s.acquireStore()
	defer release()

	newRel, err := store.Mkdir(parentDir, leafName)
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrInvalidName):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid folder name"})
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Parent folder not found"})
		case errors.Is(err, vault.ErrNotDir):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Parent path is not a folder"})
		case errors.Is(err, vault.ErrConflict):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "An item with that name already exists"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
		}
		return
	}

	topFolder := strings.Split(newRel, "/")[0]
	s.hub.Broadcast(map[string]any{
		"type":            "vault_changed",
		"affectedFolders": []string{topFolder},
		"fullRefresh":     parentDir == "",
		"created": map[string]any{
			"path":        newRel,
			"name":        path.Base(newRel),
			"isDirectory": true,
		},
	})
	writeJSON(w, http.StatusCreated, map[string]any{
		"success":     true,
		"path":        newRel,
		"name":        path.Base(newRel),
		"isDirectory": true,
	})
}

func (s *Server) handleFileMove(w http.ResponseWriter, r *http.Request) {
	if !requireJSONContentType(w, r) {
		return
	}
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	var body struct {
		SourcePath      string  `json:"sourcePath"`
		From            string  `json:"from"`
		Path            string  `json:"path"`
		TargetDir       *string `json:"targetDir"`
		DestinationDir  *string `json:"destinationDir"`
		DestinationPath string  `json:"destinationPath"`
		To              string  `json:"to"`
		NewName         string  `json:"newName"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	rawSource := strings.TrimSpace(body.SourcePath)
	if rawSource == "" {
		rawSource = strings.TrimSpace(body.From)
	}
	if rawSource == "" {
		rawSource = strings.TrimSpace(body.Path)
	}
	if rawSource == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Source path is required"})
		return
	}

	normOld, err := vault.NormalizeRelPath(rawSource)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
		return
	}
	if !s.isPathOrPrefixPermitted(r, normOld) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}

	var destDir string
	newLeaf := strings.TrimSpace(body.NewName)
	if body.TargetDir != nil {
		destDir = strings.TrimSpace(*body.TargetDir)
	} else if body.DestinationDir != nil {
		destDir = strings.TrimSpace(*body.DestinationDir)
	} else {
		rawDest := strings.TrimSpace(body.DestinationPath)
		if rawDest == "" {
			rawDest = strings.TrimSpace(body.To)
		}
		if rawDest == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Destination directory or path is required"})
			return
		}
		normDest, err := vault.NormalizeRelPath(rawDest)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid destination path"})
			return
		}
		newLeaf = path.Base(normDest)
		parentCandidate := path.Dir(normDest)
		if parentCandidate != "." {
			destDir = parentCandidate
		}
	}

	if destDir != "" {
		normDestDir, err := vault.NormalizeRelPath(destDir)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid destination path"})
			return
		}
		if !s.isPathOrPrefixPermitted(r, normDestDir) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
		destDir = normDestDir
	}

	store, release := s.acquireStore()
	defer release()

	oldRel, newRel, isDir, unchanged, err := store.Move(normOld, destDir, newLeaf)
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrSelfMove):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Cannot move a folder into itself or a subfolder"})
		case errors.Is(err, vault.ErrInvalidName):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid destination filename"})
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "File or folder not found"})
		case errors.Is(err, vault.ErrNotDir):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Destination is not a folder"})
		case errors.Is(err, vault.ErrConflict):
			writeJSON(w, http.StatusConflict, map[string]string{"error": "An item with that name already exists"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
		}
		return
	}

	if unchanged {
		writeJSON(w, http.StatusOK, map[string]any{
			"success":     true,
			"unchanged":   true,
			"oldPath":     oldRel,
			"newPath":     newRel,
			"name":        path.Base(newRel),
			"isDirectory": isDir,
		})
		return
	}

	configDirty := false
	if s.sec.RenameTargeted(oldRel, newRel, isDir) {
		configDirty = true
	}
	if s.shares != nil && s.shares.MigratePath(oldRel, newRel, isDir) {
		configDirty = true
		s.hub.Broadcast(map[string]any{
			"type":    "share_links_updated",
			"action":  "migrated",
			"oldPath": oldRel,
			"newPath": newRel,
		})
	}
	if configDirty {
		s.persistConfig()
	}

	affected := make([]string, 0, 2)
	oldTop := strings.Split(oldRel, "/")[0]
	newTop := strings.Split(newRel, "/")[0]
	if oldTop != "" {
		affected = append(affected, oldTop)
	}
	if newTop != "" && newTop != oldTop {
		affected = append(affected, newTop)
	}
	touchesRoot := !strings.Contains(oldRel, "/") || !strings.Contains(newRel, "/")

	s.hub.Broadcast(map[string]any{
		"type":            "vault_changed",
		"affectedFolders": affected,
		"fullRefresh":     touchesRoot,
		"moved": map[string]any{
			"oldPath":     oldRel,
			"newPath":     newRel,
			"name":        path.Base(newRel),
			"isDirectory": isDir,
		},
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"oldPath":     oldRel,
		"newPath":     newRel,
		"name":        path.Base(newRel),
		"isDirectory": isDir,
	})
}

func (s *Server) handlePostDelete(w http.ResponseWriter, r *http.Request) {
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Filename string `json:"filename"`
		Path     string `json:"path"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	target := strings.TrimSpace(body.Path)
	if target == "" {
		target = strings.TrimSpace(body.Filename)
	}
	if target == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "File path is required"})
		return
	}
	normTarget, err := vault.NormalizeRelPath(target)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	if !s.isPathOrPrefixPermitted(r, normTarget) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	store, release := s.acquireStore()
	defer release()
	if err := store.Delete(normTarget); err != nil {
		switch {
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "File not found"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		}
		return
	}
	if s.sec.DeleteTargeted(normTarget) {
		s.persistConfig()
	}
	s.hub.Broadcast(map[string]any{"type": "files_deleted", "filenames": []string{target}})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": target})
}

func (s *Server) handleBulkDelete(w http.ResponseWriter, r *http.Request) {
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Paths     []string `json:"paths"`
		Filenames []string `json:"filenames"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 512*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	targets := body.Paths
	if len(targets) == 0 {
		targets = body.Filenames
	}
	if len(targets) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "paths must be a non-empty array"})
		return
	}

	deleted := make([]string, 0, len(targets))
	errs := make([]map[string]string, 0)

	// Delete deepest paths first so child entries clear cleanly before parent folders.
	sorted := slices.Clone(targets)
	slices.SortFunc(sorted, func(a, b string) int {
		return cmp.Compare(strings.Count(b, "/"), strings.Count(a, "/"))
	})

	for _, raw := range sorted {
		name := strings.TrimSpace(raw)
		if name == "" {
			continue
		}
		if norm, err := vault.NormalizeRelPath(name); err == nil && !s.isPathOrPrefixPermitted(r, norm) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
	}

	store, release := s.acquireStore()
	defer release()

	targetedChanged := false
	for _, raw := range sorted {
		name := strings.TrimSpace(raw)
		if name == "" {
			errs = append(errs, map[string]string{"filename": raw, "error": "Invalid path"})
			continue
		}
		if err := store.Delete(name); err != nil {
			msg := "Forbidden"
			if errors.Is(err, vault.ErrNotFound) {
				msg = "Not found"
			}
			errs = append(errs, map[string]string{"filename": name, "error": msg})
			continue
		}
		if s.sec.DeleteTargeted(name) {
			targetedChanged = true
		}
		deleted = append(deleted, name)
	}
	if targetedChanged {
		s.persistConfig()
	}
	if len(deleted) > 0 {
		s.hub.Broadcast(map[string]any{"type": "files_deleted", "filenames": deleted})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":      true,
		"deletedCount": len(deleted),
		"deleted":      deleted,
		"errors":       errs,
	})
}

func (s *Server) handleDownloadZipRoot(w http.ResponseWriter, r *http.Request) {
	s.serveFolderZip(w, r, "", "AirBridge_Files.zip")
}

func (s *Server) handleDownloadFolder(w http.ResponseWriter, r *http.Request) {
	rawRel, err := decodeRequestSubpath(r, "/api/download-folder/")
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid folder path"})
		return
	}
	base := path.Base(strings.TrimSuffix(rawRel, "/"))
	if base == "" || base == "." || base == "/" {
		base = "folder"
	}
	safeName := strings.ReplaceAll(base, `"`, "_") + ".zip"
	s.serveFolderZip(w, r, rawRel, safeName)
}

func (s *Server) servePlannedZip(w http.ResponseWriter, r *http.Request, store *vault.Store, plan vault.StoreZipPlan, zipName string) {
	etag := plan.ETag()
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, zipName))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("ETag", etag)

	start := int64(0)
	end := plan.TotalSize - 1
	status := http.StatusOK
	ifRange := strings.TrimSpace(r.Header.Get("If-Range"))
	allowRange := ifRange == "" || ifRange == etag

	if allowRange {
		if rng := strings.TrimSpace(r.Header.Get("Range")); rng != "" {
			var hasRange, ok bool
			start, end, hasRange, ok = parseSingleByteRange(rng, plan.TotalSize)
			if hasRange && !ok {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", plan.TotalSize))
				w.Header().Set("Content-Length", "0")
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			if hasRange {
				status = http.StatusPartialContent
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, plan.TotalSize))
			}
		}
	}

	contentLen := plan.TotalSize
	if status == http.StatusPartialContent {
		contentLen = end - start + 1
	}
	w.Header().Set("Content-Length", strconv.FormatInt(contentLen, 10))
	w.WriteHeader(status)
	if r.Method == http.MethodHead || contentLen <= 0 {
		return
	}
	_ = store.StreamPlannedZipRange(s.rateLimiter.WrapWriter(r.Context(), w), plan, start, end)
}

func (s *Server) serveFolderZip(w http.ResponseWriter, r *http.Request, relDir, zipName string) {
	store, release := s.acquireStore()
	defer release()
	plan, err := store.PlanFolderZipFiltered(relDir, s.filePermitFunc(r))
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Folder not found"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid folder path"})
		}
		return
	}
	s.servePlannedZip(w, r, store, plan, zipName)
}

func (s *Server) handleDownloadBatchZip(w http.ResponseWriter, r *http.Request) {
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 512*1024)).Decode(&body); err != nil || len(body.Paths) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "paths must be a non-empty array"})
		return
	}
	if len(body.Paths) > maxBatchZipPaths {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("Batch archive request exceeds maximum of %d files", maxBatchZipPaths)})
		return
	}
	hadUnpermittedDescendant := false
	for _, raw := range body.Paths {
		norm, err := vault.NormalizeRelPath(strings.TrimSpace(raw))
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid file path"})
			return
		}
		if !s.isFilePermitted(r, norm) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
			return
		}
		if !s.isPathOrPrefixPermitted(r, norm) {
			hadUnpermittedDescendant = true
		}
	}
	store, release := s.acquireStore()
	defer release()
	plan, err := store.PlanBatchPathsFiltered(body.Paths, s.filePermitFunc(r))
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "One or more requested files were not found"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid file path"})
		}
		return
	}
	if len(plan.Entries) == 0 && hadUnpermittedDescendant {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
		return
	}
	s.servePlannedZip(w, r, store, plan, "AirBridge_Batch.zip")
}

func (s *Server) handleFolderManifestRoot(w http.ResponseWriter, r *http.Request) {
	store, release := s.acquireStore()
	defer release()
	m, err := store.FolderManifestFiltered("", s.filePermitFunc(r))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to build folder manifest"})
		return
	}
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) handleFolderManifestSub(w http.ResponseWriter, r *http.Request) {
	rawRel, err := decodeRequestSubpath(r, "/api/folder-manifest/")
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid folder path"})
		return
	}
	store, release := s.acquireStore()
	defer release()
	m, err := store.FolderManifestFiltered(rawRel, s.filePermitFunc(r))
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "Folder not found"})
		default:
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid folder path"})
		}
		return
	}
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) handleUploadParallel(w http.ResponseWriter, r *http.Request) {
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	if s.uploads == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Parallel upload manager not configured"})
		return
	}
	mr, err := r.MultipartReader()
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Expected multipart/form-data upload"})
		return
	}

	fields := make(map[string]string)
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
			val, _ := io.ReadAll(io.LimitReader(part, 4096))
			_ = part.Close()
			fields[part.FormName()] = strings.TrimSpace(string(val))
			continue
		}

		fileID := fields["fileId"]
		if fileID == "" {
			fileID = r.Header.Get("X-File-Id")
		}
		filename := fields["relativePath"]
		if filename == "" {
			filename = fields["filename"]
		}
		if filename == "" {
			filename = part.FileName()
		}
		chunkIdx, err1 := uploads.ParseChunkInt(fields["chunkIndex"])
		totalChunks, err2 := uploads.ParseChunkInt(fields["totalChunks"])
		if err1 != nil || err2 != nil {
			_ = part.Close()
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "chunkIndex and totalChunks are required before file part"})
			return
		}

		ownerID := s.resolveClientDeviceID(r)
		if !isLoopbackRequest(r) && ownerID == "" {
			_ = part.Close()
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Verified device identity required"})
			return
		}
		approved, ok := s.verifyUploadPreflight(w, r)
		if !ok {
			_ = part.Close()
			return
		}
		if approved != nil {
			if pfErr := s.preflight.CheckRequestContentLength(approved.SessionID, r.ContentLength); pfErr != nil {
				_ = part.Close()
				writePreflightErr(w, pfErr)
				return
			}
		}
		store, release, storeErr := s.acquireUploadStore(approved)
		if storeErr != nil {
			_ = part.Close()
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Approved save folder is unavailable"})
			return
		}
		requestedPolicy := fields["collisionPolicy"]
		if requestedPolicy == "" {
			requestedPolicy = strings.TrimSpace(r.URL.Query().Get("collisionPolicy"))
		}
		effectivePolicy := s.resolveUploadCollisionPolicy(r, requestedPolicy)
		requestedOverwrite := strings.EqualFold(strings.TrimSpace(requestedPolicy), "overwrite")
		var reservation *preflight.UploadReservation
		if approved != nil {
			var pfErr *preflight.Error
			reservation, pfErr = s.preflight.ReserveParallelUploadSlot(approved.SessionID, fileID, filename, effectivePolicy, parsePartContentLength(part))
			if pfErr != nil {
				release()
				_ = part.Close()
				writePreflightErr(w, pfErr)
				return
			}
			filename = reservation.Target.RelativePath
			effectivePolicy = reservation.Target.Policy
		}
		if effectivePolicy == "overwrite" || requestedOverwrite {
			if status, msg := s.checkUploadOverwriteAllowed(r, store, filename); status != 0 {
				if reservation != nil {
					s.preflight.ReleaseParallelIfEmpty(approved.SessionID, fileID)
				}
				release()
				_ = part.Close()
				writeJSON(w, status, map[string]string{"error": msg})
				return
			}
		}
		var reader io.Reader = s.rateLimiter.WrapReader(r.Context(), part)
		rollbackChunk := func() {}
		if reservation != nil {
			reader, rollbackChunk = s.preflight.WrapChunkBudgetReader(reservation, chunkIdx, reader)
		}
		mtime, hasMtime := parseValidMtimeMs(fields["mtimeMs"])
		st, completed, saveErr := s.uploads.WriteChunkWithPolicyAndMtime(fileID, ownerID, filename, effectivePolicy, chunkIdx, totalChunks, reader, store, func(normRel string) bool {
			return s.isFilePermitted(r, normRel)
		}, mtime, hasMtime)
		_ = part.Close()
		if saveErr != nil {
			rollbackChunk()
			if reservation != nil {
				var pfErr *preflight.Error
				if errors.As(saveErr, &pfErr) {
					_ = s.uploads.Abort(strings.TrimSpace(fileID), ownerID)
					s.preflight.ReleaseParallelUploadSlot(approved.SessionID, fileID)
					release()
					writePreflightErr(w, pfErr)
					return
				}
				if errors.Is(saveErr, uploads.ErrOverwriteForbidden) || errors.Is(saveErr, uploads.ErrAborted) {
					s.preflight.ReleaseParallelUploadSlot(approved.SessionID, fileID)
				} else {
					s.preflight.ReleaseParallelIfEmpty(approved.SessionID, fileID)
				}
			}
			release()
			writeUploadErr(w, saveErr)
			return
		}
		if completed && reservation != nil {
			if pfErr := s.preflight.CompleteUploadSlot(reservation, st.SavedSize); pfErr != nil {
				_ = store.Delete(st.SavedName)
				s.preflight.ReleaseParallelUploadSlot(approved.SessionID, fileID)
				release()
				writePreflightErr(w, pfErr)
				return
			}
		}
		trailingFields := drainParallelTrailingFields(mr)
		if !hasMtime {
			if trailingMtime, ok := parseValidMtimeMs(trailingFields["mtimeMs"]); ok {
				if applied, completedSavedName, wasSkipped := s.uploads.SetMtime(fileID, ownerID, trailingMtime); applied && completedSavedName != "" && !wasSkipped {
					_ = store.SetMtime(completedSavedName, trailingMtime)
				}
			}
		}
		release()
		if completed {
			s.hub.Broadcast(map[string]any{
				"type":  "files_uploaded",
				"files": []map[string]any{{"name": path.Base(st.SavedName), "relativePath": st.SavedName, "size": st.SavedSize}},
			})
		}
		writeJSON(w, http.StatusOK, parallelChunkPayload(st, chunkIdx))
		return
	}
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No chunk file provided"})
}

const (
	maxParallelTrailingParts      = 16
	maxParallelTrailingPartBytes  = 4096
	maxParallelTrailingTotalBytes = 16 * 1024
)

func drainParallelTrailingFields(mr *multipart.Reader) map[string]string {
	trailing := make(map[string]string)
	var totalRead int64
	for count := 0; count < maxParallelTrailingParts && totalRead < maxParallelTrailingTotalBytes; count++ {
		p, err := mr.NextPart()
		if err != nil {
			break
		}
		if p.FileName() != "" {
			_ = p.Close()
			break
		}
		remaining := maxParallelTrailingTotalBytes - totalRead
		partLimit := int64(maxParallelTrailingPartBytes)
		if remaining < partLimit {
			partLimit = remaining
		}
		val, readErr := io.ReadAll(io.LimitReader(p, partLimit+1))
		_ = p.Close()
		totalRead += int64(len(val))
		if readErr != nil || int64(len(val)) > partLimit {
			break
		}
		if formName := p.FormName(); formName != "" {
			trailing[formName] = strings.TrimSpace(string(val))
		}
	}
	return trailing
}

func parallelChunkPayload(st uploads.Status, chunkIndex int) map[string]any {
	out := map[string]any{
		"success":       true,
		"exists":        true,
		"completed":     st.Status == "completed",
		"aborted":       st.Status == "aborted",
		"paused":        st.Status == "paused",
		"fileId":        st.FileID,
		"filename":      st.Filename,
		"chunkIndex":    chunkIndex,
		"receivedCount": st.ReceivedCount,
		"totalChunks":   st.TotalChunks,
		"status":        st.Status,
	}
	if st.SavedName != "" {
		out["savedName"] = st.SavedName
		out["savedSize"] = st.SavedSize
		out["file"] = map[string]any{
			"name":         path.Base(st.SavedName),
			"relativePath": st.SavedName,
			"size":         st.SavedSize,
		}
	}
	return out
}

func parallelStatusPayload(st uploads.Status, exists bool) map[string]any {
	out := map[string]any{
		"success":        true,
		"exists":         exists,
		"completed":      st.Status == "completed",
		"aborted":        st.Status == "aborted",
		"paused":         st.Status == "paused",
		"fileId":         st.FileID,
		"filename":       st.Filename,
		"totalChunks":    st.TotalChunks,
		"receivedCount":  st.ReceivedCount,
		"receivedChunks": st.ReceivedChunks,
		"status":         st.Status,
	}
	if st.SavedName != "" {
		out["savedName"] = st.SavedName
		out["savedSize"] = st.SavedSize
		out["file"] = map[string]any{
			"name":         path.Base(st.SavedName),
			"relativePath": st.SavedName,
			"size":         st.SavedSize,
		}
	}
	return out
}

func (s *Server) handleUploadParallelStatus(w http.ResponseWriter, r *http.Request) {
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	if s.uploads == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Parallel upload manager not configured"})
		return
	}
	ownerID := s.resolveClientDeviceID(r)
	if !isLoopbackRequest(r) && ownerID == "" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Verified device identity required"})
		return
	}
	st, err := s.uploads.GetStatus(r.PathValue("fileId"), ownerID)
	if err != nil {
		if errors.Is(err, uploads.ErrNotFound) {
			writeJSON(w, http.StatusOK, map[string]any{
				"exists":         false,
				"completed":      false,
				"aborted":        false,
				"receivedChunks": []int{},
				"receivedCount":  0,
				"totalChunks":    0,
				"chunkSize":      0,
				"fileSize":       nil,
				"paused":         false,
			})
			return
		}
		writeUploadErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, parallelStatusPayload(st, true))
}

func (s *Server) handleUploadParallelPause(w http.ResponseWriter, r *http.Request) {
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	if s.uploads == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Parallel upload manager not configured"})
		return
	}
	ownerID := s.resolveClientDeviceID(r)
	if !isLoopbackRequest(r) && ownerID == "" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Verified device identity required"})
		return
	}
	st, err := s.uploads.Pause(r.PathValue("fileId"), ownerID)
	if err != nil {
		writeUploadErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleUploadParallelAbortBody(w http.ResponseWriter, r *http.Request) {
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		FileID string `json:"fileId"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	s.abortUploadID(w, r, body.FileID)
}

func (s *Server) handleUploadParallelAbortPath(w http.ResponseWriter, r *http.Request) {
	if !s.requireUploadsAllowed(w, r) {
		return
	}
	s.abortUploadID(w, r, r.PathValue("fileId"))
}

func (s *Server) abortUploadID(w http.ResponseWriter, r *http.Request, fileID string) {
	if s.uploads == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Parallel upload manager not configured"})
		return
	}
	ownerID := s.resolveClientDeviceID(r)
	if !isLoopbackRequest(r) && ownerID == "" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Verified device identity required"})
		return
	}
	if err := s.uploads.Abort(strings.TrimSpace(fileID), ownerID); err != nil {
		writeUploadErr(w, err)
		return
	}
	s.preflight.ReleaseParallelByFileID(strings.TrimSpace(fileID))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "fileId": fileID, "status": "aborted"})
}

func writeUploadErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, uploads.ErrInvalidFileID), errors.Is(err, uploads.ErrInvalidChunk):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, uploads.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, uploads.ErrForbidden), errors.Is(err, uploads.ErrOverwriteForbidden):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
	case errors.Is(err, vault.ErrForbidden):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Forbidden"})
	case errors.Is(err, uploads.ErrAborted):
		writeJSON(w, http.StatusGone, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Upload failed"})
	}
}

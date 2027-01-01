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
	"time"

	"github.com/ursishant/airbridge/server-go/internal/share"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func (s *Server) registerShareRoutes() {
	s.mux.HandleFunc("POST /api/share-links", s.handleShareCreate)
	s.mux.HandleFunc("GET /api/share-links", s.handleShareList)
	s.mux.HandleFunc("GET /api/share-links/{id}", s.handleShareGet)
	s.mux.HandleFunc("PATCH /api/share-links/{id}", s.handleSharePatch)
	s.mux.HandleFunc("DELETE /api/share-links/{id}", s.handleShareDelete)
	s.mux.HandleFunc("POST /api/share-links/{id}/requests/{requestId}/decision", s.handleShareRequestDecision)

	s.mux.HandleFunc("GET /api/share/{token}/meta", s.handleShareMeta)
	s.mux.HandleFunc("GET /api/share/{token}/entries", s.handleShareEntries)
	s.mux.HandleFunc("POST /api/share/{token}/verify", s.handleShareVerify)
	s.mux.HandleFunc("GET /api/share/{token}/encrypted-header", s.handleShareEncryptedHeader)
	s.mux.HandleFunc("HEAD /api/share/{token}/encrypted-header", s.handleShareEncryptedHeader)
	s.mux.HandleFunc("GET /api/share/{token}/download", s.handleShareDownload)
	s.mux.HandleFunc("HEAD /api/share/{token}/download", s.handleShareDownload)
	s.mux.HandleFunc("GET /api/share/{token}/preview", s.handleSharePreview)
	s.mux.HandleFunc("HEAD /api/share/{token}/preview", s.handleSharePreview)
	s.mux.HandleFunc("GET /api/share/{token}/events", s.handleShareEvents)
	s.mux.HandleFunc("POST /api/share/{token}/request-access", s.handleShareRequestAccess)
	s.mux.HandleFunc("GET /api/share/{token}/request-status/{requestId}", s.handleShareRequestStatus)
	s.mux.HandleFunc("POST /api/share/{token}/upload", s.handleShareUpload)
}

type shareGuardOptions struct {
	requireSendMode         bool
	includeRequirePinHint   bool
	allowExhaustedWithLease bool
}

func (s *Server) validateShareAccess(w http.ResponseWriter, r *http.Request, opts shareGuardOptions) (share.Link, bool) {
	var (
		link share.Link
		err  error
	)
	if opts.allowExhaustedWithLease {
		link, err = s.shares.ValidateActiveWithLease(r.PathValue("token"), clientIP(r))
	} else {
		link, err = s.shares.ValidateActive(r.PathValue("token"))
	}
	if err != nil {
		writeShareErr(w, err)
		return share.Link{}, false
	}
	if opts.requireSendMode && link.Mode == "receive" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "This link is configured for receiving uploads only"})
		return share.Link{}, false
	}
	if !s.checkShareAccess(r, link) {
		if opts.includeRequirePinHint {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Share PIN verification required", "requirePin": true})
		} else {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Share PIN verification required"})
		}
		return share.Link{}, false
	}
	return link, true
}

func (s *Server) createShareLink(w http.ResponseWriter, opts share.CreateOptions) (*share.Link, bool) {
	link, err := s.shares.CreateFromOptions(opts)
	if err != nil {
		if errors.Is(err, share.ErrInvalidPIN) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error(), "errorCode": "SHARE_INVALID_PIN_FORMAT"})
			return nil, false
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return nil, false
	}
	return link, true
}

func (s *Server) finishShareCreate(w http.ResponseWriter, link share.Link) {
	if link.Ephemeral && link.Mode == "send" && link.ExpiresAt > 0 {
		s.scheduleEphemeralExpiry(link)
	}
	s.saveConfigState()
	s.hub.Broadcast(map[string]any{
		"type":   "share_links_updated",
		"action": "created",
		"id":     link.ID,
		"path":   link.Path,
	})
	writeJSON(w, http.StatusCreated, s.shareLinkResponse(link))
}

type trackingResponseWriter struct {
	http.ResponseWriter
	statusCode   int
	writeErr     error
	bytesWritten int64
}

func (tw *trackingResponseWriter) WriteHeader(code int) {
	tw.statusCode = code
	tw.ResponseWriter.WriteHeader(code)
}

func (tw *trackingResponseWriter) Write(p []byte) (int, error) {
	n, err := tw.ResponseWriter.Write(p)
	tw.bytesWritten += int64(n)
	if err != nil && tw.writeErr == nil {
		tw.writeErr = err
	}
	return n, err
}

func (tw *trackingResponseWriter) Unwrap() http.ResponseWriter {
	return tw.ResponseWriter
}

func isAllASCIIDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// parseShareByteRange validates an HTTP Range header against fileSize before quota consumption.
// Returns (nil, true) when no Range header is present, (range, true) for a valid single byte range,
// or (nil, false) when the header is malformed, multi-range, or unsatisfiable (416).
func parseShareByteRange(rangeHeader string, fileSize int64) (*share.ByteRange, bool) {
	raw := strings.TrimSpace(rangeHeader)
	if raw == "" {
		return nil, true
	}
	if len(raw) < 6 || !strings.EqualFold(raw[:6], "bytes=") {
		return nil, false
	}
	spec := strings.TrimSpace(raw[6:])
	if spec == "" || strings.Contains(spec, ",") {
		return nil, false
	}
	startStr, endStr, ok := strings.Cut(spec, "-")
	if !ok {
		return nil, false
	}
	startStr = strings.TrimSpace(startStr)
	endStr = strings.TrimSpace(endStr)
	if fileSize <= 0 {
		return nil, false
	}
	if startStr == "" {
		if !isAllASCIIDigits(endStr) {
			return nil, false
		}
		suffix, err := strconv.ParseInt(endStr, 10, 64)
		if err != nil || suffix <= 0 {
			return nil, false
		}
		start := fileSize - suffix
		if start < 0 {
			start = 0
		}
		return &share.ByteRange{Start: start, End: fileSize - 1, FileSize: fileSize}, true
	}
	if !isAllASCIIDigits(startStr) {
		return nil, false
	}
	start, err := strconv.ParseInt(startStr, 10, 64)
	if err != nil || start < 0 || start >= fileSize {
		return nil, false
	}
	end := fileSize - 1
	if endStr != "" {
		if !isAllASCIIDigits(endStr) {
			return nil, false
		}
		parsedEnd, err := strconv.ParseInt(endStr, 10, 64)
		if err != nil || parsedEnd < start {
			return nil, false
		}
		if parsedEnd < end {
			end = parsedEnd
		}
	}
	return &share.ByteRange{Start: start, End: end, FileSize: fileSize}, true
}

func shareMaxDownloadsAny(l share.Link) any {
	if l.MaxDownloads > 0 {
		return l.MaxDownloads
	}
	return nil
}

func shareDownloadBroadcastPayload(action string, link share.Link) map[string]any {
	return map[string]any{
		"type":               "share_links_updated",
		"action":             action,
		"id":                 link.ID,
		"path":               link.Path,
		"downloadCount":      link.DownloadCount,
		"completedDownloads": link.CompletedDownloads,
		"activeDownloads":    link.ActiveDownloads,
		"maxDownloads":       shareMaxDownloadsAny(link),
		"singleUse":          link.SingleUse,
		"ephemeral":          link.Ephemeral,
	}
}

func shareReceiptSSEPayload(status, mode string, link share.Link) map[string]any {
	return map[string]any{
		"status":             status,
		"mode":               mode,
		"downloadCount":      link.DownloadCount,
		"completedDownloads": link.CompletedDownloads,
		"activeDownloads":    link.ActiveDownloads,
		"maxDownloads":       shareMaxDownloadsAny(link),
		"singleUse":          link.SingleUse,
		"ephemeral":          link.Ephemeral,
	}
}

func writeSSEHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
}

func (s *Server) consumeShareDownloadWithRange(w http.ResponseWriter, tok, ip string, br *share.ByteRange) (share.Link, share.DownloadLeaseHandle, bool) {
	consumed, handle, err := s.shares.ConsumeDownloadWithRange(tok, ip, br)
	if err != nil {
		writeShareErr(w, err)
		return share.Link{}, share.DownloadLeaseHandle{}, false
	}
	s.saveConfigState()
	s.hub.Broadcast(shareDownloadBroadcastPayload("consumed", consumed))
	s.hub.Broadcast(shareDownloadBroadcastPayload("download_started", consumed))
	s.shares.NotifySSE(consumed.ID, shareReceiptSSEPayload("download_started", "send", consumed), false)
	return consumed, handle, true
}

func (s *Server) finishShareDownloadWithLease(handle share.DownloadLeaseHandle, streamCompleted, servedFullFile bool) {
	res, ok := s.shares.FinishDownloadWithLease(handle, streamCompleted, servedFullFile)
	if !ok {
		return
	}
	updated := res.Link
	s.saveConfigState()
	if res.DownloadCompleted {
		s.hub.Broadcast(shareDownloadBroadcastPayload("download_completed", updated))
		s.shares.NotifySSE(updated.ID, shareReceiptSSEPayload("download_completed", "send", updated), false)
	}
	if res.CompletedExhausted && updated.ActiveDownloads == 0 && !res.HasActiveLeases {
		s.shares.NotifySSE(updated.ID, shareReceiptSSEPayload("exhausted", "send", updated), true)
		if updated.Ephemeral {
			s.tryPurgeEphemeralLinkByID(updated.ID)
		}
		return
	}
	if s.shares.ShouldPurgeOnFinish(updated.ID) {
		s.tryPurgeEphemeralLinkByID(updated.ID)
	}
}

func (s *Server) cancelEphemeralExpiry(linkID string) {
	s.ephemeralMu.Lock()
	if timer, ok := s.ephemeralTimers[linkID]; ok {
		timer.Stop()
		delete(s.ephemeralTimers, linkID)
	}
	s.ephemeralMu.Unlock()
}

func (s *Server) scheduleEphemeralExpiry(link share.Link) {
	if !link.Ephemeral || link.Mode != "send" || link.ExpiresAt <= 0 {
		return
	}
	delay := time.Until(time.UnixMilli(link.ExpiresAt))
	if delay < 0 {
		delay = 0
	}
	s.ephemeralMu.Lock()
	if prev, ok := s.ephemeralTimers[link.ID]; ok {
		prev.Stop()
	}
	linkID := link.ID
	s.ephemeralTimers[linkID] = time.AfterFunc(delay, func() {
		s.ephemeralMu.Lock()
		delete(s.ephemeralTimers, linkID)
		s.ephemeralMu.Unlock()

		cur, exists := s.shares.GetByID(linkID)
		if !exists || !cur.Ephemeral || cur.Mode != "send" {
			return
		}
		if cur.ExpiresAt > 0 && time.Now().UnixMilli() < cur.ExpiresAt && !cur.Revoked {
			s.scheduleEphemeralExpiry(cur)
			return
		}
		s.shares.NotifySSE(cur.ID, map[string]any{"status": "expired", "mode": cur.Mode}, true)
		s.requestEphemeralPurge(cur.ID)
	})
	s.ephemeralMu.Unlock()
}

func (s *Server) requestEphemeralPurge(linkID string) {
	if _, ok := s.shares.RequestPurge(linkID); !ok {
		return
	}
	s.tryPurgeEphemeralLinkByID(linkID)
}

func (s *Server) tryPurgeEphemeralLinkByID(linkID string) {
	claimed, ok := s.shares.TryClaimPurge(linkID)
	if !ok {
		return
	}
	s.cancelEphemeralExpiry(claimed.ID)
	s.purgeEphemeralLink(claimed)
	s.saveConfigState()
}

func (s *Server) purgeEphemeralLink(link share.Link) {
	if !link.Ephemeral || link.Mode != "send" {
		return
	}
	items := link.Items()
	if len(items) == 0 {
		return
	}
	store, release := s.acquireStore()
	defer release()

	deleted := make([]string, 0, len(items))
	targetedChanged := false
	for _, item := range items {
		if item.RelPath == "" {
			continue
		}
		if s.shares.IsPathReferencedByOtherActiveLink(link.ID, item.RelPath) {
			continue
		}
		if err := store.Delete(item.RelPath); err != nil {
			continue
		}
		if s.sec.DeleteTargeted(item.RelPath) {
			targetedChanged = true
		}
		deleted = append(deleted, item.RelPath)
	}
	if targetedChanged {
		s.persistConfig()
	}
	if len(deleted) > 0 {
		s.hub.Broadcast(map[string]any{
			"type":      "files_deleted",
			"filenames": deleted,
		})
	}
}

func (s *Server) serveSharePlannedZip(
	w http.ResponseWriter,
	r *http.Request,
	store *vault.Store,
	tok string,
	plan vault.StoreZipPlan,
	zipName func(consumed share.Link) string,
) {
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Length", strconv.FormatInt(plan.TotalSize, 10))
		w.WriteHeader(http.StatusOK)
		return
	}
	consumed, handle, ok := s.consumeShareDownloadWithRange(w, tok, clientIP(r), nil)
	if !ok {
		return
	}
	tw := &trackingResponseWriter{ResponseWriter: w, statusCode: http.StatusOK}
	tw.Header().Set("Content-Type", "application/zip")
	tw.Header().Set("Content-Length", strconv.FormatInt(plan.TotalSize, 10))
	tw.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(zipName(consumed), `"`, "_")+`.zip"`)
	tw.Header().Set("Cache-Control", "no-store")
	streamErr := store.StreamPlannedZip(s.rateLimiter.WrapWriter(r.Context(), tw), plan)
	completed := streamErr == nil && tw.writeErr == nil && r.Context().Err() == nil && tw.statusCode < 400 && tw.bytesWritten >= plan.TotalSize
	s.finishShareDownloadWithLease(handle, completed, true)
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
		Ephemeral      bool     `json:"ephemeral"`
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
		isHost := s.isHostAuthorized(r)
		requireReview := s.state.RoomSettings().RequireReceiveReview
		if !isHost && requireReview && body.AutoAccept != nil && *body.AutoAccept {
			writeJSON(w, http.StatusForbidden, map[string]string{
				"error":     "Host review is required for incoming uploads; auto-accept cannot be enabled",
				"errorCode": "SHARE_HOST_REVIEW_REQUIRED",
			})
			return
		}
		effectiveAutoAccept := autoAccept
		if !isHost && requireReview {
			effectiveAutoAccept = false
		}
		link, ok := s.createShareLink(w, share.CreateOptions{
			Mode:           "receive",
			Name:           strings.TrimSpace(body.Name),
			PIN:            strings.TrimSpace(body.PIN),
			RequirePIN:     requirePIN,
			MaxDownloads:   maxDL,
			SingleUse:      body.SingleUse,
			AutoAccept:     effectiveAutoAccept,
			ExpiresIn:      body.ExpiresIn,
			ExpiresMinutes: body.ExpiresMinutes,
		})
		if !ok {
			return
		}
		store, release := s.acquireStore()
		err := store.EnsureDir(link.DropFolder)
		release()
		if err != nil {
			_, _ = s.shares.Delete(link.ID)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to create drop folder"})
			return
		}
		s.finishShareCreate(w, *link)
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
		if !st.IsDirectory && s.isShareTargetedExcluded(canon) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Targeted files cannot be shared via public link"})
			return
		}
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

	link, ok := s.createShareLink(w, share.CreateOptions{
		Mode:           "send",
		Items:          items,
		Name:           strings.TrimSpace(body.Name),
		PIN:            strings.TrimSpace(body.PIN),
		RequirePIN:     requirePIN,
		MaxDownloads:   maxDL,
		SingleUse:      body.SingleUse,
		Ephemeral:      body.Ephemeral,
		AutoAccept:     autoAccept,
		ExpiresIn:      body.ExpiresIn,
		ExpiresMinutes: body.ExpiresMinutes,
	})
	if !ok {
		return
	}
	s.finishShareCreate(w, *link)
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
		"success":            true,
		"link":               l,
		"id":                 l.ID,
		"token":              l.Token,
		"sharePath":          l.SharePath,
		"mode":               l.Mode,
		"path":               l.Path,
		"items":              l.Items(),
		"isBundle":           l.IsBundle,
		"dropFolder":         l.DropFolderPtr(),
		"name":               l.Name,
		"isDirectory":        l.IsDirectory,
		"size":               l.Size,
		"fileCount":          l.FileCount,
		"createdAt":          l.CreatedAt,
		"expiresAt":          l.ExpiresAt,
		"expiresIn":          l.ExpiresIn,
		"requiresPin":        l.RequiresPIN,
		"requirePin":         l.RequiresPIN,
		"pin":                l.HostPIN(),
		"maxDownloads":       maxDL,
		"singleUse":          l.SingleUse,
		"ephemeral":          l.Ephemeral,
		"autoAccept":         l.AutoAccept,
		"downloadCount":      l.DownloadCount,
		"completedDownloads": l.CompletedDownloads,
		"activeDownloads":    l.ActiveDownloads,
		"uploadCount":        l.UploadCount,
		"pendingRequests":    pending,
		"revoked":            l.Revoked,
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
	if !s.isHostAuthorized(r) && s.state.RoomSettings().RequireReceiveReview && body.AutoAccept != nil && *body.AutoAccept {
		if existing, exists := s.shares.GetByID(r.PathValue("id")); exists && existing.Mode == "receive" {
			writeJSON(w, http.StatusForbidden, map[string]string{
				"error":     "Host review is required for incoming uploads; auto-accept cannot be enabled",
				"errorCode": "SHARE_HOST_REVIEW_REQUIRED",
			})
			return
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
		if updated.Ephemeral {
			s.requestEphemeralPurge(updated.ID)
		}
	} else if res.PINChanged || res.ExpiryChanged || res.SingleUseChanged || res.MaxDownloadsChanged || res.AutoAcceptChanged {
		if res.ExpiryChanged && updated.Ephemeral {
			if updated.ExpiresAt > 0 {
				s.scheduleEphemeralExpiry(updated)
			} else {
				s.cancelEphemeralExpiry(updated.ID)
			}
		}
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
	s.cancelEphemeralExpiry(deleted.ID)
	if deleted.Ephemeral && deleted.Mode == "send" && deleted.ActiveDownloads == 0 {
		s.purgeEphemeralLink(deleted)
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
	if meta.Mode == "receive" && s.state.RoomSettings().RequireReceiveReview {
		meta.AutoAccept = false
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

func validateShareSubPath(raw string, allowEmpty bool) (string, int, string) {
	if raw == "" {
		if allowEmpty {
			return "", 0, ""
		}
		return "", http.StatusBadRequest, "Invalid path"
	}
	if strings.ContainsRune(raw, '\x00') || strings.ContainsRune(raw, '\\') {
		return "", http.StatusBadRequest, "Invalid path"
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		if allowEmpty {
			return "", 0, ""
		}
		return "", http.StatusBadRequest, "Invalid path"
	}
	if strings.HasPrefix(trimmed, "/") {
		return "", http.StatusBadRequest, "Invalid path"
	}
	if len(trimmed) >= 2 && trimmed[1] == ':' && ((trimmed[0] >= 'a' && trimmed[0] <= 'z') || (trimmed[0] >= 'A' && trimmed[0] <= 'Z')) {
		return "", http.StatusBadRequest, "Invalid path"
	}
	segs := strings.Split(trimmed, "/")
	clean := make([]string, 0, len(segs))
	for _, seg := range segs {
		if seg == "" || seg == "." || seg == ".." {
			return "", http.StatusBadRequest, "Invalid path"
		}
		if strings.HasPrefix(seg, ".") {
			return "", http.StatusForbidden, "Forbidden path"
		}
		clean = append(clean, seg)
	}
	return strings.Join(clean, "/"), 0, ""
}

func (s *Server) isShareTargetedExcluded(vaultRel string) bool {
	if vaultRel == "" {
		return false
	}
	_, restricted := s.sec.GetTargetedFile(vaultRel)
	return restricted
}

func (s *Server) handleShareEntries(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	link, ok := s.validateShareAccess(w, r, shareGuardOptions{requireSendMode: true, includeRequirePinHint: true})
	if !ok {
		return
	}
	items := link.Items()
	itemIdx, ok := parseRequestedItemIndex(r, len(items))
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Invalid item index"})
		return
	}
	if link.IsBundle && len(items) > 1 && itemIdx == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Specify an item index to browse a folder in a bundle"})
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
	if !target.IsDirectory {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Only shared folders can be browsed"})
		return
	}

	subPath, errStatus, errMsg := validateShareSubPath(r.URL.Query().Get("path"), true)
	if errStatus != 0 {
		statusName := "bad_request"
		if errStatus == http.StatusForbidden {
			statusName = "forbidden"
		}
		writeJSON(w, errStatus, map[string]string{"status": statusName, "error": errMsg})
		return
	}

	store, release := s.acquireStore()
	defer release()

	if subPath != "" {
		stat, err := store.StatEntry(target.RelPath + "/" + subPath)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]string{"status": "forbidden", "error": "Access denied"})
			return
		}
		if !stat.Exists {
			writeJSON(w, http.StatusNotFound, map[string]string{"status": "not_found", "error": "The requested folder was not found"})
			return
		}
		if !stat.IsDirectory {
			writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Path is not a directory"})
			return
		}
	}

	entries, err := store.ListShareDirFiltered(target.RelPath, subPath, func(vaultRel string) bool {
		return !s.isShareTargetedExcluded(vaultRel)
	})
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"status": "not_found", "error": "The requested folder was not found"})
		case errors.Is(err, vault.ErrForbidden):
			writeJSON(w, http.StatusForbidden, map[string]string{"status": "forbidden", "error": "Access denied"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"status": "error", "error": "Failed to read shared folder entries"})
		}
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"itemIndex": itemIdx,
		"rootName":  target.Name,
		"path":      subPath,
		"entries":   entries,
	})
}

func (s *Server) notifyTransferConsumed(consumed share.Link) {
	maxDL := shareMaxDownloadsAny(consumed)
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
	link, ok := s.validateShareAccess(w, r, shareGuardOptions{includeRequirePinHint: true})
	if !ok {
		return
	}

	var body struct {
		Action      string   `json:"action"`
		ItemIndex   *int     `json:"itemIndex"`
		Path        string   `json:"path"`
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
	var subPath string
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
		}
		if body.Path != "" {
			if link.IsBundle && len(items) > 1 && itemIdx == nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Specify an item index to request access to a file inside a bundle folder", "errorCode": "SHARE_INVALID_ITEM_INDEX"})
				return
			}
			validSub, errStatus, errMsg := validateShareSubPath(body.Path, false)
			if errStatus != 0 {
				writeJSON(w, errStatus, map[string]string{"error": errMsg})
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
			if !target.IsDirectory {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Subpaths are only supported for shared folders"})
				return
			}
			combinedRel := target.RelPath + "/" + validSub
			if s.isShareTargetedExcluded(combinedRel) {
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "The requested item was not found"})
				return
			}
			store, release := s.acquireStore()
			stat, statErr := store.StatEntry(combinedRel)
			release()
			if statErr != nil {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied"})
				return
			}
			if !stat.Exists {
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "The requested item was not found"})
				return
			}
			if stat.IsDirectory {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Folders cannot be accessed as a single file"})
				return
			}
			subPath = validSub
			summary = fmt.Sprintf("%s (%s)", path.Base(validSub), formatBytesCompact(stat.Size))
		} else if itemIdx != nil {
			summary = fmt.Sprintf("%s (%s)", items[*itemIdx].Name, formatBytesCompact(items[*itemIdx].Size))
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

	forceApproval := link.Mode == "receive" && s.state.RoomSettings().RequireReceiveReview
	guestReq, updatedLink, err := s.shares.CreateAccessRequestWithPolicyAndPath(tok, ip, deviceLabel, action, itemIdx, subPath, summary, manifest, forceApproval)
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
	if _, ok := s.validateShareAccess(w, r, shareGuardOptions{includeRequirePinHint: true}); !ok {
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
			payload := map[string]any{"status": statusName}
			if inactiveLink, ok := s.shares.GetLinkByToken(tok); ok {
				payload = shareReceiptSSEPayload(statusName, inactiveLink.Mode, inactiveLink)
			}
			writeSSEHeaders(w)
			writeSSEFrame(w, payload)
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
	writeSSEHeaders(w)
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
	link, ok := s.validateShareAccess(w, r, shareGuardOptions{requireSendMode: true})
	if !ok {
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
	rawSubPath := r.URL.Query().Get("path")
	var subPath string
	if rawSubPath != "" {
		validSub, errStatus, errMsg := validateShareSubPath(rawSubPath, false)
		if errStatus != 0 {
			statusName := "bad_request"
			if errStatus == http.StatusForbidden {
				statusName = "forbidden"
			}
			writeJSON(w, errStatus, map[string]string{"status": statusName, "error": errMsg})
			return
		}
		subPath = validSub
	}
	if !link.AutoAccept {
		approvalTok := extractShareApprovalToken(r)
		if !s.shares.VerifyApprovalTokenWithPath(approvalTok, link.ID, ip, "download", itemIdx, subPath) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Host approval required before downloading", "status": "approval_required"})
			return
		}
	}
	if len(items) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		return
	}
	target := items[0]
	if itemIdx != nil {
		target = items[*itemIdx]
	}

	targetRel := target.RelPath
	targetName := target.Name
	targetIsDir := target.IsDirectory
	if subPath != "" {
		if !target.IsDirectory {
			writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Subpaths are only supported for shared folders"})
			return
		}
		targetRel = target.RelPath + "/" + subPath
		targetName = path.Base(subPath)
		targetIsDir = false
	}
	if !targetIsDir && s.isShareTargetedExcluded(targetRel) {
		writeJSON(w, http.StatusNotFound, map[string]string{"status": "not_found", "error": "The requested item was not found"})
		return
	}

	store, release := s.acquireStore()
	defer release()
	prefix, err := share.ReadABENC2HeaderPrefixForPath(store, targetRel, targetName, targetIsDir)
	if err != nil {
		switch {
		case errors.Is(err, share.ErrIsDir), errors.Is(err, vault.ErrIsDir), errors.Is(err, share.ErrCorruptHdr):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		case errors.Is(err, share.ErrNotAbenc), errors.Is(err, share.ErrNotAbenc2):
			writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": err.Error()})
		case errors.Is(err, vault.ErrForbidden):
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied"})
		case errors.Is(err, vault.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to read encrypted header"})
		}
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.Itoa(len(prefix)))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(prefix)
}

func (s *Server) handleSharePreview(w http.ResponseWriter, r *http.Request) {
	link, ok := s.validateShareAccess(w, r, shareGuardOptions{requireSendMode: true, includeRequirePinHint: true})
	if !ok {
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
	rawSubPath := r.URL.Query().Get("path")
	targetRel := target.RelPath
	targetName := target.Name
	if rawSubPath != "" {
		validSub, errStatus, errMsg := validateShareSubPath(rawSubPath, false)
		if errStatus != 0 {
			statusName := "bad_request"
			if errStatus == http.StatusForbidden {
				statusName = "forbidden"
			}
			writeJSON(w, errStatus, map[string]string{"status": statusName, "error": errMsg})
			return
		}
		if !target.IsDirectory {
			writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Subpaths are only supported for shared folders"})
			return
		}
		targetRel = target.RelPath + "/" + validSub
		targetName = path.Base(validSub)
	} else if target.IsDirectory {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Folders cannot be previewed inline"})
		return
	}
	if s.isShareTargetedExcluded(targetRel) {
		writeJSON(w, http.StatusNotFound, map[string]string{"status": "not_found", "error": "The requested item was not found"})
		return
	}
	if strings.HasSuffix(strings.ToLower(strings.TrimSpace(targetName)), ".abenc") {
		writeJSON(w, http.StatusForbidden, map[string]string{"status": "preview_disabled", "error": "Encrypted files cannot be previewed inline"})
		return
	}

	store, release := s.acquireStore()
	defer release()
	f, info, baseName, err := store.OpenFile(targetRel)
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrIsDir):
			writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Folders cannot be previewed inline"})
		case errors.Is(err, vault.ErrForbidden):
			writeJSON(w, http.StatusForbidden, map[string]string{"status": "forbidden", "error": "Access denied"})
		default:
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		}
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
	link, ok := s.validateShareAccess(w, r, shareGuardOptions{requireSendMode: true, allowExhaustedWithLease: true})
	if !ok {
		return
	}

	items := link.Items()
	itemIdx, ok := parseRequestedItemIndex(r, len(items))
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Invalid item index"})
		return
	}
	rawSubPath := r.URL.Query().Get("path")
	var subPath string
	if rawSubPath != "" {
		if link.IsBundle && len(items) > 1 && itemIdx == nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Specify an item index to download a file inside a bundle folder"})
			return
		}
		validSub, errStatus, errMsg := validateShareSubPath(rawSubPath, false)
		if errStatus != 0 {
			statusName := "bad_request"
			if errStatus == http.StatusForbidden {
				statusName = "forbidden"
			}
			writeJSON(w, errStatus, map[string]string{"status": statusName, "error": errMsg})
			return
		}
		subPath = validSub
	}
	if !link.AutoAccept {
		approvalTok := extractShareApprovalToken(r)
		if !s.shares.VerifyApprovalTokenWithPath(approvalTok, link.ID, clientIP(r), "download", itemIdx, subPath) {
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
	if subPath == "" && itemIdx == nil && link.IsBundle && len(items) > 1 {
		rawPaths := make([]string, 0, len(items))
		for _, it := range items {
			rawPaths = append(rawPaths, it.RelPath)
		}
		plan, err := store.PlanBatchPathsFiltered(rawPaths, func(vaultRel string) bool {
			return !s.isShareTargetedExcluded(vaultRel)
		})
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
			return
		}
		if len(plan.Entries) == 0 {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "No files available in shared bundle"})
			return
		}
		s.serveSharePlannedZip(w, r, store, tok, plan, func(consumed share.Link) string {
			return "AirBridge_Share_" + consumed.ID
		})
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

	targetRel := target.RelPath
	if subPath != "" {
		if !target.IsDirectory {
			writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Subpaths are only supported for shared folders"})
			return
		}
		targetRel = target.RelPath + "/" + subPath
	} else if target.IsDirectory {
		plan, err := store.PlanFolderZipFiltered(target.RelPath, func(vaultRel string) bool {
			return !s.isShareTargetedExcluded(vaultRel)
		})
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
			return
		}
		if len(plan.Entries) == 0 {
			writeJSON(w, http.StatusNotFound, map[string]string{"status": "not_found", "error": "No files available in shared folder"})
			return
		}
		s.serveSharePlannedZip(w, r, store, tok, plan, func(share.Link) string {
			return target.Name
		})
		return
	}

	if s.isShareTargetedExcluded(targetRel) {
		writeJSON(w, http.StatusNotFound, map[string]string{"status": "not_found", "error": "The requested item was not found"})
		return
	}

	f, info, baseName, err := store.OpenFile(targetRel)
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrIsDir):
			writeJSON(w, http.StatusBadRequest, map[string]string{"status": "bad_request", "error": "Folders cannot be accessed as a single file"})
		case errors.Is(err, vault.ErrForbidden):
			writeJSON(w, http.StatusForbidden, map[string]string{"status": "forbidden", "error": "Access denied"})
		default:
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "The shared item is no longer available"})
		}
		return
	}
	defer f.Close()
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(baseName, `"`, "_")+`"`)
		http.ServeContent(w, r, baseName, info.ModTime(), f)
		return
	}
	fileSize := info.Size()
	parsedRange, rangeValid := parseShareByteRange(r.Header.Get("Range"), fileSize)
	if !rangeValid {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", fileSize))
		writeJSON(w, http.StatusRequestedRangeNotSatisfiable, map[string]string{"error": "Range Not Satisfiable"})
		return
	}
	_, handle, ok := s.consumeShareDownloadWithRange(w, tok, clientIP(r), parsedRange)
	if !ok {
		return
	}
	tw := &trackingResponseWriter{ResponseWriter: w, statusCode: http.StatusOK}
	tw.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(baseName, `"`, "_")+`"`)
	tw.Header().Set("Cache-Control", "no-store")
	http.ServeContent(tw, r, baseName, info.ModTime(), f)
	expectedBytes := fileSize
	if parsedRange != nil && tw.statusCode == http.StatusPartialContent {
		expectedBytes = parsedRange.End - parsedRange.Start + 1
	}
	completed := tw.writeErr == nil && r.Context().Err() == nil && tw.statusCode < 400 && tw.bytesWritten >= expectedBytes
	servedFullFile := tw.statusCode == http.StatusOK
	s.finishShareDownloadWithLease(handle, completed, servedFullFile)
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
	requireApproval := !link.AutoAccept || s.state.RoomSettings().RequireReceiveReview
	if requireApproval {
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
	var mtimesList []optionalMtime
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
			switch part.FormName() {
			case "paths":
				_ = json.Unmarshal(val, &pathsList)
			case "mtimes", "mtimeMs":
				mtimesList = parseMultipartMtimeField(part.FormName(), val, mtimesList)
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

		if claim != nil && claim.Manifest != nil && fileIdx >= claim.Manifest.FileCount {
			cleanupWritten()
			claim.Consume()
			writeJSON(w, http.StatusForbidden, map[string]string{"error": share.ErrManifestMismatch.Error()})
			return
		}

		relCandidate := fileName
		if fileIdx < len(pathsList) && strings.TrimSpace(pathsList[fileIdx]) != "" {
			relCandidate = pathsList[fileIdx]
		}
		fileIdx++

		if claim != nil {
			if mErr := claim.MatchFilePath(relCandidate); mErr != nil {
				cleanupWritten()
				claim.Consume()
				writeJSON(w, http.StatusForbidden, map[string]string{"error": mErr.Error()})
				return
			}
		}

		var partReader io.Reader = s.rateLimiter.WrapReader(r.Context(), part)
		if claim != nil && claim.Manifest != nil {
			remaining := claim.Manifest.TotalSize - totalBytes
			if remaining < 0 {
				cleanupWritten()
				claim.Consume()
				writeJSON(w, http.StatusForbidden, map[string]string{"error": share.ErrManifestMismatch.Error()})
				return
			}
			partReader = &manifestLimitReader{r: partReader, remaining: remaining}
		}

		savedRel, written, saveErr := store.SaveStreamInSubdir(link.DropFolder, relCandidate, partReader)
		if errors.Is(saveErr, errManifestSizeExceeded) {
			cleanupWritten()
			if claim != nil {
				claim.Consume()
			}
			writeJSON(w, http.StatusForbidden, map[string]string{"error": share.ErrManifestMismatch.Error()})
			return
		}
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

	if len(mtimesList) > 0 {
		for i, rel := range writtenRels {
			if i < len(mtimesList) && mtimesList[i].valid {
				_ = store.SetMtime(rel, mtimesList[i].t)
			}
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

var errManifestSizeExceeded = errors.New("upload exceeded approved manifest total size")

type manifestLimitReader struct {
	r         io.Reader
	remaining int64
}

func (m *manifestLimitReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if m.remaining <= 0 {
		var probe [1]byte
		n, err := m.r.Read(probe[:])
		if n > 0 {
			return 0, errManifestSizeExceeded
		}
		if err != nil {
			return 0, err
		}
		return 0, nil
	}
	readBuf := p
	if int64(len(readBuf)) > m.remaining {
		readBuf = p[:m.remaining]
	}
	n, err := m.r.Read(readBuf)
	m.remaining -= int64(n)
	return n, err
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

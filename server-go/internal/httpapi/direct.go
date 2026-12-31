package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/directpipe"
)

const (
	directPipeOfferRateLimit      = 30
	directPipeBatchOfferRateLimit = 300
)

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	if len(s) <= maxRunes {
		return s
	}
	count := 0
	for i := range s {
		if count == maxRunes {
			return s[:i]
		}
		count++
	}
	return s
}

func isEncodeURIUnescaped(c byte) bool {
	return (c >= 'a' && c <= 'z') ||
		(c >= 'A' && c <= 'Z') ||
		(c >= '0' && c <= '9') ||
		c == ';' || c == ',' || c == '/' || c == '?' ||
		c == ':' || c == '@' || c == '&' || c == '=' ||
		c == '+' || c == '$' || c == '-' || c == '_' ||
		c == '.' || c == '!' || c == '~' || c == '*' ||
		c == '\'' || c == '(' || c == ')' || c == '#'
}

func formatHeaderSafePath(value string) string {
	needsEncoding := false
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] > 0x7e {
			needsEncoding = true
			break
		}
	}
	if !needsEncoding {
		return value
	}
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(value) * 3)
	for i := 0; i < len(value); i++ {
		c := value[i]
		if isEncodeURIUnescaped(c) {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0x0f])
		}
	}
	return b.String()
}

func sanitizeDirectToken(raw string, maxLen int) string {
	s := strings.TrimSpace(raw)
	if s == "" || maxLen <= 0 {
		return ""
	}
	s = truncateRunes(s, maxLen)
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func sanitizeRelativeDisplayPath(raw string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if normalized == "" {
		return ""
	}
	if len(normalized) >= 2 &&
		((normalized[0] >= 'a' && normalized[0] <= 'z') || (normalized[0] >= 'A' && normalized[0] <= 'Z')) &&
		normalized[1] == ':' {
		normalized = normalized[2:]
	}
	parts := strings.Split(normalized, "/")
	clean := make([]string, 0, len(parts))
	for _, seg := range parts {
		seg = sanitizeDirectToken(seg, 128)
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		clean = append(clean, seg)
	}
	joined := strings.Join(clean, "/")
	return truncateRunes(joined, 512)
}

func (s *Server) registerDirectRoutes() {
	s.mux.HandleFunc("POST /api/direct-pipe/offer", s.handleDirectPipeOffer)
	s.mux.HandleFunc("POST /api/direct-pipe/{pipeId}/upload", s.handleDirectPipeUpload)
	s.mux.HandleFunc("GET /api/direct-pipe/{pipeId}/download", s.handleDirectPipeDownload)
	s.mux.HandleFunc("POST /api/direct-pipe/{pipeId}/decline", s.handleDirectPipeDecline)
}

func (s *Server) handleDirectPipeOffer(w http.ResponseWriter, r *http.Request) {
	if s.direct == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Direct pipe not configured"})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		TargetID     string `json:"targetId"`
		Filename     string `json:"filename"`
		RelativePath string `json:"relativePath"`
		Size         int64  `json:"size"`
		StartOffset  int64  `json:"startOffset"`
		ContentType  string `json:"contentType"`
		SenderName   string `json:"senderName"`
		BatchID      string `json:"batchId"`
		FileID       string `json:"fileId"`
		BatchIndex   int    `json:"batchIndex"`
		BatchTotal   int    `json:"batchTotal"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
		if !isLoopbackRequest(r) && !s.sec.AllowRate("direct_pipe_offer", clientIP(r), directPipeOfferRateLimit, time.Minute) {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many direct transfer offers. Try again shortly."})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	bid := sanitizeDirectToken(body.BatchID, 80)
	isBatchOffer := bid != "" && body.BatchTotal > 1
	if !isLoopbackRequest(r) {
		rateBucket := "direct_pipe_offer"
		rateLimit := directPipeOfferRateLimit
		if isBatchOffer {
			rateBucket = "direct_pipe_batch_offer"
			rateLimit = directPipeBatchOfferRateLimit
		}
		if !s.sec.AllowRate(rateBucket, clientIP(r), rateLimit, time.Minute) {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many direct transfer offers. Try again shortly."})
			return
		}
	}
	targetID := strings.TrimSpace(body.TargetID)
	if targetID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "targetId is required"})
		return
	}
	if !s.hub.HasActiveID(targetID) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "Target device is offline"})
		return
	}
	senderID := s.resolveClientDeviceID(r)
	if senderID == "" {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Verified device identity required"})
		return
	}
	senderName := strings.TrimSpace(body.SenderName)
	if senderName == "" {
		senderName = "LAN Device"
	}
	filename := path.Base(strings.ReplaceAll(strings.TrimSpace(body.Filename), "\\", "/"))
	if filename == "" || filename == "." || filename == ".." {
		filename = "transfer.bin"
	}
	relPath := sanitizeRelativeDisplayPath(body.RelativePath)
	fileID := sanitizeDirectToken(body.FileID, 80)
	var batch []directpipe.BatchMeta
	if isBatchOffer || fileID != "" || relPath != "" || body.StartOffset != 0 {
		meta := directpipe.BatchMeta{
			FileID:       fileID,
			RelativePath: relPath,
			StartOffset:  body.StartOffset,
		}
		if isBatchOffer {
			meta.ID = bid
			meta.Index = body.BatchIndex
			meta.Total = body.BatchTotal
		}
		batch = []directpipe.BatchMeta{meta}
	}
	offer, err := s.direct.Create(senderID, senderName, targetID, filename, strings.TrimSpace(body.ContentType), body.Size, batch...)
	if err != nil {
		writeDirectPipeErr(w, err)
		return
	}
	dlTok := s.sec.SignToken("dpipe:"+offer.PipeID, targetID, 1)
	s.hub.SendToDevice(targetID, map[string]any{
		"type":          "direct_pipe_offer",
		"offer":         offer,
		"downloadToken": dlTok,
	})
	writeJSON(w, http.StatusCreated, map[string]any{
		"success":       true,
		"offer":         offer,
		"downloadToken": dlTok,
	})
}

func (s *Server) notifyDirectPipeParticipants(offer directpipe.Offer, msg map[string]any) {
	if offer.BatchID != "" {
		msg["batchId"] = offer.BatchID
	}
	if offer.FileID != "" {
		msg["fileId"] = offer.FileID
	}
	if offer.SenderID != "" {
		s.hub.SendToDevice(offer.SenderID, msg)
	}
	if offer.TargetID != "" && offer.TargetID != offer.SenderID {
		s.hub.SendToDevice(offer.TargetID, msg)
	}
}

func (s *Server) handleDirectPipeUpload(w http.ResponseWriter, r *http.Request) {
	if s.direct == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Direct pipe not configured"})
		return
	}
	pipeID := strings.TrimSpace(r.PathValue("pipeId"))
	callerID := s.resolveClientDeviceID(r)
	var offer directpipe.Offer
	var pipe *directpipe.Pipe
	if p, ok := s.direct.Get(pipeID); ok {
		pipe = p
		offer = p.Offer
	}
	n, err := s.direct.StreamUpload(r.Context(), pipeID, callerID, r.Body)
	if err != nil {
		if pipe != nil && !pipe.DownloadStarted() && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, directpipe.ErrCanceled) || errors.Is(err, directpipe.ErrTimeout)) {
			reason := "canceled"
			if errors.Is(err, directpipe.ErrTimeout) {
				reason = "timeout"
			}
			s.notifyDirectPipeParticipants(offer, map[string]any{
				"type":       "direct_pipe_declined",
				"pipeId":     offer.PipeID,
				"reason":     reason,
				"canceledBy": callerID,
			})
		}
		writeDirectPipeErr(w, err)
		return
	}
	dlRes, waitErr := pipe.WaitDownload(r.Context(), directpipe.DownloadFinishWait)
	if waitErr != nil {
		writeDirectPipeErr(w, waitErr)
		return
	}
	if dlRes.Err != nil {
		writeDirectPipeErr(w, dlRes.Err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"bytes":       n,
		"transferred": dlRes.Transferred,
		"total":       dlRes.Total,
		"speedBps":    dlRes.SpeedBps,
	})
}

func (s *Server) handleDirectPipeDownload(w http.ResponseWriter, r *http.Request) {
	if s.direct == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Direct pipe not configured"})
		return
	}
	pipeID := strings.TrimSpace(r.PathValue("pipeId"))
	callerID := s.resolveClientDeviceID(r)
	if tok := strings.TrimSpace(r.URL.Query().Get("tok")); tok != "" {
		if subj, _, ok := s.sec.VerifyToken(tok, "dpipe:"+pipeID); ok && subj != "" {
			callerID = subj
		}
	}
	pipe, _ := s.direct.Get(pipeID)
	offer, rc, err := s.direct.BeginDownload(pipeID, callerID)
	if err != nil {
		writeDirectPipeErr(w, err)
		return
	}
	defer rc.Close()
	stopDownload := context.AfterFunc(r.Context(), func() {
		_ = rc.Close()
	})
	defer stopDownload()

	startOffset := offer.StartOffset
	if startOffset < 0 {
		startOffset = 0
	}
	var remainingBytes int64
	if offer.Size > 0 {
		remainingBytes = offer.Size - startOffset
		if remainingBytes < 0 {
			remainingBytes = 0
		}
	}

	w.Header().Set("Content-Type", offer.ContentType)
	w.Header().Set("Content-Disposition", formatContentDisposition("attachment", offer.Filename))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("X-AirBridge-Start-Offset", strconv.FormatInt(startOffset, 10))
	if offer.RelativePath != "" {
		w.Header().Set("X-AirBridge-Relative-Path", formatHeaderSafePath(offer.RelativePath))
	}
	if offer.BatchID != "" {
		w.Header().Set("X-AirBridge-Batch-Id", offer.BatchID)
	}
	if offer.FileID != "" {
		w.Header().Set("X-AirBridge-File-Id", offer.FileID)
	}
	if startOffset > 0 && offer.Size > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(remainingBytes, 10))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", startOffset, offer.Size-1, offer.Size))
		w.WriteHeader(http.StatusPartialContent)
	} else {
		if offer.Size > 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(offer.Size, 10))
		}
		w.WriteHeader(http.StatusOK)
	}
	startedAt := time.Now()
	lastEmit := startedAt
	var streamTransferred int64
	emitParticipants := func(msg map[string]any) {
		if offer.BatchID != "" {
			msg["batchId"] = offer.BatchID
		}
		if offer.FileID != "" {
			msg["fileId"] = offer.FileID
		}
		if offer.SenderID != "" {
			s.hub.SendToDevice(offer.SenderID, msg)
		}
		if offer.TargetID != "" && offer.TargetID != offer.SenderID {
			s.hub.SendToDevice(offer.TargetID, msg)
		}
	}
	pw := &pipeProgressWriter{
		w: w,
		onWrite: func(n int) {
			streamTransferred += int64(n)
			totalTransferred := startOffset + streamTransferred
			now := time.Now()
			if now.Sub(lastEmit) < 200*time.Millisecond {
				return
			}
			lastEmit = now
			elapsed := now.Sub(startedAt).Seconds()
			if elapsed <= 0.001 {
				elapsed = 0.001
			}
			speedBps := float64(streamTransferred) / elapsed
			etaSecs := 0.0
			if speedBps > 0 && offer.Size > totalTransferred {
				etaSecs = float64(offer.Size-totalTransferred) / speedBps
			}
			emitParticipants(map[string]any{
				"type":        "direct_pipe_progress",
				"pipeId":      offer.PipeID,
				"transferred": totalTransferred,
				"total":       offer.Size,
				"speedBps":    speedBps,
				"etaSecs":     etaSecs,
			})
		},
	}
	bufPtr := directpipe.GetStreamBuf()
	_, copyErr := io.CopyBuffer(pw, rc, *bufPtr)
	directpipe.PutStreamBuf(bufPtr)

	var flushErr error
	if copyErr == nil {
		if err := http.NewResponseController(w).Flush(); err != nil && !errors.Is(err, http.ErrNotSupported) {
			flushErr = err
		}
	}

	elapsed := time.Since(startedAt).Seconds()
	if elapsed <= 0.001 {
		elapsed = 0.001
	}
	totalTransferred := startOffset + streamTransferred
	if copyErr != nil || flushErr != nil || (remainingBytes > 0 && streamTransferred < remainingBytes) {
		errMsg := "Transfer interrupted"
		if copyErr != nil || flushErr != nil {
			errMsg = "Connection closed during transfer"
		}
		if pipe != nil {
			pipe.FinishDownload(directpipe.DownloadResult{
				Transferred: totalTransferred,
				Total:       offer.Size,
				Err:         fmt.Errorf("%w: %s", directpipe.ErrAborted, errMsg),
			})
		}
		emitParticipants(map[string]any{
			"type":        "direct_pipe_error",
			"pipeId":      offer.PipeID,
			"transferred": totalTransferred,
			"total":       offer.Size,
			"error":       errMsg,
		})
		return
	}
	speedBps := float64(streamTransferred) / elapsed
	if pipe != nil {
		pipe.FinishDownload(directpipe.DownloadResult{
			Transferred: totalTransferred,
			Total:       offer.Size,
			SpeedBps:    speedBps,
		})
	}
	if offer.TargetID != "" {
		doneMsg := map[string]any{
			"type":        "direct_pipe_done",
			"pipeId":      offer.PipeID,
			"transferred": totalTransferred,
			"total":       offer.Size,
			"speedBps":    speedBps,
		}
		if offer.BatchID != "" {
			doneMsg["batchId"] = offer.BatchID
		}
		if offer.FileID != "" {
			doneMsg["fileId"] = offer.FileID
		}
		s.hub.SendToDevice(offer.TargetID, doneMsg)
	}
}

type pipeProgressWriter struct {
	w       io.Writer
	onWrite func(int)
}

func (p *pipeProgressWriter) Write(b []byte) (int, error) {
	n, err := p.w.Write(b)
	if n > 0 && p.onWrite != nil {
		p.onWrite(n)
	}
	return n, err
}

func (s *Server) handleDirectPipeDecline(w http.ResponseWriter, r *http.Request) {
	if s.direct == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "Direct pipe not configured"})
		return
	}
	pipeID := strings.TrimSpace(r.PathValue("pipeId"))
	callerID := s.resolveClientDeviceID(r)
	reason := strings.TrimSpace(r.URL.Query().Get("reason"))
	if reason == "" {
		reason = "declined"
	}
	offer, err := s.direct.Cancel(pipeID, callerID, reason)
	if err != nil {
		writeDirectPipeErr(w, err)
		return
	}
	s.notifyDirectPipeParticipants(offer, map[string]any{
		"type":       "direct_pipe_declined",
		"pipeId":     offer.PipeID,
		"reason":     reason,
		"canceledBy": callerID,
	})
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "pipeId": offer.PipeID})
}

func writeDirectPipeErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, directpipe.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, directpipe.ErrForbidden):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
	case errors.Is(err, directpipe.ErrDeclined), errors.Is(err, directpipe.ErrCanceled), errors.Is(err, directpipe.ErrTimeout), errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		writeJSON(w, http.StatusGone, map[string]string{"error": err.Error()})
	case errors.Is(err, directpipe.ErrBusy):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.Is(err, directpipe.ErrTooManyPipes):
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": err.Error()})
	case errors.Is(err, directpipe.ErrAborted):
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
	case errors.Is(err, directpipe.ErrInvalidOffset):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Direct pipe error"})
	}
}

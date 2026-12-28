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

const directPipeOfferRateLimit = 30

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
	if !isLoopbackRequest(r) && !s.sec.AllowRate("direct_pipe_offer", clientIP(r), directPipeOfferRateLimit, time.Minute) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "Too many direct transfer offers. Try again shortly."})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		TargetID    string `json:"targetId"`
		Filename    string `json:"filename"`
		Size        int64  `json:"size"`
		ContentType string `json:"contentType"`
		SenderName  string `json:"senderName"`
		BatchID     string `json:"batchId"`
		BatchIndex  int    `json:"batchIndex"`
		BatchTotal  int    `json:"batchTotal"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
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
	var batch []directpipe.BatchMeta
	if bid := strings.TrimSpace(body.BatchID); bid != "" && len(bid) <= 80 && body.BatchTotal > 1 {
		batch = []directpipe.BatchMeta{{
			ID:    bid,
			Index: body.BatchIndex,
			Total: body.BatchTotal,
		}}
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

	safeName := strings.ReplaceAll(offer.Filename, `"`, "_")
	w.Header().Set("Content-Type", offer.ContentType)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, safeName))
	w.Header().Set("Cache-Control", "no-store")
	if offer.Size > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(offer.Size, 10))
	}
	w.WriteHeader(http.StatusOK)
	startedAt := time.Now()
	lastEmit := startedAt
	var transferred int64
	emitParticipants := func(msg map[string]any) {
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
			transferred += int64(n)
			now := time.Now()
			if now.Sub(lastEmit) < 200*time.Millisecond {
				return
			}
			lastEmit = now
			elapsed := now.Sub(startedAt).Seconds()
			if elapsed <= 0.001 {
				elapsed = 0.001
			}
			speedBps := float64(transferred) / elapsed
			etaSecs := 0.0
			if speedBps > 0 && offer.Size > transferred {
				etaSecs = float64(offer.Size-transferred) / speedBps
			}
			emitParticipants(map[string]any{
				"type":        "direct_pipe_progress",
				"pipeId":      offer.PipeID,
				"transferred": transferred,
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
	if copyErr != nil || flushErr != nil || (offer.Size > 0 && transferred < offer.Size) {
		errMsg := "Transfer interrupted"
		if copyErr != nil || flushErr != nil {
			errMsg = "Connection closed during transfer"
		}
		if pipe != nil {
			pipe.FinishDownload(directpipe.DownloadResult{
				Transferred: transferred,
				Total:       offer.Size,
				Err:         fmt.Errorf("%w: %s", directpipe.ErrAborted, errMsg),
			})
		}
		emitParticipants(map[string]any{
			"type":        "direct_pipe_error",
			"pipeId":      offer.PipeID,
			"transferred": transferred,
			"total":       offer.Size,
			"error":       errMsg,
		})
		return
	}
	speedBps := float64(transferred) / elapsed
	if pipe != nil {
		pipe.FinishDownload(directpipe.DownloadResult{
			Transferred: transferred,
			Total:       offer.Size,
			SpeedBps:    speedBps,
		})
	}
	if offer.TargetID != "" {
		s.hub.SendToDevice(offer.TargetID, map[string]any{
			"type":        "direct_pipe_done",
			"pipeId":      offer.PipeID,
			"transferred": transferred,
			"total":       offer.Size,
			"speedBps":    speedBps,
		})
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
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Direct pipe error"})
	}
}

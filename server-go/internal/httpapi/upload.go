package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/preflight"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

const (
	errOverwriteTargetedForbidden = "Forbidden: cannot overwrite another recipient's targeted file"
	maxValidMtimeMs               = 8.64e15
)

type optionalMtime struct {
	t     time.Time
	valid bool
}

func parseValidMtimeFloat(ms float64) (time.Time, bool) {
	if math.IsNaN(ms) || math.IsInf(ms, 0) || ms < 0 || ms > maxValidMtimeMs {
		return time.Time{}, false
	}
	return time.UnixMilli(int64(ms)).UTC(), true
}

func parseValidMtimeMs(raw string) (time.Time, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, false
	}
	ms, err := strconv.ParseFloat(trimmed, 64)
	if err != nil {
		return time.Time{}, false
	}
	return parseValidMtimeFloat(ms)
}

func parseMtimesJSON(raw []byte) ([]optionalMtime, bool) {
	var entries []json.RawMessage
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, false
	}
	out := make([]optionalMtime, len(entries))
	for i, item := range entries {
		trimmed := strings.TrimSpace(string(item))
		if trimmed == "" || trimmed == "null" || trimmed == "true" || trimmed == "false" {
			continue
		}
		var asNum float64
		if err := json.Unmarshal(item, &asNum); err == nil {
			if t, ok := parseValidMtimeFloat(asNum); ok {
				out[i] = optionalMtime{t: t, valid: true}
			}
			continue
		}
		var asStr string
		if err := json.Unmarshal(item, &asStr); err == nil {
			if t, ok := parseValidMtimeMs(asStr); ok {
				out[i] = optionalMtime{t: t, valid: true}
			}
		}
	}
	return out, true
}

type multipartUploadConfig struct {
	singleFile        bool
	parseFormFields   bool
	saveErrorMessage  string
	emptyErrorMessage string
}

// resolveUploadCollisionPolicy returns the effective collision policy for an upload.
// Non-host peers cannot escalate to "overwrite" when the room policy does not allow it.
func (s *Server) resolveUploadCollisionPolicy(r *http.Request, requested string) string {
	roomPolicy := state.NormalizeCollisionPolicy(s.state.RoomSettings().CollisionPolicy)
	trimmed := strings.TrimSpace(requested)
	if trimmed == "" {
		return roomPolicy
	}
	reqPolicy := state.NormalizeCollisionPolicy(trimmed)
	if !isLoopbackRequest(r) && reqPolicy == "overwrite" {
		return roomPolicy
	}
	return reqPolicy
}

func (s *Server) checkUploadOverwriteAllowed(r *http.Request, store *vault.Store, rawRel string) (int, string) {
	normRel, err := vault.SanitizeUploadRelPath(rawRel)
	if err != nil {
		return http.StatusForbidden, "Forbidden"
	}
	if store.Exists(normRel) && !s.isFilePermitted(r, normRel) {
		return http.StatusForbidden, errOverwriteTargetedForbidden
	}
	return 0, ""
}

func (s *Server) requireUploadsAllowed(w http.ResponseWriter, r *http.Request) bool {
	if !isLoopbackRequest(r) && !s.state.RoomSettings().AllowUploads {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "Uploads are disabled by the room host"})
		return false
	}
	return true
}

func (s *Server) preflightRequester(r *http.Request) preflight.Requester {
	return preflight.Requester{
		DeviceID: s.resolveClientDeviceID(r),
		ClientIP: clientIP(r),
		IsHost:   isLoopbackRequest(r),
	}
}

func (s *Server) verifyUploadPreflight(w http.ResponseWriter, r *http.Request) (*preflight.ApprovedSession, bool) {
	req := s.preflightRequester(r)
	token := strings.TrimSpace(r.Header.Get("X-Airbridge-Preflight-Token"))
	required := !req.IsHost && s.state.RoomSettings().RequireReceiveReview
	if req.IsHost && token == "" {
		return nil, true
	}
	approved, err := s.preflight.VerifyTransferToken(token, req, required)
	if err != nil {
		payload := map[string]any{"error": err.Message}
		if err.Code != "" {
			payload["errorCode"] = err.Code
		}
		writeJSON(w, err.Status, payload)
		return nil, false
	}
	return approved, true
}

func (s *Server) acquireUploadStore(approved *preflight.ApprovedSession) (*vault.Store, func(), error) {
	store, release := s.acquireStore()
	if approved != nil && approved.DestinationDir != "" && approved.DestinationDir != store.Dir() {
		release()
		overrideStore, err := vault.Open(approved.DestinationDir)
		if err != nil {
			return nil, func() {}, err
		}
		return overrideStore, func() { _ = overrideStore.Close() }, nil
	}
	return store, release, nil
}

func parsePartContentLength(part *multipart.Part) int64 {
	if part == nil {
		return -1
	}
	raw := strings.TrimSpace(part.Header.Get("Content-Length"))
	if raw == "" {
		return -1
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return -1
	}
	return n
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	s.executeMultipartUpload(w, r, multipartUploadConfig{
		singleFile:        false,
		parseFormFields:   true,
		saveErrorMessage:  "Failed to save uploaded file",
		emptyErrorMessage: "No files provided",
	})
}

func (s *Server) handleUploadSnap(w http.ResponseWriter, r *http.Request) {
	s.executeMultipartUpload(w, r, multipartUploadConfig{
		singleFile:        true,
		parseFormFields:   false,
		saveErrorMessage:  "Failed to save snap",
		emptyErrorMessage: "No file provided",
	})
}

func (s *Server) executeMultipartUpload(w http.ResponseWriter, r *http.Request, cfg multipartUploadConfig) {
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

	type uploadedItem struct {
		Name         string `json:"name"`
		RelativePath string `json:"relativePath"`
		Size         int64  `json:"size"`
	}
	type skippedItem struct {
		Name         string `json:"name"`
		RelativePath string `json:"relativePath"`
	}
	type pendingMtimeTarget struct {
		relPath string
		fileIdx int
	}

	store, release, storeErr := s.acquireUploadStore(approved)
	if storeErr != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Approved save folder is unavailable"})
		return
	}
	defer release()

	saved := make([]uploadedItem, 0)
	skipped := make([]skippedItem, 0)
	pendingMtimes := make([]pendingMtimeTarget, 0)
	var pathsList []string
	var mtimesList []optionalMtime
	var requestedPolicy string
	if cfg.parseFormFields {
		requestedPolicy = strings.TrimSpace(r.URL.Query().Get("collisionPolicy"))
	}
	fileIdx := 0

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
			if cfg.parseFormFields {
				val, _ := io.ReadAll(io.LimitReader(part, 256*1024))
				_ = part.Close()
				switch part.FormName() {
				case "paths":
					_ = json.Unmarshal(val, &pathsList)
				case "mtimes":
					if parsed, ok := parseMtimesJSON(val); ok {
						mtimesList = parsed
					}
				case "mtimeMs":
					trimmed := strings.TrimSpace(string(val))
					if strings.HasPrefix(trimmed, "[") {
						if parsed, ok := parseMtimesJSON(val); ok {
							mtimesList = parsed
						}
					} else {
						t, ok := parseValidMtimeMs(trimmed)
						mtimesList = append(mtimesList, optionalMtime{t: t, valid: ok})
					}
				case "collisionPolicy":
					if p := strings.TrimSpace(string(val)); p != "" {
						requestedPolicy = p
					}
				}
			} else {
				_ = part.Close()
			}
			continue
		}
		currentFileIdx := fileIdx
		relCandidate := name
		if cfg.parseFormFields && currentFileIdx < len(pathsList) && strings.TrimSpace(pathsList[currentFileIdx]) != "" {
			relCandidate = pathsList[currentFileIdx]
		}
		var fileMtime optionalMtime
		if cfg.parseFormFields && currentFileIdx < len(mtimesList) {
			fileMtime = mtimesList[currentFileIdx]
		}
		fileIdx++
		effectivePolicy := s.resolveUploadCollisionPolicy(r, requestedPolicy)
		requestedOverwrite := strings.EqualFold(strings.TrimSpace(requestedPolicy), "overwrite")
		var reservation *preflight.UploadReservation
		if approved != nil {
			var pfErr *preflight.Error
			reservation, pfErr = s.preflight.ReserveUploadSlot(approved.SessionID, relCandidate, effectivePolicy, parsePartContentLength(part))
			if pfErr != nil {
				_ = part.Close()
				writePreflightErr(w, pfErr)
				return
			}
			relCandidate = reservation.Target.RelativePath
			effectivePolicy = reservation.Target.Policy
		}
		if effectivePolicy == "overwrite" || requestedOverwrite {
			if status, msg := s.checkUploadOverwriteAllowed(r, store, relCandidate); status != 0 {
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
		savedRel, written, wasSkipped, saveErr := store.SaveStreamRel(relCandidate, effectivePolicy, reader)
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
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": cfg.saveErrorMessage})
			return
		}
		if reservation != nil {
			if pfErr := s.preflight.CompleteUploadSlot(reservation, written); pfErr != nil {
				if !wasSkipped {
					_ = store.Delete(savedRel)
				}
				s.preflight.ReleaseUploadSlot(reservation)
				writePreflightErr(w, pfErr)
				return
			}
		}
		if !wasSkipped {
			if fileMtime.valid {
				_ = store.SetMtime(savedRel, fileMtime.t)
			} else if cfg.parseFormFields {
				pendingMtimes = append(pendingMtimes, pendingMtimeTarget{
					relPath: savedRel,
					fileIdx: currentFileIdx,
				})
			}
		}
		if cfg.singleFile {
			item := uploadedItem{Name: path.Base(savedRel), RelativePath: savedRel, Size: written}
			s.hub.Broadcast(map[string]any{"type": "files_uploaded", "files": []uploadedItem{item}})
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "success": true, "file": item, "files": []uploadedItem{item}})
			return
		}
		if wasSkipped {
			skipped = append(skipped, skippedItem{Name: path.Base(savedRel), RelativePath: savedRel})
			continue
		}
		saved = append(saved, uploadedItem{Name: path.Base(savedRel), RelativePath: savedRel, Size: written})
	}

	if cfg.parseFormFields && len(mtimesList) > 0 {
		for _, target := range pendingMtimes {
			if target.fileIdx < len(mtimesList) && mtimesList[target.fileIdx].valid {
				_ = store.SetMtime(target.relPath, mtimesList[target.fileIdx].t)
			}
		}
	}

	if len(saved) == 0 && len(skipped) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": cfg.emptyErrorMessage})
		return
	}
	if len(saved) > 0 {
		s.hub.Broadcast(map[string]any{
			"type":  "files_uploaded",
			"files": saved,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"success":      true,
		"files":        saved,
		"skippedFiles": skipped,
		"count":        len(saved),
	})
}

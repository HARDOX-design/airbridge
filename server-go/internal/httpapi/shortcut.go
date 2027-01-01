package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/diskinfo"
	"github.com/ursishant/airbridge/server-go/internal/security"
)

const (
	maxShortcutShareFiles    = 50
	maxShortcutTextBodyBytes = 256 * 1024
)

func (s *Server) handleShortcutToken(w http.ResponseWriter, r *http.Request) {
	isHost := isLoopbackRequest(r)
	ip := clientIP(r)
	devID := s.resolveClientDeviceID(r)
	off := s.sec.OfficeStatus()
	approved := !off.RequireApproval || isHost || (devID != "" && s.sec.IsApprovedDevice(devID))

	token := s.sec.IssueShortcutToken(ip, devID, approved, security.ShortcutTokenTTL)
	if token == "" {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to mint shortcut token"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":     true,
		"token":       token,
		"expiresInMs": security.ShortcutTokenTTL.Milliseconds(),
	})
}

type shortcutUploadedFile struct {
	Name            string  `json:"name"`
	OriginalName    string  `json:"originalName"`
	RelativePath    string  `json:"relativePath"`
	Folder          *string `json:"folder"`
	Size            int64   `json:"size"`
	MimeType        string  `json:"mimetype,omitempty"`
	Path            string  `json:"path"`
	UploadedAt      int64   `json:"uploadedAt"`
	Targeted        bool    `json:"targeted"`
	CollisionAction string  `json:"collisionAction"`
}

type shortcutSkippedFile struct {
	Name            string `json:"name"`
	OriginalName    string `json:"originalName"`
	RelativePath    string `json:"relativePath"`
	Skipped         bool   `json:"skipped"`
	CollisionAction string `json:"collisionAction"`
}

func encodeVaultAPIPath(rel string) string {
	parts := strings.Split(rel, "/")
	for i, p := range parts {
		parts[i] = url.PathEscape(p)
	}
	return "/api/files/" + strings.Join(parts, "/")
}

func buildShortcutDeepLink(kind string, uploadedCount int, title, text, shareURL string) string {
	params := url.Values{}
	params.Set("share_target", kind)
	if kind == "files" {
		params.Set("shortcut_uploaded", strconv.Itoa(uploadedCount))
	}
	if title != "" {
		params.Set("share_title", truncateRunes(title, 500))
	}
	if text != "" {
		params.Set("share_text", truncateRunes(text, 4000))
	}
	if shareURL != "" {
		params.Set("share_url", truncateRunes(shareURL, 2000))
	}
	return "/?" + params.Encode()
}

func (s *Server) handleShortcutShare(w http.ResponseWriter, r *http.Request) {
	if !s.requireUploadsAllowed(w, r) {
		return
	}

	rawCT := strings.TrimSpace(r.Header.Get("Content-Type"))
	mediaType := ""
	if rawCT != "" {
		if mt, _, err := mime.ParseMediaType(rawCT); err == nil {
			mediaType = strings.ToLower(mt)
		}
	}

	var (
		rawTitle        string
		rawText         string
		rawURL          string
		rawSender       string
		requestedPolicy string
		uploadedFiles   []shortcutUploadedFile
		skippedFiles    []shortcutSkippedFile
	)

	if mediaType == "multipart/form-data" {
		store, release := s.acquireStore()
		defer release()

		if sp, hasDisk := diskinfo.Stat(store.Dir()); hasDisk {
			if sp.AvailableBytes == 0 || (r.ContentLength > 0 && uint64(r.ContentLength) > sp.AvailableBytes) {
				writeJSON(w, http.StatusInsufficientStorage, map[string]string{
					"error": "Insufficient disk space on host storage",
				})
				return
			}
		}

		mr, err := r.MultipartReader()
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid multipart upload stream"})
			return
		}

		requestedPolicy = strings.TrimSpace(r.URL.Query().Get("collisionPolicy"))
		fileCount := 0

		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid multipart upload stream"})
				return
			}

			formName := part.FormName()
			fileName := part.FileName()

			if fileName == "" {
				val, _ := io.ReadAll(io.LimitReader(part, maxShortcutTextBodyBytes))
				_ = part.Close()
				trimmed := strings.TrimSpace(string(val))
				switch formName {
				case "title":
					rawTitle = trimmed
				case "text":
					rawText = trimmed
				case "url":
					rawURL = trimmed
				case "sender":
					rawSender = trimmed
				case "collisionPolicy":
					if trimmed != "" {
						requestedPolicy = trimmed
					}
				}
				continue
			}

			if formName != "files" && formName != "file" {
				_, _ = io.Copy(io.Discard, part)
				_ = part.Close()
				continue
			}

			if fileCount >= maxShortcutShareFiles {
				_ = part.Close()
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Too many files in shortcut upload"})
				return
			}
			fileCount++

			if sp, hasDisk := diskinfo.Stat(store.Dir()); hasDisk && sp.AvailableBytes == 0 {
				_ = part.Close()
				writeJSON(w, http.StatusInsufficientStorage, map[string]string{
					"error": "Insufficient disk space on host storage",
				})
				return
			}

			effectivePolicy := s.resolveUploadCollisionPolicy(r, requestedPolicy)
			requestedOverwrite := strings.EqualFold(strings.TrimSpace(requestedPolicy), "overwrite")
			if effectivePolicy == "overwrite" || requestedOverwrite {
				if status, msg := s.checkUploadOverwriteAllowed(r, store, fileName); status != 0 {
					_ = part.Close()
					writeJSON(w, status, map[string]string{"error": msg})
					return
				}
			}

			partMime := strings.TrimSpace(part.Header.Get("Content-Type"))
			reader := s.rateLimiter.WrapReader(r.Context(), part)
			savedRel, written, wasSkipped, saveErr := store.SaveStreamRel(fileName, effectivePolicy, reader)
			_ = part.Close()
			if saveErr != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to save uploaded file"})
				return
			}

			if wasSkipped {
				skippedFiles = append(skippedFiles, shortcutSkippedFile{
					Name:            path.Base(savedRel),
					OriginalName:    fileName,
					RelativePath:    savedRel,
					Skipped:         true,
					CollisionAction: "skip",
				})
				continue
			}

			var topFolder *string
			if idx := strings.IndexByte(savedRel, '/'); idx > 0 {
				f := savedRel[:idx]
				topFolder = &f
			}
			collisionAction := effectivePolicy
			if collisionAction == "" {
				collisionAction = "none"
			}
			uploadedFiles = append(uploadedFiles, shortcutUploadedFile{
				Name:            path.Base(savedRel),
				OriginalName:    fileName,
				RelativePath:    savedRel,
				Folder:          topFolder,
				Size:            written,
				MimeType:        partMime,
				Path:            encodeVaultAPIPath(savedRel),
				UploadedAt:      time.Now().UnixMilli(),
				Targeted:        false,
				CollisionAction: collisionAction,
			})
		}
	} else if mediaType == "application/x-www-form-urlencoded" {
		bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, maxShortcutTextBodyBytes))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid form body"})
			return
		}
		vals, err := url.ParseQuery(string(bodyBytes))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid form body"})
			return
		}
		rawTitle = strings.TrimSpace(vals.Get("title"))
		rawText = strings.TrimSpace(vals.Get("text"))
		rawURL = strings.TrimSpace(vals.Get("url"))
		rawSender = strings.TrimSpace(vals.Get("sender"))
	} else if r.Body != nil {
		bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, maxShortcutTextBodyBytes))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid request body"})
			return
		}
		if len(strings.TrimSpace(string(bodyBytes))) > 0 {
			var payload struct {
				Title  string `json:"title"`
				Text   string `json:"text"`
				URL    string `json:"url"`
				Sender string `json:"sender"`
			}
			if err := json.Unmarshal(bodyBytes, &payload); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
				return
			}
			rawTitle = strings.TrimSpace(payload.Title)
			rawText = strings.TrimSpace(payload.Text)
			rawURL = strings.TrimSpace(payload.URL)
			rawSender = strings.TrimSpace(payload.Sender)
		}
	}

	hasTextPayload := rawTitle != "" || rawText != "" || rawURL != ""
	if len(uploadedFiles) == 0 && len(skippedFiles) == 0 && !hasTextPayload {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No files, text, or URL provided"})
		return
	}

	if len(uploadedFiles) == 0 && len(skippedFiles) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{
			"success":  true,
			"kind":     "text",
			"title":    rawTitle,
			"text":     rawText,
			"url":      rawURL,
			"deepLink": buildShortcutDeepLink("text", 0, rawTitle, rawText, rawURL),
		})
		return
	}

	if len(uploadedFiles) > 0 {
		senderName := rawSender
		if senderName == "" {
			senderName = "iOS Shortcut"
		}
		s.hub.Broadcast(map[string]any{
			"type":   "files_uploaded",
			"files":  uploadedFiles,
			"sender": senderName,
		})
	}

	resp := map[string]any{
		"success":       true,
		"kind":          "files",
		"files":         uploadedFiles,
		"uploadedCount": len(uploadedFiles),
		"deepLink":      buildShortcutDeepLink("files", len(uploadedFiles), rawTitle, rawText, rawURL),
	}
	if len(skippedFiles) > 0 {
		resp["skippedFiles"] = skippedFiles
	}
	if hasTextPayload {
		resp["title"] = rawTitle
		resp["text"] = rawText
		resp["url"] = rawURL
	}
	writeJSON(w, http.StatusOK, resp)
}

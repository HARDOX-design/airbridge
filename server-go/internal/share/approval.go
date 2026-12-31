package share

import (
	"cmp"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

type UploadManifest struct {
	Files     []string `json:"files"`
	FileCount int      `json:"fileCount"`
	TotalSize int64    `json:"totalSize"`
	Digest    string   `json:"digest"`
}

type OwnerAccessRequest struct {
	ID          string `json:"id"`
	DeviceLabel string `json:"deviceLabel"`
	Action      string `json:"action"`
	ItemIndex   *int   `json:"itemIndex"`
	SubPath     string `json:"subPath,omitempty"`
	Summary     string `json:"summary"`
	Status      string `json:"status"`
	CreatedAt   int64  `json:"createdAt"`
	ExpiresAt   int64  `json:"expiresAt"`
}

type GuestAccessRequest struct {
	RequestID     string `json:"requestId"`
	Status        string `json:"status"`
	ApprovalToken string `json:"approvalToken,omitempty"`
	ExpiresAt     int64  `json:"expiresAt"`
}

type accessRequest struct {
	id             string
	linkID         string
	clientIP       string
	deviceLabel    string
	action         string
	itemIndex      *int
	subPath        string
	summary        string
	uploadManifest *UploadManifest
	status         string
	createdAt      int64
	expiresAt      int64
	decidedAt      int64
	grantExpiresAt int64
	consumedAt     int64
	inUse          bool
	approvalToken  string
}

type approvalTokenPayload struct {
	Sub            string `json:"sub"`
	LinkID         string `json:"linkId"`
	RequestID      string `json:"requestId"`
	IP             string `json:"ip,omitempty"`
	Action         string `json:"action"`
	ItemIndex      *int   `json:"itemIndex"`
	SubPath        string `json:"subPath,omitempty"`
	ManifestDigest string `json:"manifestDigest,omitempty"`
	IAT            int64  `json:"iat"`
	Exp            int64  `json:"exp"`
}

// UploadApprovalClaim tracks an in-flight upload authorized by an approval token.
type UploadApprovalClaim struct {
	store     *Store
	linkID    string
	requestID string
	Manifest  *UploadManifest
	remaining map[string]int
	matched   int
}

func normalizeIPForGrant(ip string) string {
	s := strings.ToLower(strings.TrimSpace(ip))
	return strings.TrimPrefix(s, "::ffff:")
}

func NormalizeUploadManifest(fileNames []string, fileCount *int, totalSize int64) (*UploadManifest, error) {
	if len(fileNames) == 0 {
		return nil, ErrManifestInvalid
	}
	if len(fileNames) > MaxShareUploadFiles {
		return nil, ErrManifestInvalid
	}
	if totalSize < 0 {
		return nil, ErrManifestInvalid
	}
	normalized := make([]string, 0, len(fileNames))
	for _, raw := range fileNames {
		clean, ok := normalizeManifestRelPath(raw)
		if !ok {
			return nil, ErrManifestInvalid
		}
		normalized = append(normalized, clean)
	}
	if fileCount != nil && *fileCount != len(normalized) {
		return nil, ErrManifestInvalid
	}
	sorted := slices.Clone(normalized)
	slices.Sort(sorted)
	rawCanon, _ := json.Marshal(struct {
		Files     []string `json:"files"`
		FileCount int      `json:"fileCount"`
		TotalSize int64    `json:"totalSize"`
	}{
		Files:     sorted,
		FileCount: len(normalized),
		TotalSize: totalSize,
	})
	sum := sha256.Sum256(rawCanon)
	return &UploadManifest{
		Files:     normalized,
		FileCount: len(normalized),
		TotalSize: totalSize,
		Digest:    base64.RawURLEncoding.EncodeToString(sum[:]),
	}, nil
}

func normalizeManifestRelPath(raw string) (string, bool) {
	if strings.ContainsRune(raw, '\x00') {
		return "", false
	}
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if s == "" || strings.HasPrefix(s, "/") {
		return "", false
	}
	if len(s) >= 2 && s[1] == ':' && ((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= 'A' && s[0] <= 'Z')) {
		return "", false
	}
	parts := strings.Split(s, "/")
	clean := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" || p == "." {
			continue
		}
		if p == ".." || strings.HasPrefix(p, ".") {
			return "", false
		}
		clean = append(clean, p)
	}
	if len(clean) == 0 {
		return "", false
	}
	return strings.Join(clean, "/"), true
}

func (s *Store) signApprovalToken(l *Link, req *accessRequest) string {
	now := time.Now().UnixMilli()
	exp := req.grantExpiresAt
	if exp <= 0 {
		exp = now + ApprovalGrantTTL.Milliseconds()
		if l.ExpiresAt > 0 && l.ExpiresAt < exp {
			exp = l.ExpiresAt
		}
	}
	digest := ""
	if req.uploadManifest != nil {
		digest = req.uploadManifest.Digest
	}
	payload := approvalTokenPayload{
		Sub:            "share_approval_grant",
		LinkID:         l.ID,
		RequestID:      req.id,
		IP:             req.clientIP,
		Action:         req.action,
		ItemIndex:      copyIntPtr(req.itemIndex),
		SubPath:        strings.TrimSpace(req.subPath),
		ManifestDigest: digest,
		IAT:            now,
		Exp:            exp,
	}
	rawJSON, _ := json.Marshal(payload)
	enc := base64.RawURLEncoding.EncodeToString(rawJSON)
	mac := hmac.New(sha256.New, s.approvalSecret)
	_, _ = mac.Write([]byte("share_approval_grant:" + enc))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return enc + "." + sig
}

func (s *Store) parseApprovalToken(rawTok, expectedLinkID, clientIP, expectedAction string, expectedItemIndex *int, expectedSubPath string) (*approvalTokenPayload, bool) {
	if rawTok == "" || expectedLinkID == "" {
		return nil, false
	}
	parts := strings.SplitN(rawTok, ".", 2)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return nil, false
	}
	mac := hmac.New(sha256.New, s.approvalSecret)
	_, _ = mac.Write([]byte("share_approval_grant:" + parts[0]))
	wantSig := mac.Sum(nil)
	gotSig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || !hmac.Equal(gotSig, wantSig) {
		return nil, false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, false
	}
	var payload approvalTokenPayload
	if err := json.Unmarshal(decoded, &payload); err != nil {
		return nil, false
	}
	if payload.Sub != "share_approval_grant" || payload.LinkID != expectedLinkID {
		return nil, false
	}
	if time.Now().UnixMilli() > payload.Exp {
		return nil, false
	}
	normIP := normalizeIPForGrant(clientIP)
	if payload.IP != "" && normIP != "" && payload.IP != normIP {
		return nil, false
	}
	if expectedAction != "" && payload.Action != expectedAction {
		return nil, false
	}
	if !intPtrEqual(payload.ItemIndex, expectedItemIndex) {
		return nil, false
	}
	if strings.TrimSpace(payload.SubPath) != strings.TrimSpace(expectedSubPath) {
		return nil, false
	}
	return &payload, true
}

func intPtrEqual(a, b *int) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func isApprovedGrantStillActive(req *accessRequest, now int64) bool {
	if req == nil || req.status != "approved" || req.consumedAt > 0 {
		return false
	}
	if req.inUse {
		return true
	}
	exp := req.grantExpiresAt
	if exp <= 0 {
		base := req.decidedAt
		if base <= 0 {
			base = req.createdAt
		}
		exp = base + ApprovalGrantTTL.Milliseconds()
	}
	return exp > now
}

func (s *Store) pruneRequestsLocked(linkID string, now int64) {
	reqs := s.requestsByLink[linkID]
	if len(reqs) == 0 {
		return
	}
	for id, r := range reqs {
		if r.status == "pending" && r.expiresAt <= now {
			r.status = "expired"
			r.decidedAt = now
		}
		if isApprovedGrantStillActive(r, now) {
			continue
		}
		base := r.consumedAt
		if base <= 0 {
			base = r.decidedAt
		}
		if base <= 0 {
			base = r.expiresAt
		}
		if r.status != "pending" && base+PendingRequestTTL.Milliseconds() <= now {
			delete(reqs, id)
		}
	}
}

func (s *Store) approveRequestLocked(l *Link, req *accessRequest, now int64) {
	req.status = "approved"
	req.decidedAt = now
	exp := now + ApprovalGrantTTL.Milliseconds()
	if l.ExpiresAt > 0 && l.ExpiresAt < exp {
		exp = l.ExpiresAt
	}
	req.grantExpiresAt = exp
	req.approvalToken = s.signApprovalToken(l, req)
}

func (s *Store) approveAllPendingLocked(l *Link, now int64) {
	s.pruneRequestsLocked(l.ID, now)
	for _, r := range s.requestsByLink[l.ID] {
		if r.status == "pending" && r.expiresAt > now {
			s.approveRequestLocked(l, r, now)
		}
	}
}

func (s *Store) CreateAccessRequestWithPolicy(token, clientIP, deviceLabel, action string, itemIndex *int, summary string, manifest *UploadManifest, forceApproval bool) (GuestAccessRequest, Link, error) {
	return s.CreateAccessRequestWithPolicyAndPath(token, clientIP, deviceLabel, action, itemIndex, "", summary, manifest, forceApproval)
}

func (s *Store) CreateAccessRequestWithPolicyAndPath(token, clientIP, deviceLabel, action string, itemIndex *int, subPath string, summary string, manifest *UploadManifest, forceApproval bool) (GuestAccessRequest, Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveLocked(token)
	if err != nil {
		return GuestAccessRequest{}, Link{}, err
	}
	now := time.Now().UnixMilli()
	s.pruneRequestsLocked(l.ID, now)

	normAction := "download"
	if action == "upload" || l.Mode == "receive" {
		normAction = "upload"
	}
	label := strings.TrimSpace(deviceLabel)
	if label == "" {
		label = "Guest Device"
	}
	if len(label) > 80 {
		label = label[:80]
	}
	sum := strings.TrimSpace(summary)
	if len(sum) > 140 {
		sum = sum[:140]
	}

	reqID := randomHex("req_", 8)
	rec := &accessRequest{
		id:             reqID,
		linkID:         l.ID,
		clientIP:       normalizeIPForGrant(clientIP),
		deviceLabel:    label,
		action:         normAction,
		itemIndex:      copyIntPtr(itemIndex),
		subPath:        strings.TrimSpace(subPath),
		summary:        sum,
		uploadManifest: manifest,
		status:         "pending",
		createdAt:      now,
		expiresAt:      now + PendingRequestTTL.Milliseconds(),
	}

	reqs := s.requestsByLink[l.ID]
	if reqs == nil {
		reqs = make(map[string]*accessRequest)
		s.requestsByLink[l.ID] = reqs
	}

	if l.AutoAccept && !forceApproval {
		s.approveRequestLocked(l, rec, now)
		if normAction == "upload" {
			reqs[reqID] = rec
		}
		return GuestAccessRequest{
			RequestID:     rec.id,
			Status:        rec.status,
			ApprovalToken: rec.approvalToken,
			ExpiresAt:     rec.expiresAt,
		}, l.clone(), nil
	}

	activePending := 0
	for _, existing := range reqs {
		if existing.status == "pending" && existing.expiresAt > now {
			activePending++
		}
	}
	if activePending >= MaxPendingPerLink {
		return GuestAccessRequest{}, Link{}, ErrTooManyRequests
	}

	reqs[reqID] = rec
	return GuestAccessRequest{
		RequestID: rec.id,
		Status:    rec.status,
		ExpiresAt: rec.expiresAt,
	}, l.clone(), nil
}

func (s *Store) GetAccessRequestStatus(token, requestID, clientIP string) (GuestAccessRequest, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, err := s.validateActiveLocked(token)
	if err != nil {
		return GuestAccessRequest{}, err
	}
	now := time.Now().UnixMilli()
	s.pruneRequestsLocked(l.ID, now)

	rec := s.requestsByLink[l.ID][requestID]
	if rec == nil {
		return GuestAccessRequest{}, ErrRequestNotFound
	}
	normIP := normalizeIPForGrant(clientIP)
	if rec.clientIP != "" && normIP != "" && rec.clientIP != normIP {
		return GuestAccessRequest{}, ErrRequestNotFound
	}
	if rec.status == "pending" && rec.expiresAt <= now {
		rec.status = "expired"
		rec.decidedAt = now
	}
	out := GuestAccessRequest{
		RequestID: rec.id,
		Status:    rec.status,
		ExpiresAt: rec.expiresAt,
	}
	if rec.status == "approved" && rec.approvalToken != "" {
		out.ApprovalToken = rec.approvalToken
	}
	return out, nil
}

func (s *Store) DecideAccessRequest(linkID, requestID, decision string) (OwnerAccessRequest, Link, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.byID[linkID]
	if !ok {
		return OwnerAccessRequest{}, Link{}, ErrNotFound
	}
	now := time.Now().UnixMilli()
	if l.Revoked {
		return OwnerAccessRequest{}, Link{}, ErrRevoked
	}
	if l.ExpiresAt > 0 && now > l.ExpiresAt {
		return OwnerAccessRequest{}, Link{}, ErrExpired
	}
	s.pruneRequestsLocked(linkID, now)

	rec := s.requestsByLink[linkID][requestID]
	if rec == nil {
		return OwnerAccessRequest{}, Link{}, ErrRequestNotFound
	}
	if rec.status == "expired" || (rec.status == "pending" && rec.expiresAt <= now) {
		rec.status = "expired"
		rec.decidedAt = now
		return OwnerAccessRequest{}, Link{}, ErrRequestExpired
	}

	switch strings.ToLower(strings.TrimSpace(decision)) {
	case "accept", "approve":
		s.approveRequestLocked(l, rec, now)
	case "decline", "reject", "deny":
		rec.status = "declined"
		rec.decidedAt = now
		rec.grantExpiresAt = 0
		rec.approvalToken = ""
	default:
		return OwnerAccessRequest{}, Link{}, ErrInvalidDecision
	}

	return OwnerAccessRequest{
		ID:          rec.id,
		DeviceLabel: rec.deviceLabel,
		Action:      rec.action,
		ItemIndex:   copyIntPtr(rec.itemIndex),
		SubPath:     rec.subPath,
		Summary:     rec.summary,
		Status:      rec.status,
		CreatedAt:   rec.createdAt,
		ExpiresAt:   rec.expiresAt,
	}, l.clone(), nil
}

func (s *Store) PendingRequestsForOwner(linkID string) []OwnerAccessRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UnixMilli()
	s.pruneRequestsLocked(linkID, now)

	out := make([]OwnerAccessRequest, 0)
	for _, rec := range s.requestsByLink[linkID] {
		if rec.status == "pending" && rec.expiresAt > now {
			out = append(out, OwnerAccessRequest{
				ID:          rec.id,
				DeviceLabel: rec.deviceLabel,
				Action:      rec.action,
				ItemIndex:   copyIntPtr(rec.itemIndex),
				SubPath:     rec.subPath,
				Summary:     rec.summary,
				Status:      rec.status,
				CreatedAt:   rec.createdAt,
				ExpiresAt:   rec.expiresAt,
			})
		}
	}
	slices.SortFunc(out, func(a, b OwnerAccessRequest) int {
		return cmp.Compare(a.CreatedAt, b.CreatedAt)
	})
	return out
}

func (s *Store) VerifyApprovalToken(approvalToken, linkID, clientIP, action string, itemIndex *int) bool {
	return s.VerifyApprovalTokenWithPath(approvalToken, linkID, clientIP, action, itemIndex, "")
}

func (s *Store) VerifyApprovalTokenWithPath(approvalToken, linkID, clientIP, action string, itemIndex *int, subPath string) bool {
	payload, ok := s.parseApprovalToken(approvalToken, linkID, clientIP, action, itemIndex, subPath)
	if !ok {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if reqs := s.requestsByLink[linkID]; reqs != nil {
		if rec, exists := reqs[payload.RequestID]; exists {
			if rec.status != "approved" {
				return false
			}
		}
	}
	return true
}

func (s *Store) ClaimUploadApproval(linkID, approvalToken, clientIP string) (*UploadApprovalClaim, error) {
	payload, ok := s.parseApprovalToken(approvalToken, linkID, clientIP, "upload", nil, "")
	if !ok || payload.RequestID == "" {
		return nil, ErrApprovalRequired
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UnixMilli()
	s.pruneRequestsLocked(linkID, now)

	rec := s.requestsByLink[linkID][payload.RequestID]
	if rec == nil || rec.status != "approved" || rec.action != "upload" {
		return nil, ErrApprovalRequired
	}
	if rec.grantExpiresAt > 0 && now > rec.grantExpiresAt {
		return nil, ErrApprovalRequired
	}
	if rec.consumedAt > 0 || rec.inUse {
		return nil, ErrApprovalUsed
	}
	if rec.uploadManifest != nil && rec.uploadManifest.Digest != payload.ManifestDigest {
		return nil, ErrApprovalRequired
	}

	rec.inUse = true
	remaining := make(map[string]int)
	if rec.uploadManifest != nil {
		for _, f := range rec.uploadManifest.Files {
			remaining[f]++
		}
	}
	return &UploadApprovalClaim{
		store:     s,
		linkID:    linkID,
		requestID: rec.id,
		Manifest:  rec.uploadManifest,
		remaining: remaining,
	}, nil
}

func (c *UploadApprovalClaim) MatchFilePath(rawRel string) error {
	if c == nil || c.Manifest == nil {
		return nil
	}
	norm, ok := normalizeManifestRelPath(rawRel)
	if !ok {
		return ErrManifestMismatch
	}
	if c.remaining[norm] <= 0 {
		return ErrManifestMismatch
	}
	c.remaining[norm]--
	c.matched++
	return nil
}

func (c *UploadApprovalClaim) VerifyBatch(fileCount int, totalSize int64) error {
	if c == nil || c.Manifest == nil {
		return nil
	}
	if fileCount != c.Manifest.FileCount || c.matched != c.Manifest.FileCount {
		return ErrManifestMismatch
	}
	for _, rem := range c.remaining {
		if rem != 0 {
			return ErrManifestMismatch
		}
	}
	if totalSize != c.Manifest.TotalSize {
		return ErrManifestMismatch
	}
	return nil
}

func (c *UploadApprovalClaim) Consume() {
	if c == nil {
		return
	}
	c.store.mu.Lock()
	defer c.store.mu.Unlock()
	if rec := c.store.requestsByLink[c.linkID][c.requestID]; rec != nil {
		if rec.consumedAt == 0 {
			rec.consumedAt = time.Now().UnixMilli()
		}
		rec.inUse = false
	}
}

func (c *UploadApprovalClaim) Release() {
	if c == nil {
		return
	}
	c.store.mu.Lock()
	defer c.store.mu.Unlock()
	if rec := c.store.requestsByLink[c.linkID][c.requestID]; rec != nil {
		if rec.consumedAt == 0 {
			rec.inUse = false
		}
	}
}

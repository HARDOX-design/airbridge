package preflight

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/vault"
)

const (
	DefaultPendingTimeout = 60 * time.Second
	DefaultApprovedTTL    = 15 * time.Minute
	DefaultMaxSessions    = 100
	MaxManifestFiles      = 5000
	retentionGrace        = 5 * time.Minute
)

// Error codes matching Node's PREFLIGHT_ERROR_CODES in server/lib/uploadPreflight.js.
const (
	ErrCodeRenameNotString          = "PREFLIGHT_RENAME_NOT_STRING"
	ErrCodeRenameEmpty              = "PREFLIGHT_RENAME_EMPTY"
	ErrCodeRenameInvalid            = "PREFLIGHT_RENAME_INVALID"
	ErrCodeRenameControlChars       = "PREFLIGHT_RENAME_CONTROL_CHARS"
	ErrCodeRenameBackslash          = "PREFLIGHT_RENAME_BACKSLASH"
	ErrCodeRenameInvalidPath        = "PREFLIGHT_RENAME_INVALID_PATH"
	ErrCodeRenameHiddenName         = "PREFLIGHT_RENAME_HIDDEN_NAME"
	ErrCodeRenameTrailingDotOrSpace = "PREFLIGHT_RENAME_TRAILING_DOT_OR_SPACE"
	ErrCodeRenameHiddenSegment      = "PREFLIGHT_RENAME_HIDDEN_SEGMENT"
	ErrCodeRenameInvalidSegment     = "PREFLIGHT_RENAME_INVALID_SEGMENT"
	ErrCodeRenameReservedName       = "PREFLIGHT_RENAME_RESERVED_NAME"
	ErrCodeDestinationRequired      = "PREFLIGHT_DESTINATION_REQUIRED"
	ErrCodeDestinationInvalid       = "PREFLIGHT_DESTINATION_INVALID"
	ErrCodeDestinationHidden        = "PREFLIGHT_DESTINATION_HIDDEN"
	ErrCodeDestinationUnwritable    = "PREFLIGHT_DESTINATION_UNWRITABLE"
	ErrCodeManifestEmpty            = "PREFLIGHT_MANIFEST_EMPTY"
	ErrCodeManifestTooManyFiles     = "PREFLIGHT_MANIFEST_TOO_MANY_FILES"
	ErrCodeSaveDirUnavailable       = "PREFLIGHT_SAVE_DIR_UNAVAILABLE"
	ErrCodeInvalidManifestEntry     = "PREFLIGHT_INVALID_MANIFEST_ENTRY"
	ErrCodeInvalidOrHiddenPath      = "PREFLIGHT_INVALID_OR_HIDDEN_PATH"
	ErrCodePathTraversal            = "PREFLIGHT_PATH_TRAVERSAL"
	ErrCodeSymlinkNotAllowed        = "PREFLIGHT_SYMLINK_NOT_ALLOWED"
	ErrCodeDestinationInspectFailed = "PREFLIGHT_DESTINATION_INSPECT_FAILED"
	ErrCodeSessionNotFound          = "PREFLIGHT_SESSION_NOT_FOUND"
	ErrCodeSessionExpired           = "PREFLIGHT_SESSION_EXPIRED"
	ErrCodeSessionAlreadyResolved   = "PREFLIGHT_SESSION_ALREADY_RESOLVED"
	ErrCodeInvalidConflictAction    = "PREFLIGHT_INVALID_CONFLICT_ACTION"
	ErrCodeSessionForbidden         = "PREFLIGHT_SESSION_FORBIDDEN"
	ErrCodeTransferDeclined         = "PREFLIGHT_TRANSFER_DECLINED"
	ErrCodeTransferTimedOut         = "PREFLIGHT_TRANSFER_TIMED_OUT"
	ErrCodeTokenInvalidOrExpired    = "PREFLIGHT_TOKEN_INVALID_OR_EXPIRED"
	ErrCodeApprovalRequired         = "PREFLIGHT_APPROVAL_REQUIRED"
	ErrCodeTokenExpired             = "PREFLIGHT_TOKEN_EXPIRED"
	ErrCodeTokenForbidden           = "PREFLIGHT_TOKEN_FORBIDDEN"
	ErrCodeHostOnlyDecision         = "PREFLIGHT_HOST_ONLY_DECISION"
	ErrCodeFileNotApproved          = "PREFLIGHT_FILE_NOT_APPROVED"
	ErrCodeSizeExceeded             = "PREFLIGHT_SIZE_EXCEEDED"
	ErrCodeTokenExhausted           = "PREFLIGHT_TOKEN_EXHAUSTED"
)

// Error represents a structured preflight API error with HTTP status and code.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string {
	return e.Message
}

// Options configures a preflight Manager.
type Options struct {
	PendingTimeout time.Duration
	ApprovedTTL    time.Duration
	MaxSessions    int
	Now            func() time.Time
}

// Requester identifies the client submitting or polling a preflight session.
type Requester struct {
	DeviceID string
	ClientIP string
	IsHost   bool
}

// ManifestFile is an incoming file entry in POST /api/upload-preflight.
type ManifestFile struct {
	RelativePath string `json:"relativePath"`
	Name         string `json:"name"`
	Size         int64  `json:"size"`
}

// EvaluatedFile matches frontend IncomingTransferReviewFile.
type EvaluatedFile struct {
	RelativePath string `json:"relativePath"`
	Name         string `json:"name"`
	Size         int64  `json:"size"`
	HasCollision bool   `json:"hasCollision"`
}

// ReviewPayload matches frontend IncomingTransferReview (sent over WebSocket).
type ReviewPayload struct {
	SessionID                 string          `json:"sessionId"`
	Sender                    string          `json:"sender"`
	SenderDeviceID            *string         `json:"senderDeviceId"`
	CreatedAt                 int64           `json:"createdAt"`
	ExpiresAt                 int64           `json:"expiresAt"`
	DefaultDestinationDisplay string          `json:"defaultDestinationDisplay"`
	TotalBytes                int64           `json:"totalBytes"`
	CollisionCount            int             `json:"collisionCount"`
	RequireReceiveReview      bool            `json:"requireReceiveReview"`
	Files                     []EvaluatedFile `json:"files"`
}

// CreateParams holds inputs for CreateSession.
type CreateParams struct {
	Files                []ManifestFile
	Sender               string
	Requester            Requester
	DestinationDir       string
	RequireReceiveReview bool
}

// CreateResult is returned by CreateSession.
type CreateResult struct {
	Status             string
	SessionID          string
	TransferToken      string
	DestinationDisplay string
	ExpiresAt          int64
	TimeoutMs          int64
	CollisionCount     int
	Files              []EvaluatedFile
	ReviewPayload      *ReviewPayload
}

// StatusResult is returned by GetSessionStatus.
type StatusResult struct {
	Status             string            `json:"status"`
	SessionID          string            `json:"sessionId"`
	TransferToken      string            `json:"transferToken,omitempty"`
	DestinationDisplay string            `json:"destinationDisplay,omitempty"`
	Renames            map[string]string `json:"renames,omitempty"`
	ConflictActions    map[string]string `json:"conflictActions,omitempty"`
	ExpiresAt          int64             `json:"expiresAt,omitempty"`
	ErrorCode          string            `json:"errorCode,omitempty"`
	Error              string            `json:"error,omitempty"`
}

// PreviewResult is returned by PreviewSession.
type PreviewResult struct {
	SessionID          string            `json:"sessionId"`
	DestinationDisplay string            `json:"destinationDisplay"`
	CollisionCount     int               `json:"collisionCount"`
	Files              []EvaluatedFile   `json:"files"`
	Renames            map[string]string `json:"renames"`
}

// ResolveResult is returned by ResolveSession.
type ResolveResult struct {
	Status             string            `json:"status"`
	SessionID          string            `json:"sessionId"`
	TransferToken      string            `json:"transferToken,omitempty"`
	DestinationDisplay string            `json:"destinationDisplay,omitempty"`
	Renames            map[string]string `json:"renames,omitempty"`
	ConflictActions    map[string]string `json:"conflictActions,omitempty"`
	ExpiresAt          int64             `json:"expiresAt,omitempty"`
}

// ApprovedSession is a read-only snapshot of an approved preflight session.
type ApprovedSession struct {
	SessionID          string
	DestinationDir     string
	DestinationDisplay string
	Renames            map[string]string
	ConflictActions    map[string]string
	Files              []EvaluatedFile
	TotalBytes         int64
	FileCount          int
}

// ApprovedFileTarget holds resolved upload routing for a single file under an approved session.
type ApprovedFileTarget struct {
	DestinationDir  string
	OriginalRelPath string
	RelativePath    string
	ConflictAction  string
	Policy          string
}

type slotStatus int

const (
	slotAvailable slotStatus = iota
	slotReserved
	slotCompleted
)

type manifestSlot struct {
	id           int
	origRelPath  string
	declaredSize int64
	status       slotStatus
	boundFileID  string
	writtenBytes int64
	chunkBytes   map[int]int64
}

// UploadReservation represents an atomically reserved manifest slot for an in-flight upload.
type UploadReservation struct {
	mgr          *Manager
	SessionID    string
	SlotID       int
	Target       ApprovedFileTarget
	MaxFileBytes int64
	BoundFileID  string
}

type sessionRecord struct {
	sessionID                 string
	status                    string // "pending", "approved", "declined", "expired"
	transferToken             string
	sender                    string
	deviceID                  string
	clientIP                  string
	isHost                    bool
	defaultDestinationDir     string
	defaultDestinationDisplay string
	destinationDir            string
	destinationDisplay        string
	requireReceiveReview      bool
	files                     []EvaluatedFile
	totalBytes                int64
	collisionCount            int
	renames                   map[string]string
	conflictActions           map[string]string
	slots                     []*manifestSlot
	completedSlots            int
	exhausted                 bool
	parallelSlots             map[string]*manifestSlot
	createdAt                 int64
	resolvedAt                int64
	expiresAt                 int64
	notifyCh                  chan struct{}
}

// Manager tracks in-memory upload preflight review sessions.
type Manager struct {
	mu             sync.Mutex
	pendingTimeout time.Duration
	approvedTTL    time.Duration
	maxSessions    int
	nowFn          func() time.Time

	sessionsByID            map[string]*sessionRecord
	sessionOrder            []string
	sessionsByToken         map[string]*sessionRecord
	parallelSessionByFileID map[string]string
}

// New constructs a new in-memory preflight Manager.
func New(opts Options) *Manager {
	pendingTimeout := resolveDuration(opts.PendingTimeout, "AIRBRIDGE_PREFLIGHT_TIMEOUT_MS", DefaultPendingTimeout)
	approvedTTL := resolveDuration(opts.ApprovedTTL, "AIRBRIDGE_PREFLIGHT_TOKEN_TTL_MS", DefaultApprovedTTL)
	maxSessions := opts.MaxSessions
	if maxSessions <= 0 {
		maxSessions = DefaultMaxSessions
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Manager{
		pendingTimeout:          pendingTimeout,
		approvedTTL:             approvedTTL,
		maxSessions:             maxSessions,
		nowFn:                   nowFn,
		sessionsByID:            make(map[string]*sessionRecord),
		sessionsByToken:         make(map[string]*sessionRecord),
		parallelSessionByFileID: make(map[string]string),
	}
}

func resolveDuration(opt time.Duration, envName string, fallback time.Duration) time.Duration {
	if opt > 0 {
		return opt
	}
	if raw := strings.TrimSpace(os.Getenv(envName)); raw != "" {
		if ms, err := strconv.ParseInt(raw, 10, 64); err == nil && ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return fallback
}

// BoundedPollDelayMs clamps a client's waitMs parameter identically to Node.
func BoundedPollDelayMs(waitMs int64) int64 {
	if waitMs <= 0 {
		return 0
	}
	if waitMs <= 250 {
		return 250
	}
	if waitMs <= 1000 {
		return 1000
	}
	if waitMs <= 5000 {
		return 5000
	}
	return 15000
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func generateSessionID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func (m *Manager) nowMs() int64 {
	return m.nowFn().UnixMilli()
}

func closeNotifyLocked(s *sessionRecord) {
	if s.notifyCh != nil {
		select {
		case <-s.notifyCh:
		default:
			close(s.notifyCh)
		}
	}
}

func (m *Manager) cleanupParallelBindingsLocked(s *sessionRecord) {
	if s == nil || len(s.parallelSlots) == 0 {
		return
	}
	for fileID := range s.parallelSlots {
		if m.parallelSessionByFileID[fileID] == s.sessionID {
			delete(m.parallelSessionByFileID, fileID)
		}
	}
	s.parallelSlots = nil
}

func (m *Manager) refreshExpiryLocked(s *sessionRecord, nowMs int64) {
	if s == nil {
		return
	}
	if s.status == "pending" && nowMs >= s.expiresAt {
		s.status = "expired"
		s.resolvedAt = nowMs
		closeNotifyLocked(s)
	} else if s.status == "approved" && !s.exhausted && nowMs >= s.expiresAt {
		s.status = "expired"
		if s.transferToken != "" {
			delete(m.sessionsByToken, s.transferToken)
		}
		m.cleanupParallelBindingsLocked(s)
	}
}

func (m *Manager) pruneLocked(nowMs int64) {
	graceMs := retentionGrace.Milliseconds()
	keptOrder := m.sessionOrder[:0]
	for _, id := range m.sessionOrder {
		s, ok := m.sessionsByID[id]
		if !ok {
			continue
		}
		m.refreshExpiryLocked(s, nowMs)
		finishedAt := s.resolvedAt
		if finishedAt == 0 {
			finishedAt = s.expiresAt
		}
		isFinished := (s.status != "pending" && s.status != "approved") || s.exhausted
		if isFinished && nowMs-finishedAt > graceMs {
			if s.transferToken != "" {
				delete(m.sessionsByToken, s.transferToken)
			}
			m.cleanupParallelBindingsLocked(s)
			delete(m.sessionsByID, id)
			closeNotifyLocked(s)
			continue
		}
		keptOrder = append(keptOrder, id)
	}
	m.sessionOrder = keptOrder

	for len(m.sessionsByID) > m.maxSessions && len(m.sessionOrder) > 0 {
		oldestID := m.sessionOrder[0]
		m.sessionOrder = m.sessionOrder[1:]
		if oldest, ok := m.sessionsByID[oldestID]; ok {
			if oldest.transferToken != "" {
				delete(m.sessionsByToken, oldest.transferToken)
			}
			m.cleanupParallelBindingsLocked(oldest)
			delete(m.sessionsByID, oldestID)
			closeNotifyLocked(oldest)
		}
	}
}

func isSessionRequester(s *sessionRecord, req Requester) bool {
	if s == nil {
		return false
	}
	if req.IsHost {
		return true
	}
	if s.deviceID != "" {
		return req.DeviceID != "" && s.deviceID == req.DeviceID
	}
	if s.clientIP != "" && req.ClientIP != "" {
		return normalizeIP(s.clientIP) == normalizeIP(req.ClientIP)
	}
	return false
}

func normalizeIP(ip string) string {
	s := strings.ToLower(strings.TrimSpace(ip))
	return strings.TrimPrefix(s, "::ffff:")
}

func sanitizeSender(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "Unknown Device"
	}
	r := []rune(s)
	if len(r) > 64 {
		return string(r[:64])
	}
	return s
}

var windowsReservedNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {}, "COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {}, "LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

func validateFilenameSegment(seg string) (string, string) {
	if seg == "" || seg == "." || seg == ".." {
		return ErrCodeRenameInvalidSegment, "Invalid filename segment"
	}
	for _, r := range seg {
		if r < 0x20 || r == 0x7f {
			return ErrCodeRenameControlChars, "Filename cannot contain control characters"
		}
	}
	if strings.HasPrefix(seg, ".") {
		return ErrCodeRenameHiddenSegment, "Hidden dot-prefixed filenames are not allowed"
	}
	if strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") {
		return ErrCodeRenameTrailingDotOrSpace, "Filename cannot end with a dot or space"
	}
	base := seg
	if idx := strings.IndexByte(seg, '.'); idx >= 0 {
		base = seg[:idx]
	}
	if _, reserved := windowsReservedNames[strings.ToUpper(base)]; reserved {
		return ErrCodeRenameReservedName, "Filename is reserved by the operating system"
	}
	return "", ""
}

// NormalizeManifestRelativePath validates and normalizes a client-supplied relative path.
func NormalizeManifestRelativePath(raw string) (string, bool) {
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
		if p == "" || p == "." {
			continue
		}
		if p == ".." || strings.HasPrefix(p, ".") {
			return "", false
		}
		if code, _ := validateFilenameSegment(p); code != "" {
			return "", false
		}
		clean = append(clean, p)
	}
	if len(clean) == 0 {
		return "", false
	}
	return strings.Join(clean, "/"), true
}

func validatePreflightRename(originalRelPath, rawNewName string) (string, *Error) {
	trimmed := strings.TrimSpace(rawNewName)
	if trimmed == "" {
		return "", &Error{Status: http.StatusBadRequest, Code: ErrCodeRenameEmpty, Message: "Filename cannot be empty"}
	}
	if len(trimmed) > 512 || strings.ContainsRune(trimmed, '\x00') {
		return "", &Error{Status: http.StatusBadRequest, Code: ErrCodeRenameInvalid, Message: "Invalid filename"}
	}
	if strings.ContainsRune(trimmed, '\\') {
		return "", &Error{Status: http.StatusBadRequest, Code: ErrCodeRenameBackslash, Message: "Filename cannot contain backslashes"}
	}

	var candidateRel string
	if strings.ContainsRune(trimmed, '/') {
		norm, ok := NormalizeManifestRelativePath(trimmed)
		if !ok {
			return "", &Error{Status: http.StatusBadRequest, Code: ErrCodeRenameInvalidPath, Message: "Invalid relative path in rename"}
		}
		candidateRel = norm
	} else {
		parentDir := path.Dir(originalRelPath)
		if parentDir != "" && parentDir != "." {
			candidateRel = parentDir + "/" + trimmed
		} else {
			candidateRel = trimmed
		}
	}

	for _, seg := range strings.Split(candidateRel, "/") {
		if code, msg := validateFilenameSegment(seg); code != "" {
			return "", &Error{Status: http.StatusBadRequest, Code: code, Message: msg}
		}
	}
	return candidateRel, nil
}

func validateDestinationOverride(rawPath string, extraRoots ...string) (string, *Error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", &Error{Status: http.StatusBadRequest, Code: ErrCodeDestinationRequired, Message: "Destination folder path is required"}
	}
	expanded := vault.ExpandHomeDir(trimmed)
	if expanded == "" || strings.ContainsRune(expanded, '\x00') {
		return "", &Error{Status: http.StatusBadRequest, Code: ErrCodeDestinationInvalid, Message: "Invalid destination folder path"}
	}
	for _, seg := range strings.FieldsFunc(expanded, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." || (strings.HasPrefix(seg, ".") && seg != ".") {
			return "", &Error{Status: http.StatusBadRequest, Code: ErrCodeDestinationHidden, Message: "Hidden dot-prefixed folders cannot be used as the save folder"}
		}
	}
	canonicalDir, status, errMsg := vault.ValidateWritableDestination(trimmed, extraRoots...)
	if errMsg != "" {
		if status == 0 {
			status = http.StatusBadRequest
		}
		return "", &Error{Status: status, Code: ErrCodeDestinationUnwritable, Message: errMsg}
	}
	return canonicalDir, nil
}

type manifestEvalEntry struct {
	relativePath          string
	effectiveRelativePath string
	name                  string
	size                  int64
}

func evaluateManifestCollisions(destinationDir string, entries []manifestEvalEntry) (string, []EvaluatedFile, int, *Error) {
	uploadsRoot, err := filepath.Abs(destinationDir)
	if err != nil {
		return "", nil, 0, &Error{Status: http.StatusInternalServerError, Code: ErrCodeSaveDirUnavailable, Message: "Active save directory is unavailable"}
	}

	root, openErr := os.OpenRoot(uploadsRoot)
	if openErr != nil {
		return "", nil, 0, &Error{Status: http.StatusInternalServerError, Code: ErrCodeDestinationInspectFailed, Message: "Failed to inspect destination folder"}
	}
	defer root.Close()

	evaluated := make([]EvaluatedFile, 0, len(entries))
	seenPaths := make(map[string]struct{}, len(entries))
	collisionCount := 0

	for _, entry := range entries {
		eff := entry.effectiveRelativePath
		if eff == "" {
			eff = entry.relativePath
		}
		if _, err := vault.NormalizeRelPath(eff); err != nil {
			return "", nil, 0, &Error{Status: http.StatusForbidden, Code: ErrCodePathTraversal, Message: "Access denied: Path traversal detected"}
		}

		exists, symlinkErr := inspectTargetInRoot(root, eff)
		if symlinkErr != nil {
			return "", nil, 0, &Error{Status: http.StatusForbidden, Code: ErrCodeSymlinkNotAllowed, Message: "Access denied: symbolic links are not allowed"}
		}

		hasCollision := exists
		dedupeKey := strings.ToLower(eff)
		if _, dup := seenPaths[dedupeKey]; dup {
			hasCollision = true
		}
		seenPaths[dedupeKey] = struct{}{}
		if hasCollision {
			collisionCount++
		}

		evaluated = append(evaluated, EvaluatedFile{
			RelativePath: entry.relativePath,
			Name:         entry.name,
			Size:         entry.size,
			HasCollision: hasCollision,
		})
	}

	return uploadsRoot, evaluated, collisionCount, nil
}

func inspectTargetInRoot(root *os.Root, relPosix string) (exists bool, err error) {
	parts := strings.Split(relPosix, "/")
	curr := ""
	for i, seg := range parts {
		if curr == "" {
			curr = seg
		} else {
			curr = curr + "/" + seg
		}
		info, lstatErr := root.Lstat(filepath.FromSlash(curr))
		if lstatErr != nil {
			if errors.Is(lstatErr, os.ErrNotExist) {
				return false, nil
			}
			return false, lstatErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return false, vault.ErrForbidden
		}
		if i == len(parts)-1 {
			return true, nil
		}
		if !info.IsDir() {
			return true, nil
		}
	}
	return false, nil
}

// CreateSession validates the manifest, evaluates collisions, and creates either an approved or pending session.
func (m *Manager) CreateSession(params CreateParams) (CreateResult, *Error) {
	if len(params.Files) == 0 {
		return CreateResult{}, &Error{Status: http.StatusBadRequest, Code: ErrCodeManifestEmpty, Message: "Manifest must include at least one file"}
	}
	if len(params.Files) > MaxManifestFiles {
		return CreateResult{}, &Error{
			Status:  http.StatusBadRequest,
			Code:    ErrCodeManifestTooManyFiles,
			Message: fmt.Sprintf("Too many files in manifest (max %d)", MaxManifestFiles),
		}
	}
	if strings.TrimSpace(params.DestinationDir) == "" {
		return CreateResult{}, &Error{Status: http.StatusInternalServerError, Code: ErrCodeSaveDirUnavailable, Message: "Active save directory is unavailable"}
	}

	parsedEntries := make([]manifestEvalEntry, 0, len(params.Files))
	var totalBytes int64
	for _, f := range params.Files {
		rawRel := strings.TrimSpace(f.RelativePath)
		if rawRel == "" {
			rawRel = strings.TrimSpace(f.Name)
		}
		cleanRel, ok := NormalizeManifestRelativePath(rawRel)
		if !ok {
			short := rawRel
			if len(short) > 80 {
				short = short[:80]
			}
			return CreateResult{}, &Error{
				Status:  http.StatusBadRequest,
				Code:    ErrCodeInvalidOrHiddenPath,
				Message: fmt.Sprintf("Invalid or hidden file path: %s", short),
			}
		}
		sz := f.Size
		if sz < 0 {
			sz = 0
		}
		totalBytes += sz
		parsedEntries = append(parsedEntries, manifestEvalEntry{
			relativePath:          cleanRel,
			effectiveRelativePath: cleanRel,
			name:                  path.Base(cleanRel),
			size:                  sz,
		})
	}

	uploadsRoot, evaluatedFiles, collisionCount, evalErr := evaluateManifestCollisions(params.DestinationDir, parsedEntries)
	if evalErr != nil {
		return CreateResult{}, evalErr
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	nowMs := m.nowMs()
	m.pruneLocked(nowMs)

	sessionID := generateSessionID()
	defaultDisplay := vault.SanitizeDisplayPath(uploadsRoot)
	sender := sanitizeSender(params.Sender)

	// Loopback host uploads fast-path without blocking on self-approval.
	needsReview := !params.Requester.IsHost && (params.RequireReceiveReview || collisionCount > 0)

	if !needsReview {
		tok := randomHex(24)
		rec := &sessionRecord{
			sessionID:                 sessionID,
			status:                    "approved",
			transferToken:             tok,
			sender:                    sender,
			deviceID:                  strings.TrimSpace(params.Requester.DeviceID),
			clientIP:                  normalizeIP(params.Requester.ClientIP),
			isHost:                    params.Requester.IsHost,
			defaultDestinationDir:     uploadsRoot,
			defaultDestinationDisplay: defaultDisplay,
			destinationDir:            uploadsRoot,
			destinationDisplay:        defaultDisplay,
			requireReceiveReview:      false,
			files:                     evaluatedFiles,
			totalBytes:                totalBytes,
			collisionCount:            collisionCount,
			renames:                   make(map[string]string),
			conflictActions:           make(map[string]string),
			slots:                     buildManifestSlots(evaluatedFiles),
			parallelSlots:             make(map[string]*manifestSlot),
			createdAt:                 nowMs,
			resolvedAt:                nowMs,
			expiresAt:                 nowMs + m.approvedTTL.Milliseconds(),
		}
		m.sessionsByID[sessionID] = rec
		m.sessionOrder = append(m.sessionOrder, sessionID)
		m.sessionsByToken[tok] = rec
		m.pruneLocked(nowMs)

		return CreateResult{
			Status:             "approved",
			SessionID:          sessionID,
			TransferToken:      tok,
			DestinationDisplay: defaultDisplay,
			ExpiresAt:          rec.expiresAt,
			CollisionCount:     collisionCount,
			Files:              evaluatedFiles,
		}, nil
	}

	rec := &sessionRecord{
		sessionID:                 sessionID,
		status:                    "pending",
		sender:                    sender,
		deviceID:                  strings.TrimSpace(params.Requester.DeviceID),
		clientIP:                  normalizeIP(params.Requester.ClientIP),
		isHost:                    params.Requester.IsHost,
		defaultDestinationDir:     uploadsRoot,
		defaultDestinationDisplay: defaultDisplay,
		destinationDir:            uploadsRoot,
		destinationDisplay:        defaultDisplay,
		requireReceiveReview:      params.RequireReceiveReview,
		files:                     evaluatedFiles,
		totalBytes:                totalBytes,
		collisionCount:            collisionCount,
		renames:                   make(map[string]string),
		conflictActions:           make(map[string]string),
		createdAt:                 nowMs,
		expiresAt:                 nowMs + m.pendingTimeout.Milliseconds(),
		notifyCh:                  make(chan struct{}),
	}
	m.sessionsByID[sessionID] = rec
	m.sessionOrder = append(m.sessionOrder, sessionID)
	m.pruneLocked(nowMs)

	var senderDevPtr *string
	if rec.deviceID != "" {
		id := rec.deviceID
		senderDevPtr = &id
	}
	filesCopy := make([]EvaluatedFile, len(evaluatedFiles))
	copy(filesCopy, evaluatedFiles)

	return CreateResult{
		Status:         "pending",
		SessionID:      sessionID,
		ExpiresAt:      rec.expiresAt,
		TimeoutMs:      m.pendingTimeout.Milliseconds(),
		CollisionCount: collisionCount,
		Files:          evaluatedFiles,
		ReviewPayload: &ReviewPayload{
			SessionID:                 rec.sessionID,
			Sender:                    rec.sender,
			SenderDeviceID:            senderDevPtr,
			CreatedAt:                 rec.createdAt,
			ExpiresAt:                 rec.expiresAt,
			DefaultDestinationDisplay: rec.defaultDestinationDisplay,
			TotalBytes:                rec.totalBytes,
			CollisionCount:            rec.collisionCount,
			RequireReceiveReview:      rec.requireReceiveReview,
			Files:                     filesCopy,
		},
	}, nil
}

func (m *Manager) getPendingSessionLocked(sessionID string) (*sessionRecord, *Error) {
	rec, ok := m.sessionsByID[sessionID]
	if !ok {
		return nil, &Error{Status: http.StatusNotFound, Code: ErrCodeSessionNotFound, Message: "Preflight session not found"}
	}
	m.refreshExpiryLocked(rec, m.nowMs())
	if rec.status == "expired" {
		return nil, &Error{Status: http.StatusGone, Code: ErrCodeSessionExpired, Message: "Preflight session has expired"}
	}
	if rec.status != "pending" {
		return nil, &Error{Status: http.StatusConflict, Code: ErrCodeSessionAlreadyResolved, Message: fmt.Sprintf("Preflight session is already %s", rec.status)}
	}
	return rec, nil
}

func parseOverridesAndRenames(
	defaultDir string,
	files []EvaluatedFile,
	destinationOverride string,
	renames map[string]string,
	extraRoots ...string,
) (string, string, map[string]string, *Error) {
	targetDir := defaultDir
	if strings.TrimSpace(destinationOverride) != "" {
		dir, err := validateDestinationOverride(destinationOverride, extraRoots...)
		if err != nil {
			return "", "", nil, err
		}
		targetDir = dir
	}

	validRelPaths := make(map[string]struct{}, len(files))
	for _, f := range files {
		validRelPaths[f.RelativePath] = struct{}{}
	}

	parsedRenames := make(map[string]string)
	for origRel, nextName := range renames {
		cleanOrig, ok := NormalizeManifestRelativePath(origRel)
		if !ok {
			continue
		}
		if _, valid := validRelPaths[cleanOrig]; !valid {
			continue
		}
		if strings.TrimSpace(nextName) == "" {
			continue
		}
		validatedRel, err := validatePreflightRename(cleanOrig, nextName)
		if err != nil {
			return "", "", nil, &Error{
				Status:  http.StatusBadRequest,
				Code:    err.Code,
				Message: fmt.Sprintf("Invalid rename for %s: %s", cleanOrig, err.Message),
			}
		}
		if validatedRel != cleanOrig {
			parsedRenames[cleanOrig] = validatedRel
		}
	}

	return targetDir, vault.SanitizeDisplayPath(targetDir), parsedRenames, nil
}

// PreviewSession evaluates collisions for a pending session with optional destination override and renames.
func (m *Manager) PreviewSession(sessionID, destinationOverride string, renames map[string]string, extraRoots ...string) (PreviewResult, *Error) {
	m.mu.Lock()
	rec, pErr := m.getPendingSessionLocked(sessionID)
	if pErr != nil {
		m.mu.Unlock()
		return PreviewResult{}, pErr
	}
	defaultDir := rec.defaultDestinationDir
	filesCopy := make([]EvaluatedFile, len(rec.files))
	copy(filesCopy, rec.files)
	m.mu.Unlock()

	targetDir, displayDir, parsedRenames, parseErr := parseOverridesAndRenames(defaultDir, filesCopy, destinationOverride, renames, extraRoots...)
	if parseErr != nil {
		return PreviewResult{}, parseErr
	}

	entries := make([]manifestEvalEntry, 0, len(filesCopy))
	for _, f := range filesCopy {
		eff := f.RelativePath
		if r, ok := parsedRenames[f.RelativePath]; ok {
			eff = r
		}
		entries = append(entries, manifestEvalEntry{
			relativePath:          f.RelativePath,
			effectiveRelativePath: eff,
			name:                  f.Name,
			size:                  f.Size,
		})
	}

	_, evaluated, collisionCount, evalErr := evaluateManifestCollisions(targetDir, entries)
	if evalErr != nil {
		return PreviewResult{}, evalErr
	}

	return PreviewResult{
		SessionID:          sessionID,
		DestinationDisplay: displayDir,
		CollisionCount:     collisionCount,
		Files:              evaluated,
		Renames:            parsedRenames,
	}, nil
}

// ResolveSession approves or declines a pending preflight session.
func (m *Manager) ResolveSession(
	sessionID string,
	approved bool,
	destinationOverride string,
	renames map[string]string,
	conflictActions map[string]string,
	extraRoots ...string,
) (ResolveResult, *Error) {
	m.mu.Lock()
	rec, pErr := m.getPendingSessionLocked(sessionID)
	if pErr != nil {
		m.mu.Unlock()
		return ResolveResult{}, pErr
	}

	if !approved {
		nowMs := m.nowMs()
		rec.status = "declined"
		rec.resolvedAt = nowMs
		closeNotifyLocked(rec)
		m.mu.Unlock()
		return ResolveResult{
			Status:    "declined",
			SessionID: sessionID,
		}, nil
	}

	defaultDir := rec.defaultDestinationDir
	filesCopy := make([]EvaluatedFile, len(rec.files))
	copy(filesCopy, rec.files)
	m.mu.Unlock()

	targetDir, displayDir, parsedRenames, parseErr := parseOverridesAndRenames(defaultDir, filesCopy, destinationOverride, renames, extraRoots...)
	if parseErr != nil {
		return ResolveResult{}, parseErr
	}

	validRelPaths := make(map[string]struct{}, len(filesCopy))
	for _, f := range filesCopy {
		validRelPaths[f.RelativePath] = struct{}{}
	}
	parsedActions := make(map[string]string)
	for origRel, rawAction := range conflictActions {
		cleanOrig, ok := NormalizeManifestRelativePath(origRel)
		if !ok {
			continue
		}
		if _, valid := validRelPaths[cleanOrig]; !valid {
			continue
		}
		action := strings.ToLower(strings.TrimSpace(rawAction))
		if action != "keep_both" && action != "replace" && action != "skip" {
			return ResolveResult{}, &Error{
				Status:  http.StatusBadRequest,
				Code:    ErrCodeInvalidConflictAction,
				Message: fmt.Sprintf("Invalid conflict action %q for %s", rawAction, cleanOrig),
			}
		}
		parsedActions[cleanOrig] = action
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	rec, pErr = m.getPendingSessionLocked(sessionID)
	if pErr != nil {
		return ResolveResult{}, pErr
	}

	nowMs := m.nowMs()
	tok := randomHex(24)
	rec.status = "approved"
	rec.transferToken = tok
	rec.destinationDir = targetDir
	rec.destinationDisplay = displayDir
	rec.renames = parsedRenames
	rec.conflictActions = parsedActions
	rec.slots = buildManifestSlots(rec.files)
	rec.parallelSlots = make(map[string]*manifestSlot)
	rec.resolvedAt = nowMs
	rec.expiresAt = nowMs + m.approvedTTL.Milliseconds()
	m.sessionsByToken[tok] = rec
	closeNotifyLocked(rec)

	return ResolveResult{
		Status:             "approved",
		SessionID:          sessionID,
		TransferToken:      tok,
		DestinationDisplay: rec.destinationDisplay,
		Renames:            copyStringMap(parsedRenames),
		ConflictActions:    copyStringMap(parsedActions),
		ExpiresAt:          rec.expiresAt,
	}, nil
}

// GetSessionStatus checks session ownership and optionally long-polls up to waitMs for resolution.
func (m *Manager) GetSessionStatus(ctx context.Context, sessionID string, requester Requester, waitMs int64) (StatusResult, *Error) {
	m.mu.Lock()
	rec, ok := m.sessionsByID[sessionID]
	if !ok {
		m.mu.Unlock()
		return StatusResult{}, &Error{Status: http.StatusNotFound, Code: ErrCodeSessionNotFound, Message: "Preflight session not found"}
	}
	if !isSessionRequester(rec, requester) {
		m.mu.Unlock()
		return StatusResult{}, &Error{Status: http.StatusForbidden, Code: ErrCodeSessionForbidden, Message: "Forbidden: preflight session belongs to another client"}
	}
	nowMs := m.nowMs()
	m.refreshExpiryLocked(rec, nowMs)

	boundedWait := BoundedPollDelayMs(waitMs)
	if rec.status == "pending" && boundedWait > 0 {
		remainingMs := rec.expiresAt - nowMs
		if remainingMs < 0 {
			remainingMs = 0
		}
		effectiveWait := boundedWait
		if remainingMs+50 < effectiveWait {
			effectiveWait = remainingMs + 50
		}
		waitCh := rec.notifyCh
		m.mu.Unlock()

		if effectiveWait > 0 && waitCh != nil {
			timer := time.NewTimer(time.Duration(effectiveWait) * time.Millisecond)
			select {
			case <-waitCh:
			case <-timer.C:
			case <-ctx.Done():
			}
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
		}

		m.mu.Lock()
		rec, ok = m.sessionsByID[sessionID]
		if !ok {
			m.mu.Unlock()
			return StatusResult{}, &Error{Status: http.StatusNotFound, Code: ErrCodeSessionNotFound, Message: "Preflight session not found"}
		}
		m.refreshExpiryLocked(rec, m.nowMs())
	}

	defer m.mu.Unlock()
	return statusFromRecordLocked(rec), nil
}

func statusFromRecordLocked(rec *sessionRecord) StatusResult {
	switch rec.status {
	case "approved":
		tok := rec.transferToken
		if rec.exhausted {
			tok = ""
		}
		return StatusResult{
			Status:             "approved",
			SessionID:          rec.sessionID,
			TransferToken:      tok,
			DestinationDisplay: rec.destinationDisplay,
			Renames:            copyStringMap(rec.renames),
			ConflictActions:    copyStringMap(rec.conflictActions),
			ExpiresAt:          rec.expiresAt,
		}
	case "declined":
		return StatusResult{
			Status:    "declined",
			SessionID: rec.sessionID,
			ErrorCode: ErrCodeTransferDeclined,
			Error:     "Transfer declined by host",
		}
	case "expired":
		return StatusResult{
			Status:    "expired",
			SessionID: rec.sessionID,
			ErrorCode: ErrCodeTransferTimedOut,
			Error:     "Host did not respond before the transfer review timed out",
		}
	default:
		return StatusResult{
			Status:    "pending",
			SessionID: rec.sessionID,
			ExpiresAt: rec.expiresAt,
		}
	}
}

// VerifyTransferToken validates X-Airbridge-Preflight-Token against an approved session.
func (m *Manager) VerifyTransferToken(token string, requester Requester, required bool) (*ApprovedSession, *Error) {
	cleanToken := strings.TrimSpace(token)
	m.mu.Lock()
	defer m.mu.Unlock()

	var rec *sessionRecord
	if cleanToken != "" {
		rec = m.sessionsByToken[cleanToken]
	}
	if rec == nil {
		if required || cleanToken != "" {
			if cleanToken != "" {
				return nil, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenInvalidOrExpired, Message: "Preflight transfer token is invalid or expired"}
			}
			return nil, &Error{Status: http.StatusForbidden, Code: ErrCodeApprovalRequired, Message: "Host receive review approval is required before uploading"}
		}
		return nil, nil
	}

	m.refreshExpiryLocked(rec, m.nowMs())
	if rec.exhausted {
		return nil, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenExhausted, Message: "Preflight transfer token has been exhausted"}
	}
	if rec.status != "approved" {
		return nil, &Error{Status: http.StatusGone, Code: ErrCodeTokenExpired, Message: "Preflight transfer token has expired"}
	}
	if !isSessionRequester(rec, requester) {
		return nil, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenForbidden, Message: "Forbidden: preflight token belongs to another client"}
	}

	filesCopy := make([]EvaluatedFile, len(rec.files))
	copy(filesCopy, rec.files)
	return &ApprovedSession{
		SessionID:          rec.sessionID,
		DestinationDir:     rec.destinationDir,
		DestinationDisplay: rec.destinationDisplay,
		Renames:            copyStringMap(rec.renames),
		ConflictActions:    copyStringMap(rec.conflictActions),
		Files:              filesCopy,
		TotalBytes:         rec.totalBytes,
		FileCount:          len(rec.files),
	}, nil
}

func buildManifestSlots(files []EvaluatedFile) []*manifestSlot {
	slots := make([]*manifestSlot, 0, len(files))
	for i, f := range files {
		sz := f.Size
		if sz < 0 {
			sz = 0
		}
		slots = append(slots, &manifestSlot{
			id:           i,
			origRelPath:  f.RelativePath,
			declaredSize: sz,
			status:       slotAvailable,
		})
	}
	return slots
}

func resolveTargetLocked(rec *sessionRecord, cleanOrig, fallbackPolicy string) ApprovedFileTarget {
	rel := cleanOrig
	if renamed, exists := rec.renames[cleanOrig]; exists && renamed != "" {
		rel = renamed
	}
	action := rec.conflictActions[cleanOrig]
	policy := conflictActionToCollisionPolicy(action)
	if policy == "" {
		policy = fallbackPolicy
	}
	return ApprovedFileTarget{
		DestinationDir:  rec.destinationDir,
		OriginalRelPath: cleanOrig,
		RelativePath:    rel,
		ConflictAction:  action,
		Policy:          policy,
	}
}

func (m *Manager) getActiveApprovedSessionLocked(sessionID string) (*sessionRecord, *Error) {
	rec, ok := m.sessionsByID[sessionID]
	if !ok {
		return nil, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenInvalidOrExpired, Message: "Preflight transfer token is invalid or expired"}
	}
	m.refreshExpiryLocked(rec, m.nowMs())
	if rec.exhausted {
		return nil, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenExhausted, Message: "Preflight transfer token has been exhausted"}
	}
	if rec.status != "approved" {
		return nil, &Error{Status: http.StatusGone, Code: ErrCodeTokenExpired, Message: "Preflight transfer token has expired"}
	}
	return rec, nil
}

func (s *sessionRecord) accountedTotalBytesLocked() int64 {
	var total int64
	for _, sl := range s.slots {
		total += sl.writtenBytes
	}
	return total
}

func (s *sessionRecord) remainingTotalBytesLocked() int64 {
	rem := s.totalBytes - s.accountedTotalBytesLocked()
	if rem < 0 {
		return 0
	}
	return rem
}

func (s *sessionRecord) remainingSlotsLocked() int {
	rem := 0
	for _, sl := range s.slots {
		if sl.status != slotCompleted {
			rem++
		}
	}
	return rem
}

// CheckRequestContentLength performs an early Content-Length sanity check before streaming
// a multipart body. Because multipart requests include headers and boundaries, it allows
// generous per-slot framing overhead while rejecting egregiously oversized requests immediately.
func (m *Manager) CheckRequestContentLength(sessionID string, contentLength int64) *Error {
	if contentLength <= 0 {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, err := m.getActiveApprovedSessionLocked(sessionID)
	if err != nil {
		return err
	}
	remBytes := rec.remainingTotalBytesLocked()
	remSlots := int64(rec.remainingSlotsLocked())
	if remSlots < 1 {
		remSlots = 1
	}
	const baseOverhead int64 = 256 * 1024
	const perSlotOverhead int64 = 64 * 1024
	maxAllowed := remBytes + baseOverhead + remSlots*perSlotOverhead
	if maxAllowed < remBytes { // overflow guard
		return nil
	}
	if contentLength > maxAllowed {
		return &Error{
			Status:  http.StatusRequestEntityTooLarge,
			Code:    ErrCodeSizeExceeded,
			Message: "Upload exceeds approved preflight byte budget",
		}
	}
	return nil
}

func selectAvailableSlotLocked(rec *sessionRecord, cleanOrig string, hintSize int64) *manifestSlot {
	var exact *manifestSlot
	var largest *manifestSlot
	for _, sl := range rec.slots {
		if sl.status != slotAvailable || sl.origRelPath != cleanOrig {
			continue
		}
		if hintSize >= 0 && sl.declaredSize == hintSize && exact == nil {
			exact = sl
		}
		if largest == nil || sl.declaredSize > largest.declaredSize {
			largest = sl
		}
	}
	if exact != nil {
		return exact
	}
	return largest
}

// ReserveUploadSlot atomically validates and reserves an approved manifest slot before writing a file.
// If declaredPartBytes >= 0 (e.g. from a part Content-Length header), it is checked immediately.
func (m *Manager) ReserveUploadSlot(sessionID, rawRelPath, fallbackPolicy string, declaredPartBytes int64) (*UploadReservation, *Error) {
	cleanOrig, ok := NormalizeManifestRelativePath(rawRelPath)
	if !ok {
		return nil, &Error{
			Status:  http.StatusForbidden,
			Code:    ErrCodeFileNotApproved,
			Message: "File path is not approved by the preflight manifest",
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	rec, err := m.getActiveApprovedSessionLocked(sessionID)
	if err != nil {
		return nil, err
	}

	slot := selectAvailableSlotLocked(rec, cleanOrig, declaredPartBytes)
	if slot == nil {
		return nil, &Error{
			Status:  http.StatusForbidden,
			Code:    ErrCodeFileNotApproved,
			Message: fmt.Sprintf("File %q is not in the remaining approved preflight manifest", cleanOrig),
		}
	}

	if declaredPartBytes >= 0 {
		if declaredPartBytes > slot.declaredSize || declaredPartBytes > rec.remainingTotalBytesLocked() {
			return nil, &Error{
				Status:  http.StatusRequestEntityTooLarge,
				Code:    ErrCodeSizeExceeded,
				Message: fmt.Sprintf("File %q exceeds approved preflight size limit (%d bytes)", cleanOrig, slot.declaredSize),
			}
		}
	}

	slot.status = slotReserved
	slot.writtenBytes = 0
	slot.boundFileID = ""
	slot.chunkBytes = nil

	return &UploadReservation{
		mgr:          m,
		SessionID:    rec.sessionID,
		SlotID:       slot.id,
		Target:       resolveTargetLocked(rec, cleanOrig, fallbackPolicy),
		MaxFileBytes: slot.declaredSize,
	}, nil
}

// ReserveParallelUploadSlot binds fileID to a single reserved manifest slot on the first chunk
// and reuses that binding on subsequent chunks for the same fileID.
func (m *Manager) ReserveParallelUploadSlot(sessionID, fileID, rawRelPath, fallbackPolicy string, declaredPartBytes int64) (*UploadReservation, *Error) {
	cleanFileID := strings.TrimSpace(fileID)
	if cleanFileID == "" {
		return nil, &Error{
			Status:  http.StatusBadRequest,
			Code:    ErrCodeInvalidManifestEntry,
			Message: "Missing fileId for parallel upload",
		}
	}
	cleanOrig, ok := NormalizeManifestRelativePath(rawRelPath)
	if !ok {
		return nil, &Error{
			Status:  http.StatusForbidden,
			Code:    ErrCodeFileNotApproved,
			Message: "File path is not approved by the preflight manifest",
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	rec, err := m.getActiveApprovedSessionLocked(sessionID)
	if err != nil {
		return nil, err
	}

	if boundSessID, exists := m.parallelSessionByFileID[cleanFileID]; exists && boundSessID != rec.sessionID {
		return nil, &Error{
			Status:  http.StatusForbidden,
			Code:    ErrCodeFileNotApproved,
			Message: "Parallel upload fileId is bound to a different preflight session",
		}
	}

	if rec.parallelSlots == nil {
		rec.parallelSlots = make(map[string]*manifestSlot)
	}

	if existing, bound := rec.parallelSlots[cleanFileID]; bound {
		if existing.status != slotReserved || existing.origRelPath != cleanOrig {
			return nil, &Error{
				Status:  http.StatusForbidden,
				Code:    ErrCodeFileNotApproved,
				Message: fmt.Sprintf("Parallel upload fileId does not match approved file %q", cleanOrig),
			}
		}
		if declaredPartBytes > 0 {
			if existing.writtenBytes+declaredPartBytes > existing.declaredSize || declaredPartBytes > rec.remainingTotalBytesLocked() {
				return nil, &Error{
					Status:  http.StatusRequestEntityTooLarge,
					Code:    ErrCodeSizeExceeded,
					Message: fmt.Sprintf("File %q exceeds approved preflight size limit (%d bytes)", cleanOrig, existing.declaredSize),
				}
			}
		}
		return &UploadReservation{
			mgr:          m,
			SessionID:    rec.sessionID,
			SlotID:       existing.id,
			Target:       resolveTargetLocked(rec, cleanOrig, fallbackPolicy),
			MaxFileBytes: existing.declaredSize,
			BoundFileID:  cleanFileID,
		}, nil
	}

	slot := selectAvailableSlotLocked(rec, cleanOrig, -1)
	if slot == nil {
		return nil, &Error{
			Status:  http.StatusForbidden,
			Code:    ErrCodeFileNotApproved,
			Message: fmt.Sprintf("File %q is not in the remaining approved preflight manifest", cleanOrig),
		}
	}

	if declaredPartBytes > 0 {
		if declaredPartBytes > slot.declaredSize || declaredPartBytes > rec.remainingTotalBytesLocked() {
			return nil, &Error{
				Status:  http.StatusRequestEntityTooLarge,
				Code:    ErrCodeSizeExceeded,
				Message: fmt.Sprintf("File %q exceeds approved preflight size limit (%d bytes)", cleanOrig, slot.declaredSize),
			}
		}
	}

	slot.status = slotReserved
	slot.writtenBytes = 0
	slot.boundFileID = cleanFileID
	slot.chunkBytes = make(map[int]int64)
	rec.parallelSlots[cleanFileID] = slot
	m.parallelSessionByFileID[cleanFileID] = rec.sessionID

	return &UploadReservation{
		mgr:          m,
		SessionID:    rec.sessionID,
		SlotID:       slot.id,
		Target:       resolveTargetLocked(rec, cleanOrig, fallbackPolicy),
		MaxFileBytes: slot.declaredSize,
		BoundFileID:  cleanFileID,
	}, nil
}

type budgetReader struct {
	mgr        *Manager
	res        *UploadReservation
	r          io.Reader
	isChunk    bool
	chunkIndex int
	inited     bool
	prevChunk  int64
	hadPrev    bool
	chunkRead  int64
	exceeded   bool
}

// WrapBudgetReader wraps r so that streaming bytes are strictly bounded by both
// the reserved slot's declaredSize and the session's remaining total byte budget.
func (m *Manager) WrapBudgetReader(res *UploadReservation, r io.Reader) io.Reader {
	if res == nil {
		return r
	}
	return &budgetReader{
		mgr: m,
		res: res,
		r:   r,
	}
}

// WrapChunkBudgetReader wraps a parallel chunk stream so cumulative bytes across all
// chunks for the bound slot cannot exceed the slot's declaredSize or the session total budget.
// It returns the wrapped reader and a rollback function to call if the chunk fails to write.
func (m *Manager) WrapChunkBudgetReader(res *UploadReservation, chunkIndex int, r io.Reader) (io.Reader, func()) {
	if res == nil {
		return r, func() {}
	}
	br := &budgetReader{
		mgr:        m,
		res:        res,
		r:          r,
		isChunk:    true,
		chunkIndex: chunkIndex,
	}
	br.initChunk()
	return br, br.rollbackChunk
}

func (b *budgetReader) initChunk() {
	b.mgr.mu.Lock()
	defer b.mgr.mu.Unlock()
	rec, ok := b.mgr.sessionsByID[b.res.SessionID]
	if !ok || b.res.SlotID < 0 || b.res.SlotID >= len(rec.slots) {
		return
	}
	slot := rec.slots[b.res.SlotID]
	if slot.status != slotReserved {
		return
	}
	if slot.chunkBytes == nil {
		slot.chunkBytes = make(map[int]int64)
	}
	if prev, exists := slot.chunkBytes[b.chunkIndex]; exists {
		b.hadPrev = true
		b.prevChunk = prev
		slot.writtenBytes -= prev
		if slot.writtenBytes < 0 {
			slot.writtenBytes = 0
		}
	}
	slot.chunkBytes[b.chunkIndex] = 0
	b.inited = true
}

func (b *budgetReader) rollbackChunk() {
	if !b.isChunk || !b.inited {
		return
	}
	b.mgr.mu.Lock()
	defer b.mgr.mu.Unlock()
	rec, ok := b.mgr.sessionsByID[b.res.SessionID]
	if !ok || b.res.SlotID < 0 || b.res.SlotID >= len(rec.slots) {
		return
	}
	slot := rec.slots[b.res.SlotID]
	if slot.status != slotReserved || slot.chunkBytes == nil {
		return
	}
	cur := slot.chunkBytes[b.chunkIndex]
	slot.writtenBytes -= cur
	if b.hadPrev {
		slot.chunkBytes[b.chunkIndex] = b.prevChunk
		slot.writtenBytes += b.prevChunk
	} else {
		delete(slot.chunkBytes, b.chunkIndex)
	}
	if slot.writtenBytes < 0 {
		slot.writtenBytes = 0
	}
	b.inited = false
}

func (b *budgetReader) remainingLocked(rec *sessionRecord, slot *manifestSlot) int64 {
	slotRem := slot.declaredSize - slot.writtenBytes
	sessRem := rec.remainingTotalBytesLocked()
	if slotRem < sessRem {
		return slotRem
	}
	return sessRem
}

func (b *budgetReader) exceededErr() *Error {
	return &Error{
		Status:  http.StatusRequestEntityTooLarge,
		Code:    ErrCodeSizeExceeded,
		Message: fmt.Sprintf("Upload for %q exceeds approved preflight size limit (%d bytes)", b.res.Target.OriginalRelPath, b.res.MaxFileBytes),
	}
}

func (b *budgetReader) Read(p []byte) (int, error) {
	if b.exceeded {
		return 0, b.exceededErr()
	}

	b.mgr.mu.Lock()
	rec, ok := b.mgr.sessionsByID[b.res.SessionID]
	if !ok || b.res.SlotID < 0 || b.res.SlotID >= len(rec.slots) {
		b.mgr.mu.Unlock()
		return 0, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenInvalidOrExpired, Message: "Preflight session is no longer active"}
	}
	slot := rec.slots[b.res.SlotID]
	if slot.status != slotReserved {
		b.mgr.mu.Unlock()
		return 0, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenInvalidOrExpired, Message: "Preflight upload reservation is no longer active"}
	}
	rem := b.remainingLocked(rec, slot)
	b.mgr.mu.Unlock()

	if rem < 0 {
		b.exceeded = true
		return 0, b.exceededErr()
	}

	readBuf := p
	if len(readBuf) > 0 && int64(len(readBuf)) > rem+1 {
		readBuf = p[:rem+1]
	}

	n, err := b.r.Read(readBuf)
	if n > 0 {
		b.mgr.mu.Lock()
		rec, ok = b.mgr.sessionsByID[b.res.SessionID]
		if !ok || b.res.SlotID < 0 || b.res.SlotID >= len(rec.slots) {
			b.mgr.mu.Unlock()
			return 0, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenInvalidOrExpired, Message: "Preflight session is no longer active"}
		}
		slot = rec.slots[b.res.SlotID]
		if slot.status != slotReserved {
			b.mgr.mu.Unlock()
			return 0, &Error{Status: http.StatusForbidden, Code: ErrCodeTokenInvalidOrExpired, Message: "Preflight upload reservation is no longer active"}
		}
		delta := int64(n)
		if slot.writtenBytes+delta > slot.declaredSize || delta > rec.remainingTotalBytesLocked() {
			b.exceeded = true
			b.mgr.mu.Unlock()
			return 0, b.exceededErr()
		}
		slot.writtenBytes += delta
		if b.isChunk {
			if slot.chunkBytes == nil {
				slot.chunkBytes = make(map[int]int64)
			}
			slot.chunkBytes[b.chunkIndex] += delta
			b.chunkRead += delta
		}
		b.mgr.mu.Unlock()
	}
	return n, err
}

// CompleteUploadSlot finalizes a reserved slot upon successful upload completion.
// When all approved slots in the session are completed, the transferToken is exhausted and invalidated.
func (m *Manager) CompleteUploadSlot(res *UploadReservation, finalBytes int64) *Error {
	if res == nil {
		return nil
	}
	if finalBytes < 0 {
		finalBytes = 0
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	rec, ok := m.sessionsByID[res.SessionID]
	if !ok || res.SlotID < 0 || res.SlotID >= len(rec.slots) {
		return nil
	}
	slot := rec.slots[res.SlotID]
	if slot.status == slotCompleted {
		return nil
	}
	if finalBytes > slot.declaredSize {
		return &Error{
			Status:  http.StatusRequestEntityTooLarge,
			Code:    ErrCodeSizeExceeded,
			Message: fmt.Sprintf("Upload for %q exceeds approved preflight size limit (%d bytes)", slot.origRelPath, slot.declaredSize),
		}
	}

	// If duplicate manifest entries exist for the same path with different sizes,
	// swap declaredSize with the smallest still-available slot that fits finalBytes
	// so remaining duplicate uploads retain maximum valid capacity.
	var bestFit *manifestSlot
	for _, other := range rec.slots {
		if other == slot || other.status != slotAvailable || other.origRelPath != slot.origRelPath {
			continue
		}
		if other.declaredSize >= finalBytes && other.declaredSize < slot.declaredSize {
			if bestFit == nil || other.declaredSize < bestFit.declaredSize {
				bestFit = other
			}
		}
	}
	if bestFit != nil {
		slot.declaredSize, bestFit.declaredSize = bestFit.declaredSize, slot.declaredSize
	}

	if slot.boundFileID != "" {
		delete(rec.parallelSlots, slot.boundFileID)
		if m.parallelSessionByFileID[slot.boundFileID] == rec.sessionID {
			delete(m.parallelSessionByFileID, slot.boundFileID)
		}
		slot.boundFileID = ""
	}
	slot.chunkBytes = nil
	slot.writtenBytes = finalBytes
	slot.status = slotCompleted
	rec.completedSlots++

	if rec.completedSlots >= len(rec.slots) {
		rec.exhausted = true
		rec.resolvedAt = m.nowMs()
		if rec.transferToken != "" {
			delete(m.sessionsByToken, rec.transferToken)
		}
		m.cleanupParallelBindingsLocked(rec)
	}
	return nil
}

// ReleaseUploadSlot rolls back a non-completed single-file reservation so the slot can be retried.
func (m *Manager) ReleaseUploadSlot(res *UploadReservation) {
	if res == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	rec, ok := m.sessionsByID[res.SessionID]
	if !ok || res.SlotID < 0 || res.SlotID >= len(rec.slots) {
		return
	}
	slot := rec.slots[res.SlotID]
	if slot.status != slotReserved {
		return
	}
	slot.status = slotAvailable
	slot.writtenBytes = 0
	slot.chunkBytes = nil
	if slot.boundFileID != "" {
		delete(rec.parallelSlots, slot.boundFileID)
		if m.parallelSessionByFileID[slot.boundFileID] == rec.sessionID {
			delete(m.parallelSessionByFileID, slot.boundFileID)
		}
		slot.boundFileID = ""
	}
}

// ReleaseParallelUploadSlot rolls back a parallel upload slot bound to fileID within sessionID.
func (m *Manager) ReleaseParallelUploadSlot(sessionID, fileID string) {
	cleanFileID := strings.TrimSpace(fileID)
	if cleanFileID == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.releaseParallelLocked(sessionID, cleanFileID)
}

// ReleaseParallelByFileID rolls back any parallel upload slot bound to fileID across sessions.
func (m *Manager) ReleaseParallelByFileID(fileID string) {
	cleanFileID := strings.TrimSpace(fileID)
	if cleanFileID == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if sessionID, ok := m.parallelSessionByFileID[cleanFileID]; ok {
		m.releaseParallelLocked(sessionID, cleanFileID)
	}
}

// ReleaseParallelIfEmpty rolls back a parallel upload slot bound to fileID if no chunks have been recorded yet.
func (m *Manager) ReleaseParallelIfEmpty(sessionID, fileID string) {
	cleanFileID := strings.TrimSpace(fileID)
	if cleanFileID == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.sessionsByID[sessionID]
	if !ok {
		return
	}
	slot, bound := rec.parallelSlots[cleanFileID]
	if !bound || slot.status != slotReserved {
		return
	}
	if len(slot.chunkBytes) == 0 && slot.writtenBytes == 0 {
		m.releaseParallelLocked(sessionID, cleanFileID)
	}
}

func (m *Manager) releaseParallelLocked(sessionID, cleanFileID string) {
	rec, ok := m.sessionsByID[sessionID]
	if !ok {
		delete(m.parallelSessionByFileID, cleanFileID)
		return
	}
	slot, bound := rec.parallelSlots[cleanFileID]
	delete(rec.parallelSlots, cleanFileID)
	if m.parallelSessionByFileID[cleanFileID] == sessionID {
		delete(m.parallelSessionByFileID, cleanFileID)
	}
	if !bound || slot.status != slotReserved {
		return
	}
	slot.status = slotAvailable
	slot.writtenBytes = 0
	slot.boundFileID = ""
	slot.chunkBytes = nil
}

// ResolveApprovedUploadFile maps an uploaded file's relative path through any approved rename and conflict action.
func ResolveApprovedUploadFile(session *ApprovedSession, rawRelPath, fallbackPolicy string) ApprovedFileTarget {
	if session == nil {
		return ApprovedFileTarget{
			OriginalRelPath: rawRelPath,
			RelativePath:    rawRelPath,
			Policy:          fallbackPolicy,
		}
	}
	cleanOrig, ok := NormalizeManifestRelativePath(rawRelPath)
	rel := rawRelPath
	if ok {
		rel = cleanOrig
		if renamed, exists := session.Renames[cleanOrig]; exists && renamed != "" {
			rel = renamed
		}
	}
	action := ""
	if ok {
		action = session.ConflictActions[cleanOrig]
	}
	policy := conflictActionToCollisionPolicy(action)
	if policy == "" {
		policy = fallbackPolicy
	}
	return ApprovedFileTarget{
		DestinationDir:  session.DestinationDir,
		OriginalRelPath: relOrFallback(cleanOrig, rawRelPath),
		RelativePath:    rel,
		ConflictAction:  action,
		Policy:          policy,
	}
}

func relOrFallback(clean, raw string) string {
	if clean != "" {
		return clean
	}
	return raw
}

func conflictActionToCollisionPolicy(action string) string {
	switch action {
	case "keep_both":
		return "auto_suffix"
	case "replace":
		return "overwrite"
	case "skip":
		return "skip"
	default:
		return ""
	}
}

func copyStringMap(src map[string]string) map[string]string {
	out := make(map[string]string, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

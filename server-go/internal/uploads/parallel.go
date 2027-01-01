package uploads

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/vault"
)

const (
	MaxTotalChunks = 1000000
	chunkBufSize   = 4 << 20 // 4 MiB pooled buffer for high-throughput LAN copies
)

var uploadBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, chunkBufSize)
		return &b
	},
}

type chunkSeqReader struct {
	root     *os.Root
	stageDir string
	total    int
	idx      int
	cur      *os.File
}

func (c *chunkSeqReader) Read(p []byte) (int, error) {
	for {
		if c.cur == nil {
			if c.idx >= c.total {
				return 0, io.EOF
			}
			partRel := filepath.Join(c.stageDir, fmt.Sprintf("chunk-%d.part", c.idx))
			f, err := c.root.Open(partRel)
			if err != nil {
				return 0, err
			}
			c.cur = f
		}
		n, err := c.cur.Read(p)
		if err == io.EOF {
			_ = c.cur.Close()
			c.cur = nil
			c.idx++
			if n > 0 {
				return n, nil
			}
			continue
		}
		return n, err
	}
}

func (c *chunkSeqReader) Close() error {
	if c.cur != nil {
		err := c.cur.Close()
		c.cur = nil
		return err
	}
	return nil
}

var (
	ErrInvalidFileID      = errors.New("invalid fileId")
	ErrInvalidChunk       = errors.New("invalid chunk metadata")
	ErrNotFound           = errors.New("transfer not found")
	ErrForbidden          = errors.New("transfer belongs to another device")
	ErrOverwriteForbidden = errors.New("Forbidden: cannot overwrite another recipient's targeted file")
	ErrAborted            = errors.New("upload was cancelled")

	reFileID = regexp.MustCompile(`^[A-Za-z0-9_-]{4,128}$`)
)

type Status struct {
	FileID         string `json:"fileId"`
	Filename       string `json:"filename"`
	TotalChunks    int    `json:"totalChunks"`
	ReceivedCount  int    `json:"receivedCount"`
	ReceivedChunks []int  `json:"receivedChunks"`
	Status         string `json:"status"`
	SavedName      string `json:"savedName,omitempty"`
	SavedSize      int64  `json:"savedSize,omitempty"`
	WasSkipped     bool   `json:"-"`
}

type transfer struct {
	fileID         string
	stageDir       string
	ownerID        string
	filename       string
	totalChunks    int
	received       map[int]struct{}
	activeWrites   int
	paused         bool
	aborted        bool
	merging        bool
	completed      bool
	cleanupPending bool
	stageCleaned   bool
	savedName      string
	savedSize      int64
	wasSkipped     bool
	mtime          time.Time
	hasMtime       bool
	updatedAt      time.Time

	dirOnce sync.Once
	dirErr  error
}

// Manager coordinates resumable multi-chunk uploads strictly inside <dataDir>/chunks.
type Manager struct {
	mu        sync.Mutex
	dir       string
	root      *os.Root
	nextSeq   uint64
	transfers map[string]*transfer

	// Optional hooks for deterministic concurrency tests.
	mkdirHook     func(stageDir string)
	removeAllHook func(stageDir string)
}

func Open(dataDir string) (*Manager, error) {
	dir := filepath.Join(dataDir, "chunks")
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(abs)
	if err != nil {
		return nil, err
	}
	return &Manager{
		dir:       abs,
		root:      root,
		transfers: make(map[string]*transfer),
	}, nil
}

func (m *Manager) Close() error {
	if m.root == nil {
		return nil
	}
	return m.root.Close()
}

// claimStageCleanupLocked returns the stage directory to remove outside m.mu
// once no chunk writes or merge are in flight for tr. Caller must hold m.mu.
func (tr *transfer) claimStageCleanupLocked() string {
	if tr.stageCleaned || tr.activeWrites > 0 || tr.merging {
		return ""
	}
	tr.stageCleaned = true
	tr.cleanupPending = false
	return tr.stageDir
}

func (m *Manager) ensureStageDir(tr *transfer) error {
	tr.dirOnce.Do(func() {
		if m.mkdirHook != nil {
			m.mkdirHook(tr.stageDir)
		}
		err := m.root.Mkdir(tr.stageDir, 0o700)
		if err != nil && !errors.Is(err, os.ErrExist) {
			tr.dirErr = err
		}
	})
	return tr.dirErr
}

func (m *Manager) removeStageDir(stageDir string) {
	if stageDir == "" {
		return
	}
	if m.removeAllHook != nil {
		m.removeAllHook(stageDir)
	}
	_ = m.root.RemoveAll(stageDir)
}

func (m *Manager) WriteChunkWithPolicy(fileID, ownerID, filename, collisionPolicy string, chunkIndex, totalChunks int, r io.Reader, store *vault.Store, canOverwrite func(normRel string) bool) (Status, bool, error) {
	return m.WriteChunkWithPolicyAndMtime(fileID, ownerID, filename, collisionPolicy, chunkIndex, totalChunks, r, store, canOverwrite, time.Time{}, false)
}

func (m *Manager) WriteChunkWithPolicyAndMtime(fileID, ownerID, filename, collisionPolicy string, chunkIndex, totalChunks int, r io.Reader, store *vault.Store, canOverwrite func(normRel string) bool, mtime time.Time, hasMtime bool) (Status, bool, error) {
	if !reFileID.MatchString(fileID) {
		return Status{}, false, ErrInvalidFileID
	}
	if totalChunks < 1 || totalChunks > MaxTotalChunks || chunkIndex < 0 || chunkIndex >= totalChunks {
		return Status{}, false, ErrInvalidChunk
	}
	if filename == "" {
		filename = "upload.bin"
	}

	m.mu.Lock()
	tr, ok := m.transfers[fileID]
	if !ok {
		m.nextSeq++
		tr = &transfer{
			fileID:      fileID,
			stageDir:    fmt.Sprintf("%s-%d", fileID, m.nextSeq),
			ownerID:     ownerID,
			filename:    filename,
			totalChunks: totalChunks,
			received:    make(map[int]struct{}),
			mtime:       mtime,
			hasMtime:    hasMtime,
			updatedAt:   time.Now(),
		}
		m.transfers[fileID] = tr
	} else {
		if tr.ownerID != ownerID {
			m.mu.Unlock()
			return Status{}, false, ErrForbidden
		}
		if tr.aborted {
			m.mu.Unlock()
			return Status{}, false, ErrAborted
		}
		if tr.completed || tr.merging {
			st := tr.progress()
			m.mu.Unlock()
			return st, false, nil
		}
		if tr.totalChunks != totalChunks {
			m.mu.Unlock()
			return Status{}, false, ErrInvalidChunk
		}
		if !tr.hasMtime && hasMtime {
			tr.mtime = mtime
			tr.hasMtime = true
		}
	}
	tr.paused = false
	tr.updatedAt = time.Now()
	tr.activeWrites++
	m.nextSeq++
	writeSeq := m.nextSeq
	stageDir := tr.stageDir
	m.mu.Unlock()

	releaseWriteOnErr := func(removeIfEmpty bool) string {
		m.mu.Lock()
		tr.activeWrites--
		var cleanupDir string
		if tr.cleanupPending {
			cleanupDir = tr.claimStageCleanupLocked()
		} else if removeIfEmpty && m.transfers[fileID] == tr && len(tr.received) == 0 && tr.activeWrites == 0 && !tr.aborted && !tr.completed && !tr.merging {
			delete(m.transfers, fileID)
		}
		m.mu.Unlock()
		return cleanupDir
	}

	if err := m.ensureStageDir(tr); err != nil {
		cleanupDir := releaseWriteOnErr(true)
		m.removeStageDir(cleanupDir)
		return Status{}, false, err
	}

	tmpRel := filepath.Join(stageDir, fmt.Sprintf("chunk-%d-%d.tmp", chunkIndex, writeSeq))
	chunkRel := filepath.Join(stageDir, fmt.Sprintf("chunk-%d.part", chunkIndex))
	f, err := m.root.OpenFile(tmpRel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		cleanupDir := releaseWriteOnErr(false)
		m.removeStageDir(cleanupDir)
		return Status{}, false, err
	}
	bufPtr := uploadBufPool.Get().(*[]byte)
	_, copyErr := io.CopyBuffer(f, r, *bufPtr)
	uploadBufPool.Put(bufPtr)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		_ = m.root.Remove(tmpRel)
		cleanupDir := releaseWriteOnErr(false)
		m.removeStageDir(cleanupDir)
		if copyErr != nil {
			return Status{}, false, copyErr
		}
		return Status{}, false, closeErr
	}

	if renameErr := m.root.Rename(tmpRel, chunkRel); renameErr != nil {
		_ = m.root.Remove(tmpRel)
		m.mu.Lock()
		tr.activeWrites--
		cur, exists := m.transfers[fileID]
		var cleanupDir string
		if tr.cleanupPending {
			cleanupDir = tr.claimStageCleanupLocked()
		}
		if !exists || cur != tr || tr.aborted {
			m.mu.Unlock()
			m.removeStageDir(cleanupDir)
			return Status{}, false, ErrAborted
		}
		if tr.completed || tr.merging {
			st := tr.progress()
			m.mu.Unlock()
			m.removeStageDir(cleanupDir)
			return st, false, nil
		}
		m.mu.Unlock()
		m.removeStageDir(cleanupDir)
		return Status{}, false, renameErr
	}

	m.mu.Lock()
	tr.activeWrites--
	cur, exists := m.transfers[fileID]
	if !exists || cur != tr || tr.aborted {
		var cleanupDir string
		if tr.cleanupPending {
			cleanupDir = tr.claimStageCleanupLocked()
		}
		m.mu.Unlock()
		m.removeStageDir(cleanupDir)
		return Status{}, false, ErrAborted
	}
	if tr.completed || tr.merging {
		st := tr.progress()
		var cleanupDir string
		if tr.cleanupPending {
			cleanupDir = tr.claimStageCleanupLocked()
		}
		m.mu.Unlock()
		m.removeStageDir(cleanupDir)
		return st, false, nil
	}
	tr.received[chunkIndex] = struct{}{}
	tr.updatedAt = time.Now()
	completeNow := len(tr.received) == tr.totalChunks
	finalName := tr.filename
	total := tr.totalChunks
	trMtime := tr.mtime
	trHasMtime := tr.hasMtime
	if !completeNow {
		st := tr.progress()
		m.mu.Unlock()
		return st, false, nil
	}
	tr.merging = true
	m.mu.Unlock()

	if strings.EqualFold(strings.TrimSpace(collisionPolicy), "overwrite") && canOverwrite != nil {
		normRel, normErr := vault.SanitizeUploadRelPath(finalName)
		if normErr != nil || (store.Exists(normRel) && !canOverwrite(normRel)) {
			m.mu.Lock()
			tr.merging = false
			tr.aborted = true
			tr.cleanupPending = true
			tr.updatedAt = time.Now()
			cleanupDir := tr.claimStageCleanupLocked()
			m.mu.Unlock()
			m.removeStageDir(cleanupDir)
			if normErr != nil {
				return Status{}, false, vault.ErrForbidden
			}
			return Status{}, false, ErrOverwriteForbidden
		}
	}

	seq := &chunkSeqReader{
		root:     m.root,
		stageDir: stageDir,
		total:    total,
	}
	savedName, savedSize, wasSkipped, saveErr := store.SaveStreamRel(finalName, collisionPolicy, seq)
	_ = seq.Close()
	if saveErr != nil {
		m.mu.Lock()
		tr.merging = false
		aborted := tr.aborted
		var cleanupDir string
		if tr.cleanupPending {
			cleanupDir = tr.claimStageCleanupLocked()
		}
		m.mu.Unlock()
		m.removeStageDir(cleanupDir)
		if aborted {
			return Status{}, false, ErrAborted
		}
		return Status{}, false, saveErr
	}

	m.mu.Lock()
	cur, ok = m.transfers[fileID]
	if !ok || cur != tr || tr.aborted {
		tr.merging = false
		tr.cleanupPending = true
		cleanupDir := tr.claimStageCleanupLocked()
		m.mu.Unlock()
		_ = store.Delete(savedName)
		m.removeStageDir(cleanupDir)
		return Status{}, false, ErrAborted
	}
	if tr.hasMtime {
		trMtime = tr.mtime
		trHasMtime = true
	}
	tr.merging = false
	tr.completed = true
	tr.savedName = savedName
	tr.savedSize = savedSize
	tr.wasSkipped = wasSkipped
	tr.updatedAt = time.Now()
	tr.cleanupPending = true
	cleanupDir := tr.claimStageCleanupLocked()
	st := tr.progress()
	m.mu.Unlock()

	if !wasSkipped && trHasMtime {
		_ = store.SetMtime(savedName, trMtime)
	}
	m.removeStageDir(cleanupDir)
	return st, true, nil
}

// SetMtime records an mtime on a transfer if it does not already have one.
// If the transfer has already completed, it returns the saved path and whether
// the file was skipped under collision policy so the caller can apply SetMtime
// to the saved file when appropriate.
func (m *Manager) SetMtime(fileID, ownerID string, mtime time.Time) (applied bool, completedSavedName string, wasSkipped bool) {
	if !reFileID.MatchString(fileID) {
		return false, "", false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	tr, ok := m.transfers[fileID]
	if !ok || tr.ownerID != ownerID || tr.aborted {
		return false, "", false
	}
	if tr.hasMtime {
		return false, "", false
	}
	tr.mtime = mtime
	tr.hasMtime = true
	if tr.completed {
		return true, tr.savedName, tr.wasSkipped
	}
	return true, "", false
}

func (m *Manager) GetStatus(fileID, ownerID string) (Status, error) {
	if !reFileID.MatchString(fileID) {
		return Status{}, ErrInvalidFileID
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	tr, ok := m.transfers[fileID]
	if !ok {
		return Status{}, ErrNotFound
	}
	if tr.ownerID != ownerID {
		return Status{}, ErrForbidden
	}
	return tr.snapshot(), nil
}

func (m *Manager) Pause(fileID, ownerID string) (Status, error) {
	if !reFileID.MatchString(fileID) {
		return Status{}, ErrInvalidFileID
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	tr, ok := m.transfers[fileID]
	if !ok {
		return Status{}, ErrNotFound
	}
	if tr.ownerID != ownerID {
		return Status{}, ErrForbidden
	}
	if tr.aborted {
		return Status{}, ErrAborted
	}
	if !tr.completed {
		tr.paused = true
		tr.updatedAt = time.Now()
	}
	return tr.snapshot(), nil
}

func (m *Manager) Abort(fileID, ownerID string) error {
	if !reFileID.MatchString(fileID) {
		return ErrInvalidFileID
	}
	m.mu.Lock()
	tr, ok := m.transfers[fileID]
	if !ok {
		m.mu.Unlock()
		return ErrNotFound
	}
	if tr.ownerID != ownerID {
		m.mu.Unlock()
		return ErrForbidden
	}
	tr.aborted = true
	tr.cleanupPending = true
	tr.updatedAt = time.Now()
	cleanupDir := tr.claimStageCleanupLocked()
	m.mu.Unlock()

	m.removeStageDir(cleanupDir)
	return nil
}

func (m *Manager) ReapExpired(maxAge time.Duration) int {
	cutoff := time.Now().Add(-maxAge)
	var dirsToRemove []string
	removed := 0
	m.mu.Lock()
	for id, tr := range m.transfers {
		if tr.merging || tr.activeWrites > 0 {
			continue
		}
		if tr.updatedAt.Before(cutoff) {
			tr.cleanupPending = true
			if dir := tr.claimStageCleanupLocked(); dir != "" {
				dirsToRemove = append(dirsToRemove, dir)
			}
			delete(m.transfers, id)
			removed++
		}
	}
	m.mu.Unlock()

	for _, dir := range dirsToRemove {
		m.removeStageDir(dir)
	}
	return removed
}

func (t *transfer) statusString() string {
	if t.aborted {
		return "aborted"
	}
	if t.completed {
		return "completed"
	}
	if t.paused {
		return "paused"
	}
	return "uploading"
}

func (t *transfer) progress() Status {
	return Status{
		FileID:        t.fileID,
		Filename:      t.filename,
		TotalChunks:   t.totalChunks,
		ReceivedCount: len(t.received),
		Status:        t.statusString(),
		SavedName:     t.savedName,
		SavedSize:     t.savedSize,
		WasSkipped:    t.wasSkipped,
	}
}

func (t *transfer) snapshot() Status {
	chunks := make([]int, 0, len(t.received))
	for idx := range t.received {
		chunks = append(chunks, idx)
	}
	slices.Sort(chunks)
	st := t.progress()
	st.ReceivedChunks = chunks
	return st
}

func ParseChunkInt(raw string) (int, error) {
	return strconv.Atoi(raw)
}

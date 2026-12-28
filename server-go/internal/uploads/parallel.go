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
	MaxTotalChunks = 50000
	chunkBufSize   = 1 << 20 // 1 MiB pooled buffer eliminates 32 KiB syscall churn
)

var uploadBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, chunkBufSize)
		return &b
	},
}

type chunkSeqReader struct {
	root   *os.Root
	fileID string
	total  int
	idx    int
	cur    *os.File
}

func (c *chunkSeqReader) Read(p []byte) (int, error) {
	for {
		if c.cur == nil {
			if c.idx >= c.total {
				return 0, io.EOF
			}
			partRel := filepath.Join(c.fileID, fmt.Sprintf("chunk-%d.part", c.idx))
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
	ReceivedChunks []int  `json:"receivedChunks"`
	Status         string `json:"status"`
	SavedName      string `json:"savedName,omitempty"`
	SavedSize      int64  `json:"savedSize,omitempty"`
}

type transfer struct {
	fileID      string
	ownerID     string
	filename    string
	totalChunks int
	received    map[int]struct{}
	paused      bool
	aborted     bool
	merging     bool
	completed   bool
	savedName   string
	savedSize   int64
	updatedAt   time.Time
}

// Manager coordinates resumable multi-chunk uploads strictly inside <dataDir>/chunks.
type Manager struct {
	mu        sync.Mutex
	dir       string
	root      *os.Root
	transfers map[string]*transfer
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

func (m *Manager) WriteChunk(fileID, ownerID, filename string, chunkIndex, totalChunks int, r io.Reader, store *vault.Store) (Status, bool, error) {
	return m.WriteChunkWithPolicy(fileID, ownerID, filename, "auto_suffix", chunkIndex, totalChunks, r, store, nil)
}

func (m *Manager) WriteChunkWithPolicy(fileID, ownerID, filename, collisionPolicy string, chunkIndex, totalChunks int, r io.Reader, store *vault.Store, canOverwrite func(normRel string) bool) (Status, bool, error) {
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
		if err := m.root.Mkdir(fileID, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			m.mu.Unlock()
			return Status{}, false, err
		}
		tr = &transfer{
			fileID:      fileID,
			ownerID:     ownerID,
			filename:    filename,
			totalChunks: totalChunks,
			received:    make(map[int]struct{}),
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
			st := tr.snapshot()
			m.mu.Unlock()
			return st, false, nil
		}
		if tr.totalChunks != totalChunks {
			m.mu.Unlock()
			return Status{}, false, ErrInvalidChunk
		}
	}
	tr.paused = false
	tr.updatedAt = time.Now()
	m.mu.Unlock()

	chunkRel := filepath.Join(fileID, fmt.Sprintf("chunk-%d.part", chunkIndex))
	f, err := m.root.OpenFile(chunkRel, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return Status{}, false, err
	}
	bufPtr := uploadBufPool.Get().(*[]byte)
	_, copyErr := io.CopyBuffer(f, r, *bufPtr)
	uploadBufPool.Put(bufPtr)
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil {
		_ = m.root.Remove(chunkRel)
		if copyErr != nil {
			return Status{}, false, copyErr
		}
		return Status{}, false, closeErr
	}

	m.mu.Lock()
	tr, exists := m.transfers[fileID]
	if !exists || tr.aborted {
		m.mu.Unlock()
		return Status{}, false, ErrAborted
	}
	if tr.completed || tr.merging {
		st := tr.snapshot()
		m.mu.Unlock()
		return st, false, nil
	}
	tr.received[chunkIndex] = struct{}{}
	tr.updatedAt = time.Now()
	completeNow := len(tr.received) == tr.totalChunks
	finalName := tr.filename
	total := tr.totalChunks
	if completeNow {
		tr.merging = true
	}
	m.mu.Unlock()

	if !completeNow {
		return m.snapshotLocked(fileID), false, nil
	}

	if strings.EqualFold(strings.TrimSpace(collisionPolicy), "overwrite") && canOverwrite != nil {
		normRel, normErr := vault.SanitizeUploadRelPath(finalName)
		if normErr != nil || (store.Exists(normRel) && !canOverwrite(normRel)) {
			m.mu.Lock()
			if cur, ok := m.transfers[fileID]; ok {
				cur.merging = false
				cur.aborted = true
				cur.updatedAt = time.Now()
			}
			_ = m.root.RemoveAll(fileID)
			m.mu.Unlock()
			if normErr != nil {
				return Status{}, false, vault.ErrForbidden
			}
			return Status{}, false, ErrOverwriteForbidden
		}
	}

	seq := &chunkSeqReader{
		root:   m.root,
		fileID: fileID,
		total:  total,
	}
	savedName, savedSize, _, saveErr := store.SaveStreamRel(finalName, collisionPolicy, seq)
	_ = seq.Close()
	if saveErr != nil {
		m.mu.Lock()
		if cur, ok := m.transfers[fileID]; ok {
			cur.merging = false
		}
		m.mu.Unlock()
		return Status{}, false, saveErr
	}

	m.mu.Lock()
	cur, ok := m.transfers[fileID]
	if !ok || cur.aborted {
		m.mu.Unlock()
		_ = store.Delete(savedName)
		return Status{}, false, ErrAborted
	}
	cur.merging = false
	cur.completed = true
	cur.savedName = savedName
	cur.savedSize = savedSize
	cur.updatedAt = time.Now()
	_ = m.root.RemoveAll(fileID)
	st := cur.snapshot()
	m.mu.Unlock()
	return st, true, nil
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
	defer m.mu.Unlock()
	tr, ok := m.transfers[fileID]
	if !ok {
		return ErrNotFound
	}
	if tr.ownerID != ownerID {
		return ErrForbidden
	}
	tr.aborted = true
	tr.updatedAt = time.Now()
	_ = m.root.RemoveAll(fileID)
	return nil
}

func (m *Manager) ReapExpired(maxAge time.Duration) int {
	cutoff := time.Now().Add(-maxAge)
	removed := 0
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, tr := range m.transfers {
		if tr.merging {
			continue
		}
		if tr.updatedAt.Before(cutoff) {
			if !tr.completed {
				_ = m.root.RemoveAll(id)
			}
			delete(m.transfers, id)
			removed++
		}
	}
	return removed
}

func (m *Manager) snapshotLocked(fileID string) Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	if tr, ok := m.transfers[fileID]; ok {
		return tr.snapshot()
	}
	return Status{}
}

func (t *transfer) snapshot() Status {
	chunks := make([]int, 0, len(t.received))
	for idx := range t.received {
		chunks = append(chunks, idx)
	}
	slices.Sort(chunks)
	status := "uploading"
	if t.aborted {
		status = "aborted"
	} else if t.completed {
		status = "completed"
	} else if t.paused {
		status = "paused"
	}
	return Status{
		FileID:         t.fileID,
		Filename:       t.filename,
		TotalChunks:    t.totalChunks,
		ReceivedChunks: chunks,
		Status:         status,
		SavedName:      t.savedName,
		SavedSize:      t.savedSize,
	}
}

func ParseChunkInt(raw string) (int, error) {
	return strconv.Atoi(raw)
}

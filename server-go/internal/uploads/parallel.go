package uploads

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/vault"
)

const (
	MaxTotalChunks = 50000
)

var (
	ErrInvalidFileID = errors.New("invalid fileId")
	ErrInvalidChunk  = errors.New("invalid chunk metadata")
	ErrNotFound      = errors.New("transfer not found")
	ErrForbidden     = errors.New("transfer belongs to another device")
	ErrAborted       = errors.New("upload was cancelled")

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
		if tr.ownerID != "" && tr.ownerID != ownerID {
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
	_, copyErr := io.Copy(f, r)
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

	pr, pw := io.Pipe()
	errCh := make(chan error, 1)
	go func() {
		defer pw.Close()
		for i := 0; i < total; i++ {
			partRel := filepath.Join(fileID, fmt.Sprintf("chunk-%d.part", i))
			cf, err := m.root.Open(partRel)
			if err != nil {
				_ = pw.CloseWithError(err)
				errCh <- err
				return
			}
			_, err = io.Copy(pw, cf)
			_ = cf.Close()
			if err != nil {
				_ = pw.CloseWithError(err)
				errCh <- err
				return
			}
		}
		errCh <- nil
	}()

	savedName, savedSize, _, saveErr := store.SaveStreamRel(finalName, "auto_suffix", pr)
	_ = pr.Close()
	pipeErr := <-errCh
	if saveErr != nil || pipeErr != nil {
		m.mu.Lock()
		if cur, ok := m.transfers[fileID]; ok {
			cur.merging = false
		}
		m.mu.Unlock()
		if saveErr != nil {
			return Status{}, false, saveErr
		}
		return Status{}, false, pipeErr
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
	if tr.ownerID != "" && tr.ownerID != ownerID {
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
	if tr.ownerID != "" && tr.ownerID != ownerID {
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
	if tr.ownerID != "" && tr.ownerID != ownerID {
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
	sort.Ints(chunks)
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

package directpipe

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"sync"
	"time"
)

const (
	PipeTTL            = 5 * time.Minute
	ConnectWait        = 60 * time.Second
	DownloadFinishWait = 60 * time.Second
	StreamBufSize      = 1 << 20
	MaxActivePipes     = 128
	MaxPipesPerSender  = 16
)

var pipeBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, StreamBufSize)
		return &b
	},
}

// GetStreamBuf borrows a 1 MiB transfer buffer from the pool.
func GetStreamBuf() *[]byte {
	return pipeBufPool.Get().(*[]byte)
}

// PutStreamBuf returns a borrowed 1 MiB transfer buffer to the pool.
func PutStreamBuf(b *[]byte) {
	if b != nil && len(*b) == StreamBufSize {
		pipeBufPool.Put(b)
	}
}

var (
	ErrNotFound      = errors.New("direct pipe not found")
	ErrForbidden     = errors.New("not authorized for this direct pipe")
	ErrDeclined      = errors.New("receiver declined direct transfer")
	ErrCanceled      = errors.New("direct transfer canceled")
	ErrTimeout       = errors.New("receiver did not accept in time")
	ErrBusy          = errors.New("direct pipe stream already started")
	ErrTooManyPipes  = errors.New("too many active direct pipes")
	ErrAborted       = errors.New("direct pipe stream aborted")
	ErrInvalidOffset = errors.New("Invalid startOffset: must be >= 0 and < size")
)

// DownloadResult carries final receiver-measured delivery metrics or any terminal download error.
type DownloadResult struct {
	Transferred int64
	Total       int64
	SpeedBps    float64
	Err         error
}

type Offer struct {
	PipeID       string `json:"pipeId"`
	SenderID     string `json:"senderId"`
	SenderName   string `json:"senderName"`
	TargetID     string `json:"targetId"`
	Filename     string `json:"filename"`
	RelativePath string `json:"relativePath,omitempty"`
	Size         int64  `json:"size"`
	StartOffset  int64  `json:"startOffset,omitempty"`
	ContentType  string `json:"contentType"`
	ExpiresAt    int64  `json:"expiresAt"`
	BatchID      string `json:"batchId,omitempty"`
	FileID       string `json:"fileId,omitempty"`
	BatchIndex   int    `json:"batchIndex,omitempty"`
	BatchTotal   int    `json:"batchTotal,omitempty"`
}

type Pipe struct {
	Offer
	pr            *io.PipeReader
	pw            *io.PipeWriter
	receiverReady chan struct{}
	readyOnce     sync.Once
	cancelCh      chan struct{}
	cancelOnce    sync.Once
	dlDone        chan struct{}
	dlDoneOnce    sync.Once
	dlResult      DownloadResult
	mu            sync.Mutex
	uploadStarted bool
	dlStarted     bool
	declined      bool
	cancelErr     error
	done          bool
	createdAt     time.Time
}

func (p *Pipe) getCancelErr() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cancelErr != nil {
		return p.cancelErr
	}
	return ErrDeclined
}

// DownloadStarted reports whether the receiver has opened the download stream.
func (p *Pipe) DownloadStarted() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.dlStarted
}

// FinishDownload records the final download outcome and unblocks any uploader waiting in WaitDownload.
func (p *Pipe) FinishDownload(res DownloadResult) {
	p.dlDoneOnce.Do(func() {
		p.dlResult = res
		close(p.dlDone)
	})
}

// WaitDownload waits until the receiver download stream settles, ctx is canceled, or timeout expires.
func (p *Pipe) WaitDownload(ctx context.Context, timeout time.Duration) (DownloadResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if timeout <= 0 {
		timeout = DownloadFinishWait
	}
	select {
	case <-p.dlDone:
		return p.dlResult, nil
	default:
	}

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-p.dlDone:
		return p.dlResult, nil
	case <-ctx.Done():
		_ = p.pr.CloseWithError(ctx.Err())
		return DownloadResult{}, ctx.Err()
	case <-timer.C:
		_ = p.pr.CloseWithError(ErrTimeout)
		p.FinishDownload(DownloadResult{Err: ErrTimeout})
		return DownloadResult{}, ErrTimeout
	}
}

// Manager coordinates zero-disk in-memory live pass-through streams between two peers.
type Manager struct {
	mu    sync.Mutex
	pipes map[string]*Pipe
}

func New() *Manager {
	return &Manager{
		pipes: make(map[string]*Pipe),
	}
}

func (m *Manager) Create(senderID, senderName, targetID, filename, contentType string, size int64, batch ...BatchMeta) (Offer, error) {
	now := time.Now()
	if filename == "" {
		filename = "transfer.bin"
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	if size < 0 {
		size = 0
	}
	var startOffset int64
	if len(batch) > 0 {
		startOffset = batch[0].StartOffset
	}
	if startOffset < 0 || (startOffset > 0 && (size <= 0 || startOffset >= size)) {
		return Offer{}, ErrInvalidOffset
	}

	m.mu.Lock()
	var stale []*Pipe
	if len(m.pipes) >= MaxActivePipes || m.countSenderLocked(senderID) >= MaxPipesPerSender {
		stale = m.pruneExpiredLocked(now)
	}
	if len(m.pipes) >= MaxActivePipes || m.countSenderLocked(senderID) >= MaxPipesPerSender {
		m.mu.Unlock()
		closeStalePipes(stale)
		return Offer{}, ErrTooManyPipes
	}

	b := make([]byte, 12)
	_, _ = rand.Read(b)
	id := "dp_" + hex.EncodeToString(b)
	pr, pw := io.Pipe()
	offer := Offer{
		PipeID:      id,
		SenderID:    senderID,
		SenderName:  senderName,
		TargetID:    targetID,
		Filename:    filename,
		Size:        size,
		StartOffset: startOffset,
		ContentType: contentType,
		ExpiresAt:   now.Add(PipeTTL).UnixMilli(),
	}
	if len(batch) > 0 {
		offer.BatchID = batch[0].ID
		offer.FileID = batch[0].FileID
		offer.RelativePath = batch[0].RelativePath
		offer.BatchIndex = batch[0].Index
		offer.BatchTotal = batch[0].Total
	}
	p := &Pipe{
		Offer:         offer,
		pr:            pr,
		pw:            pw,
		receiverReady: make(chan struct{}),
		cancelCh:      make(chan struct{}),
		dlDone:        make(chan struct{}),
		createdAt:     now,
	}
	m.pipes[id] = p
	m.mu.Unlock()
	closeStalePipes(stale)
	return p.Offer, nil
}

func (m *Manager) countSenderLocked(senderID string) int {
	count := 0
	for _, p := range m.pipes {
		if p.SenderID == senderID {
			count++
		}
	}
	return count
}

// BatchMeta links multiple sequential Direct Drop live relay files into one batch
// and optionally carries a validated byte start offset for resumable transfers.
type BatchMeta struct {
	ID           string
	FileID       string
	RelativePath string
	Index        int
	Total        int
	StartOffset  int64
}

func (m *Manager) Get(pipeID string) (*Pipe, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.pipes[pipeID]
	return p, ok
}

// Cancel tears down a direct pipe on behalf of the sender or target, closing both pipe ends.
func (m *Manager) Cancel(pipeID, callerID, reason string) (Offer, error) {
	m.mu.Lock()
	p, ok := m.pipes[pipeID]
	if !ok {
		m.mu.Unlock()
		return Offer{}, ErrNotFound
	}
	if callerID == "" || (callerID != p.TargetID && (p.SenderID == "" || callerID != p.SenderID)) {
		m.mu.Unlock()
		return Offer{}, ErrForbidden
	}
	delete(m.pipes, pipeID)
	m.mu.Unlock()

	closeErr := ErrCanceled
	if reason == "declined" {
		closeErr = ErrDeclined
	}

	p.mu.Lock()
	p.declined = true
	if p.cancelErr == nil {
		p.cancelErr = closeErr
	}
	p.mu.Unlock()
	p.cancelOnce.Do(func() { close(p.cancelCh) })
	p.FinishDownload(DownloadResult{Err: closeErr})
	_ = p.pr.CloseWithError(closeErr)
	_ = p.pw.CloseWithError(closeErr)
	return p.Offer, nil
}

// BeginDownload registers the authorized target as the stream reader and unblocks the sender.
func (m *Manager) BeginDownload(pipeID, callerID string) (Offer, io.ReadCloser, error) {
	p, ok := m.Get(pipeID)
	if !ok {
		return Offer{}, nil, ErrNotFound
	}
	p.mu.Lock()
	if p.declined {
		err := p.cancelErr
		if err == nil {
			err = ErrDeclined
		}
		p.mu.Unlock()
		return Offer{}, nil, err
	}
	if p.TargetID == "" || callerID == "" || callerID != p.TargetID {
		p.mu.Unlock()
		return Offer{}, nil, ErrForbidden
	}
	if p.dlStarted {
		p.mu.Unlock()
		return Offer{}, nil, ErrBusy
	}
	p.dlStarted = true
	p.mu.Unlock()
	p.readyOnce.Do(func() { close(p.receiverReady) })
	return p.Offer, &closingReader{pipe: p, mgr: m}, nil
}

// StreamUpload waits for the receiver to accept/open download and copies src straight into the pipe.
// Canceling ctx tears down the pipe immediately and closes both ends without waiting for ConnectWait.
func (m *Manager) StreamUpload(ctx context.Context, pipeID, callerID string, src io.Reader) (int64, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	p, ok := m.Get(pipeID)
	if !ok {
		return 0, ErrNotFound
	}
	p.mu.Lock()
	if p.declined {
		err := p.cancelErr
		if err == nil {
			err = ErrDeclined
		}
		p.mu.Unlock()
		return 0, err
	}
	if p.SenderID == "" || callerID == "" || callerID != p.SenderID {
		p.mu.Unlock()
		return 0, ErrForbidden
	}
	if p.uploadStarted {
		p.mu.Unlock()
		return 0, ErrBusy
	}
	p.uploadStarted = true
	p.mu.Unlock()

	timer := time.NewTimer(ConnectWait)
	defer timer.Stop()
	select {
	case <-p.receiverReady:
	case <-p.cancelCh:
		return 0, p.getCancelErr()
	case <-ctx.Done():
		_, _ = m.Cancel(pipeID, callerID, "sender_canceled")
		return 0, ctx.Err()
	case <-timer.C:
		m.remove(pipeID)
		p.mu.Lock()
		p.declined = true
		if p.cancelErr == nil {
			p.cancelErr = ErrTimeout
		}
		p.mu.Unlock()
		p.cancelOnce.Do(func() { close(p.cancelCh) })
		_ = p.pw.CloseWithError(ErrTimeout)
		_ = p.pr.CloseWithError(ErrTimeout)
		return 0, ErrTimeout
	}

	stopAfter := context.AfterFunc(ctx, func() {
		_, _ = m.Cancel(pipeID, callerID, "sender_canceled")
		_ = p.pw.CloseWithError(ctx.Err())
		_ = p.pr.CloseWithError(ctx.Err())
	})
	defer stopAfter()

	bufPtr := GetStreamBuf()
	n, err := io.CopyBuffer(p.pw, src, *bufPtr)
	PutStreamBuf(bufPtr)
	if err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		_ = p.pw.CloseWithError(err)
		_ = p.pr.CloseWithError(err)
	} else {
		_ = p.pw.Close()
	}
	p.mu.Lock()
	p.done = true
	p.mu.Unlock()
	m.remove(pipeID)
	return n, err
}

func (m *Manager) remove(pipeID string) {
	m.mu.Lock()
	delete(m.pipes, pipeID)
	m.mu.Unlock()
}

func (m *Manager) PruneExpired() int {
	now := time.Now()
	m.mu.Lock()
	stale := m.pruneExpiredLocked(now)
	m.mu.Unlock()
	closeStalePipes(stale)
	return len(stale)
}

func (m *Manager) pruneExpiredLocked(now time.Time) []*Pipe {
	var stale []*Pipe
	for id, p := range m.pipes {
		p.mu.Lock()
		active := p.uploadStarted && p.dlStarted && !p.done
		p.mu.Unlock()
		if !active && now.Sub(p.createdAt) > PipeTTL {
			stale = append(stale, p)
			delete(m.pipes, id)
		}
	}
	return stale
}

func closeStalePipes(stale []*Pipe) {
	for _, p := range stale {
		p.cancelOnce.Do(func() { close(p.cancelCh) })
		p.FinishDownload(DownloadResult{Err: ErrTimeout})
		_ = p.pr.CloseWithError(ErrTimeout)
		_ = p.pw.CloseWithError(ErrTimeout)
	}
}

type closingReader struct {
	pipe *Pipe
	mgr  *Manager
}

func (c *closingReader) Read(p []byte) (int, error) {
	return c.pipe.pr.Read(p)
}

func (c *closingReader) Close() error {
	c.mgr.remove(c.pipe.PipeID)
	err := c.pipe.pr.Close()
	c.pipe.FinishDownload(DownloadResult{Err: ErrAborted})
	return err
}

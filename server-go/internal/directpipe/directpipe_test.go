package directpipe

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestStreamUploadCancelsImmediatelyOnContextDone(t *testing.T) {
	mgr := New()
	offer, err := mgr.Create("alice", "Alice", "bob", "video.mp4", "video/mp4", 1024)
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := mgr.StreamUpload(ctx, offer.PipeID, "alice", bytes.NewReader(make([]byte, 1024)))
		done <- err
	}()

	time.Sleep(20 * time.Millisecond)
	started := time.Now()
	cancel()

	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if time.Since(started) > time.Second {
			t.Fatalf("StreamUpload took too long to unwind after cancel: %v", time.Since(started))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StreamUpload did not return promptly after ctx cancel")
	}

	if _, ok := mgr.Get(offer.PipeID); ok {
		t.Fatal("expected pipe to be removed after context cancellation")
	}
	if _, _, err := mgr.BeginDownload(offer.PipeID, "bob"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after cancel, got %v", err)
	}
}

func TestStreamUploadCancelsMidStreamOnContextDone(t *testing.T) {
	mgr := New()
	offer, err := mgr.Create("alice", "Alice", "bob", "stream.bin", "application/octet-stream", 10*1024*1024)
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	// Blocking reader that never finishes until closed/canceled.
	pr, pw := io.Pipe()
	defer pw.Close()

	upDone := make(chan error, 1)
	go func() {
		_, err := mgr.StreamUpload(ctx, offer.PipeID, "alice", pr)
		upDone <- err
	}()

	_, dlReader, err := mgr.BeginDownload(offer.PipeID, "bob")
	if err != nil {
		t.Fatalf("BeginDownload failed: %v", err)
	}
	defer dlReader.Close()

	// Write one chunk so transfer is actively streaming.
	go func() {
		_, _ = pw.Write([]byte("hello-chunk"))
	}()
	buf := make([]byte, 11)
	if _, err := io.ReadFull(dlReader, buf); err != nil {
		t.Fatalf("ReadFull failed: %v", err)
	}

	// Cancel sender context mid-stream; both reader and uploader must unblock immediately.
	cancel()
	_ = pw.CloseWithError(context.Canceled)

	dlErrCh := make(chan error, 1)
	go func() {
		_, rErr := dlReader.Read(make([]byte, 16))
		dlErrCh <- rErr
	}()

	select {
	case err := <-upDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected upload context.Canceled, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("mid-stream StreamUpload did not unblock on ctx cancel")
	}

	select {
	case err := <-dlErrCh:
		if err == nil {
			t.Fatal("expected download reader error after sender cancel")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("download reader did not unblock after sender cancel")
	}

	if _, ok := mgr.Get(offer.PipeID); ok {
		t.Fatal("expected pipe to be removed after mid-stream cancel")
	}
}

func TestCancelAuthorizesSenderAndTargetAndRejectsOthers(t *testing.T) {
	mgr := New()
	offer, err := mgr.Create("alice", "Alice", "bob", "doc.pdf", "application/pdf", 512)
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	if _, err := mgr.Cancel(offer.PipeID, "eve", "canceled"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for eve, got %v", err)
	}
	if _, err := mgr.Cancel(offer.PipeID, "", "canceled"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for empty callerID, got %v", err)
	}

	got, err := mgr.Cancel(offer.PipeID, "alice", "sender_canceled")
	if err != nil {
		t.Fatalf("expected alice to cancel own pipe, got %v", err)
	}
	if got.PipeID != offer.PipeID {
		t.Fatalf("unexpected offer pipeId: %s", got.PipeID)
	}
	if _, ok := mgr.Get(offer.PipeID); ok {
		t.Fatal("expected pipe to be removed after Cancel")
	}
}

func TestCreateEnforcesPerSenderAndGlobalCaps(t *testing.T) {
	m := New()

	// Single sender can create up to MaxPipesPerSender pipes.
	var alicePipes []string
	for i := 0; i < MaxPipesPerSender; i++ {
		offer, err := m.Create("alice", "Alice", "bob", fmt.Sprintf("f%d.bin", i), "", 10)
		if err != nil {
			t.Fatalf("expected offer %d to succeed, got %v", i, err)
		}
		alicePipes = append(alicePipes, offer.PipeID)
	}
	if _, err := m.Create("alice", "Alice", "bob", "overflow.bin", "", 10); !errors.Is(err, ErrTooManyPipes) {
		t.Fatalf("expected ErrTooManyPipes for per-sender overflow, got %v", err)
	}

	// Declining one pipe frees capacity for Alice.
	if _, err := m.Cancel(alicePipes[0], "bob", "declined"); err != nil {
		t.Fatalf("decline failed: %v", err)
	}
	if _, err := m.Create("alice", "Alice", "bob", "replacement.bin", "", 10); err != nil {
		t.Fatalf("expected replacement offer after decline to succeed, got %v", err)
	}

	// Fill remaining global capacity across other senders.
	remaining := MaxActivePipes - MaxPipesPerSender
	var otherPipe string
	for i := 0; i < remaining; i++ {
		sender := fmt.Sprintf("sender-%d", i/MaxPipesPerSender)
		offer, err := m.Create(sender, sender, "bob", "g.bin", "", 10)
		if err != nil {
			t.Fatalf("expected global offer %d to succeed, got %v", i, err)
		}
		otherPipe = offer.PipeID
	}

	// Fresh sender is blocked by the global cap.
	if _, err := m.Create("fresh-sender", "Fresh", "bob", "blocked.bin", "", 10); !errors.Is(err, ErrTooManyPipes) {
		t.Fatalf("expected ErrTooManyPipes at global cap, got %v", err)
	}

	// Declining a pipe frees global capacity.
	if _, err := m.Cancel(otherPipe, "bob", "declined"); err != nil {
		t.Fatalf("decline failed: %v", err)
	}
	if _, err := m.Create("fresh-sender", "Fresh", "bob", "allowed.bin", "", 10); err != nil {
		t.Fatalf("expected fresh sender to succeed after decline, got %v", err)
	}
}

func TestCreatePrunesExpiredInactivePipesOnCapPressure(t *testing.T) {
	m := New()

	var firstID string
	for i := 0; i < MaxPipesPerSender; i++ {
		offer, err := m.Create("alice", "Alice", "bob", "stale.bin", "", 10)
		if err != nil {
			t.Fatalf("create %d failed: %v", i, err)
		}
		if i == 0 {
			firstID = offer.PipeID
		}
	}

	// Backdate the first pipe past PipeTTL so it is eligible for pruning.
	m.mu.Lock()
	m.pipes[firstID].createdAt = time.Now().Add(-(PipeTTL + time.Second))
	m.mu.Unlock()

	offer, err := m.Create("alice", "Alice", "bob", "new.bin", "", 10)
	if err != nil {
		t.Fatalf("expected create to prune expired pipe and succeed, got %v", err)
	}
	if offer.PipeID == "" {
		t.Fatal("expected valid pipe ID")
	}
	if _, ok := m.Get(firstID); ok {
		t.Fatal("expected expired pipe to be removed from manager")
	}
}

func TestCreateDoesNotPruneActiveInProgressPipes(t *testing.T) {
	m := New()

	for i := 0; i < MaxPipesPerSender; i++ {
		offer, err := m.Create("alice", "Alice", "bob", "active.bin", "", 10)
		if err != nil {
			t.Fatalf("create %d failed: %v", i, err)
		}
		m.mu.Lock()
		p := m.pipes[offer.PipeID]
		p.mu.Lock()
		p.uploadStarted = true
		p.dlStarted = true
		p.createdAt = time.Now().Add(-(PipeTTL + time.Minute))
		p.mu.Unlock()
		m.mu.Unlock()
	}

	if _, err := m.Create("alice", "Alice", "bob", "overflow.bin", "", 10); !errors.Is(err, ErrTooManyPipes) {
		t.Fatalf("expected ErrTooManyPipes when all expired pipes are actively streaming, got %v", err)
	}
}

func TestCreateConcurrentCapSafety(t *testing.T) {
	m := New()
	var succeeded atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < MaxPipesPerSender*4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := m.Create("alice", "Alice", "bob", "race.bin", "", 10); err == nil {
				succeeded.Add(1)
			}
		}()
	}
	wg.Wait()
	if got := succeeded.Load(); got != MaxPipesPerSender {
		t.Fatalf("expected exactly %d concurrent offers to succeed, got %d", MaxPipesPerSender, got)
	}
}

func TestWaitDownloadTimesOutWhenReceiverStalls(t *testing.T) {
	m := New()
	offer, err := m.Create("alice", "Alice", "bob", "stalled.bin", "application/octet-stream", 16)
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	pipe, ok := m.Get(offer.PipeID)
	if !ok {
		t.Fatal("expected pipe to exist")
	}
	_, rc, err := m.BeginDownload(offer.PipeID, "bob")
	if err != nil {
		t.Fatalf("BeginDownload failed: %v", err)
	}
	defer rc.Close()

	_, waitErr := pipe.WaitDownload(context.Background(), 50*time.Millisecond)
	if !errors.Is(waitErr, ErrTimeout) {
		t.Fatalf("expected ErrTimeout, got %v", waitErr)
	}
}

func TestCreateValidatesStartOffset(t *testing.T) {
	m := New()

	invalid := []struct {
		name   string
		size   int64
		offset int64
	}{
		{"negative", 100, -1},
		{"equal to size", 100, 100},
		{"greater than size", 100, 150},
		{"positive on zero size", 0, 1},
	}
	for _, tc := range invalid {
		if _, err := m.Create("alice", "Alice", "bob", "a.bin", "", tc.size, BatchMeta{StartOffset: tc.offset}); !errors.Is(err, ErrInvalidOffset) {
			t.Fatalf("%s: expected ErrInvalidOffset, got %v", tc.name, err)
		}
	}

	// Valid zero-size with zero offset
	zeroOffer, err := m.Create("alice", "Alice", "bob", "empty.bin", "", 0, BatchMeta{StartOffset: 0})
	if err != nil {
		t.Fatalf("zero-size offset 0 should succeed, got %v", err)
	}
	if zeroOffer.StartOffset != 0 {
		t.Fatalf("expected StartOffset 0, got %d", zeroOffer.StartOffset)
	}

	// Valid resumed offset
	resumed, err := m.Create("alice", "Alice", "bob", "clip.mp4", "video/mp4", 1000, BatchMeta{StartOffset: 500})
	if err != nil {
		t.Fatalf("valid resumed offer failed: %v", err)
	}
	if resumed.StartOffset != 500 {
		t.Fatalf("expected StartOffset 500, got %d", resumed.StartOffset)
	}
}

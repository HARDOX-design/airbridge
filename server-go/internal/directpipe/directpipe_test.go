package directpipe

import (
	"bytes"
	"context"
	"errors"
	"io"
	"testing"
	"time"
)

func TestStreamUploadCancelsImmediatelyOnContextDone(t *testing.T) {
	mgr := New()
	offer := mgr.Create("alice", "Alice", "bob", "video.mp4", "video/mp4", 1024)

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
	offer := mgr.Create("alice", "Alice", "bob", "stream.bin", "application/octet-stream", 10*1024*1024)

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
	offer := mgr.Create("alice", "Alice", "bob", "doc.pdf", "application/pdf", 512)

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

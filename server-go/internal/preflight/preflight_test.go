package preflight

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCreateSessionHostFastPathAndPeerReview(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "existing.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := New(Options{})

	// Loopback host fast-paths even when requireReceiveReview is true and a collision exists.
	hostRes, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "existing.txt", Name: "existing.txt", Size: 5}},
		Sender:               "HostMac",
		Requester:            Requester{DeviceID: "host-1", ClientIP: "127.0.0.1", IsHost: true},
		DestinationDir:       dir,
		RequireReceiveReview: true,
	})
	if pfErr != nil {
		t.Fatalf("unexpected error for host preflight: %v", pfErr)
	}
	if hostRes.Status != "approved" || hostRes.TransferToken == "" || hostRes.CollisionCount != 1 {
		t.Fatalf("expected host fast-path approved with collisionCount=1, got %+v", hostRes)
	}

	// Non-host peer without requireReceiveReview and no collisions fast-paths to approved.
	peerFast, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "fresh.txt", Name: "fresh.txt", Size: 10}},
		Sender:               "PeerPhone",
		Requester:            Requester{DeviceID: "peer-1", ClientIP: "192.168.1.20", IsHost: false},
		DestinationDir:       dir,
		RequireReceiveReview: false,
	})
	if pfErr != nil {
		t.Fatalf("unexpected error for non-colliding peer preflight: %v", pfErr)
	}
	if peerFast.Status != "approved" || peerFast.TransferToken == "" {
		t.Fatalf("expected approved fast-path for peer without review/collision, got %+v", peerFast)
	}

	// Non-host peer with requireReceiveReview=true pauses in pending even with zero collisions.
	peerPending, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "fresh.txt", Name: "fresh.txt", Size: 10}},
		Sender:               "PeerPhone",
		Requester:            Requester{DeviceID: "peer-1", ClientIP: "192.168.1.20", IsHost: false},
		DestinationDir:       dir,
		RequireReceiveReview: true,
	})
	if pfErr != nil {
		t.Fatalf("unexpected error for peer review preflight: %v", pfErr)
	}
	if peerPending.Status != "pending" || peerPending.TransferToken != "" || peerPending.ReviewPayload == nil {
		t.Fatalf("expected pending session with review payload, got %+v", peerPending)
	}
	if !peerPending.ReviewPayload.RequireReceiveReview || peerPending.ReviewPayload.Sender != "PeerPhone" {
		t.Fatalf("unexpected review payload: %+v", peerPending.ReviewPayload)
	}

	// Non-host peer with requireReceiveReview=false still pauses when collision exists.
	peerCollision, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "existing.txt", Name: "existing.txt", Size: 5}},
		Sender:               "PeerPhone",
		Requester:            Requester{DeviceID: "peer-1", ClientIP: "192.168.1.20", IsHost: false},
		DestinationDir:       dir,
		RequireReceiveReview: false,
	})
	if pfErr != nil {
		t.Fatalf("unexpected error for colliding peer preflight: %v", pfErr)
	}
	if peerCollision.Status != "pending" || peerCollision.CollisionCount != 1 {
		t.Fatalf("expected pending on collision, got %+v", peerCollision)
	}
	if len(peerCollision.Files) != 1 || !peerCollision.Files[0].HasCollision {
		t.Fatalf("expected hasCollision=true, got %+v", peerCollision.Files)
	}
}

func TestPreviewResolveLongPollAndTokenVerification(t *testing.T) {
	dir := t.TempDir()
	altDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "report.pdf"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := New(Options{PendingTimeout: 10 * time.Second, ApprovedTTL: 5 * time.Minute})
	peerA := Requester{DeviceID: "dev-a", ClientIP: "10.0.0.10", IsHost: false}
	peerB := Requester{DeviceID: "dev-b", ClientIP: "10.0.0.11", IsHost: false}

	created, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "report.pdf", Name: "report.pdf", Size: 100}},
		Sender:               "Alice",
		Requester:            peerA,
		DestinationDir:       dir,
		RequireReceiveReview: true,
	})
	if pfErr != nil || created.Status != "pending" {
		t.Fatalf("expected pending session, got %+v (err=%v)", created, pfErr)
	}

	// Another client device cannot poll this session.
	if _, err := mgr.GetSessionStatus(context.Background(), created.SessionID, peerB, 0); err == nil || err.Status != http.StatusForbidden || err.Code != ErrCodeSessionForbidden {
		t.Fatalf("expected 403 PREFLIGHT_SESSION_FORBIDDEN for other client, got %v", err)
	}

	// Host previews rename -> collision count drops from 1 to 0.
	prevRename, pfErr := mgr.PreviewSession(created.SessionID, "", map[string]string{"report.pdf": "report-v2.pdf"}, dir, altDir)
	if pfErr != nil {
		t.Fatalf("preview with rename failed: %v", pfErr)
	}
	if prevRename.CollisionCount != 0 || prevRename.Files[0].HasCollision {
		t.Fatalf("expected 0 collisions after rename, got %+v", prevRename)
	}

	// Host previews alternate destination -> collision count drops from 1 to 0.
	prevDest, pfErr := mgr.PreviewSession(created.SessionID, altDir, nil, dir, altDir)
	if pfErr != nil {
		t.Fatalf("preview with destination override failed: %v", pfErr)
	}
	if prevDest.CollisionCount != 0 {
		t.Fatalf("expected 0 collisions in altDir, got %+v", prevDest)
	}

	// Start long-poll in background and resolve concurrently.
	statusCh := make(chan StatusResult, 1)
	go func() {
		st, err := mgr.GetSessionStatus(context.Background(), created.SessionID, peerA, 5000)
		if err != nil {
			t.Errorf("long-poll failed: %v", err)
			return
		}
		statusCh <- st
	}()

	time.Sleep(30 * time.Millisecond)
	resolved, pfErr := mgr.ResolveSession(
		created.SessionID,
		true,
		altDir,
		map[string]string{"report.pdf": "final-report.pdf"},
		map[string]string{"report.pdf": "replace"},
		dir,
		altDir,
	)
	if pfErr != nil {
		t.Fatalf("resolve failed: %v", pfErr)
	}
	if resolved.Status != "approved" || resolved.TransferToken == "" {
		t.Fatalf("expected approved resolve result, got %+v", resolved)
	}

	select {
	case st := <-statusCh:
		if st.Status != "approved" || st.TransferToken != resolved.TransferToken {
			t.Fatalf("long-poll returned unexpected status: %+v", st)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("long-poll did not wake up after host decision")
	}

	// Missing token fails when required.
	if _, err := mgr.VerifyTransferToken("", peerA, true); err == nil || err.Status != http.StatusForbidden || err.Code != ErrCodeApprovalRequired {
		t.Fatalf("expected 403 PREFLIGHT_APPROVAL_REQUIRED, got %v", err)
	}
	// Wrong client cannot use peerA's token.
	if _, err := mgr.VerifyTransferToken(resolved.TransferToken, peerB, true); err == nil || err.Status != http.StatusForbidden || err.Code != ErrCodeTokenForbidden {
		t.Fatalf("expected 403 PREFLIGHT_TOKEN_FORBIDDEN, got %v", err)
	}
	// Valid token returns approved session and resolves rename + conflict action + destination.
	approved, err := mgr.VerifyTransferToken(resolved.TransferToken, peerA, true)
	if err != nil || approved == nil {
		t.Fatalf("expected valid token verification, got err=%v", err)
	}
	wantDir := altDir
	if resolvedAlt, err := filepath.EvalSymlinks(altDir); err == nil && resolvedAlt != "" {
		wantDir = resolvedAlt
	}
	res, pfErr := mgr.ReserveUploadSlot(approved.SessionID, "report.pdf", "auto_suffix", 100)
	if pfErr != nil || res == nil {
		t.Fatalf("expected upload slot reservation to succeed, got err=%v", pfErr)
	}
	if res.Target.DestinationDir != wantDir || res.Target.RelativePath != "final-report.pdf" || res.Target.Policy != "overwrite" {
		t.Fatalf("unexpected resolved upload target: %+v", res.Target)
	}
}

func TestExpiryDeclineAndBoundedSessions(t *testing.T) {
	dir := t.TempDir()
	var nowUnixMs atomic.Int64
	nowUnixMs.Store(time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli())

	mgr := New(Options{
		PendingTimeout: 100 * time.Millisecond,
		ApprovedTTL:    200 * time.Millisecond,
		MaxSessions:    3,
		Now:            func() time.Time { return time.UnixMilli(nowUnixMs.Load()) },
	})
	peer := Requester{DeviceID: "dev-1", ClientIP: "10.0.0.5", IsHost: false}

	// 1. Session expires after PendingTimeout.
	expSess, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "a.txt", Name: "a.txt", Size: 1}},
		Requester:            peer,
		DestinationDir:       dir,
		RequireReceiveReview: true,
	})
	if pfErr != nil {
		t.Fatal(pfErr)
	}
	nowUnixMs.Add(150)
	st, pfErr := mgr.GetSessionStatus(context.Background(), expSess.SessionID, peer, 0)
	if pfErr != nil || st.Status != "expired" || st.ErrorCode != ErrCodeTransferTimedOut {
		t.Fatalf("expected expired status, got %+v (err=%v)", st, pfErr)
	}
	if _, err := mgr.ResolveSession(expSess.SessionID, true, "", nil, nil); err == nil || err.Status != http.StatusGone {
		t.Fatalf("expected 410 Gone when resolving expired session, got %v", err)
	}

	// 2. Declined session returns declined.
	decSess, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "b.txt", Name: "b.txt", Size: 1}},
		Requester:            peer,
		DestinationDir:       dir,
		RequireReceiveReview: true,
	})
	if pfErr != nil {
		t.Fatal(pfErr)
	}
	if _, err := mgr.ResolveSession(decSess.SessionID, false, "", nil, nil); err != nil {
		t.Fatalf("decline failed: %v", err)
	}
	decSt, pfErr := mgr.GetSessionStatus(context.Background(), decSess.SessionID, peer, 0)
	if pfErr != nil || decSt.Status != "declined" || decSt.ErrorCode != ErrCodeTransferDeclined {
		t.Fatalf("expected declined status, got %+v (err=%v)", decSt, pfErr)
	}

	// 3. Approved token expires after ApprovedTTL.
	appSess, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "c.txt", Name: "c.txt", Size: 1}},
		Requester:            peer,
		DestinationDir:       dir,
		RequireReceiveReview: false,
	})
	if pfErr != nil || appSess.TransferToken == "" {
		t.Fatalf("expected approved session with token, got %+v (err=%v)", appSess, pfErr)
	}
	nowUnixMs.Add(250)
	if _, err := mgr.VerifyTransferToken(appSess.TransferToken, peer, true); err == nil || err.Status != http.StatusGone || err.Code != ErrCodeTokenExpired {
		t.Fatalf("expected 410 PREFLIGHT_TOKEN_EXPIRED, got %v", err)
	}

	// 4. Bounded session capacity evicts oldest sessions.
	for i := 0; i < 6; i++ {
		if _, err := mgr.CreateSession(CreateParams{
			Files:                []ManifestFile{{RelativePath: "d.txt", Name: "d.txt", Size: 1}},
			Requester:            peer,
			DestinationDir:       dir,
			RequireReceiveReview: true,
		}); err != nil {
			t.Fatalf("create session %d failed: %v", i, err)
		}
	}
	mgr.mu.Lock()
	count := len(mgr.sessionsByID)
	mgr.mu.Unlock()
	if count > 3 {
		t.Fatalf("expected sessions bounded to maxSessions=3, got %d", count)
	}
}

func TestManifestSlotEnforcementAndTokenExhaustion(t *testing.T) {
	dir := t.TempDir()
	mgr := New(Options{})
	peer := Requester{DeviceID: "peer-1", ClientIP: "10.0.0.2", IsHost: false}

	created, pfErr := mgr.CreateSession(CreateParams{
		Files: []ManifestFile{
			{RelativePath: "docs/a.txt", Name: "a.txt", Size: 10},
			{RelativePath: "dup.txt", Name: "dup.txt", Size: 5},
			{RelativePath: "dup.txt", Name: "dup.txt", Size: 12},
		},
		Sender:               "Peer1",
		Requester:            peer,
		DestinationDir:       dir,
		RequireReceiveReview: true,
	})
	if pfErr != nil || created.Status != "pending" {
		t.Fatalf("expected pending session, got %+v (err=%v)", created, pfErr)
	}
	resolved, pfErr := mgr.ResolveSession(created.SessionID, true, "", nil, nil, dir)
	if pfErr != nil || resolved.TransferToken == "" {
		t.Fatalf("resolve failed: %+v (err=%v)", resolved, pfErr)
	}

	approved, pfErr := mgr.VerifyTransferToken(resolved.TransferToken, peer, true)
	if pfErr != nil {
		t.Fatalf("verify token failed: %v", pfErr)
	}
	if approved.FileCount != 3 || approved.TotalBytes != 27 || len(approved.Files) != 3 {
		t.Fatalf("expected ApprovedSession manifest metadata (3 files, 27 bytes), got %+v", approved)
	}

	// Unapproved file path is rejected with 403.
	if _, err := mgr.ReserveUploadSlot(approved.SessionID, "evil.sh", "auto_suffix", 4); err == nil || err.Status != http.StatusForbidden || err.Code != ErrCodeFileNotApproved {
		t.Fatalf("expected 403 PREFLIGHT_FILE_NOT_APPROVED for unapproved path, got %v", err)
	}

	// Declared part size exceeding slot limit is rejected with 413 without consuming the slot.
	if _, err := mgr.ReserveUploadSlot(approved.SessionID, "docs/a.txt", "auto_suffix", 11); err == nil || err.Status != http.StatusRequestEntityTooLarge || err.Code != ErrCodeSizeExceeded {
		t.Fatalf("expected 413 PREFLIGHT_SIZE_EXCEEDED for oversized part header, got %v", err)
	}

	// Streaming body exceeding declared size aborts immediately with 413; releasing restores slot.
	resA, pfErr := mgr.ReserveUploadSlot(approved.SessionID, "docs/a.txt", "auto_suffix", -1)
	if pfErr != nil {
		t.Fatalf("reserve docs/a.txt failed: %v", pfErr)
	}
	br := mgr.WrapBudgetReader(resA, bytes.NewReader([]byte("0123456789X")))
	_, readErr := io.ReadAll(br)
	var sizeErr *Error
	if !errors.As(readErr, &sizeErr) || sizeErr.Status != http.StatusRequestEntityTooLarge || sizeErr.Code != ErrCodeSizeExceeded {
		t.Fatalf("expected 413 PREFLIGHT_SIZE_EXCEEDED from budget reader, got %v", readErr)
	}
	mgr.ReleaseUploadSlot(resA)

	// Retrying docs/a.txt within declared size succeeds.
	resA, pfErr = mgr.ReserveUploadSlot(approved.SessionID, "docs/a.txt", "auto_suffix", -1)
	if pfErr != nil {
		t.Fatalf("re-reserve docs/a.txt after release failed: %v", pfErr)
	}
	dataA, readErr := io.ReadAll(mgr.WrapBudgetReader(resA, bytes.NewReader([]byte("0123456789"))))
	if readErr != nil || len(dataA) != 10 {
		t.Fatalf("expected 10 bytes read, got %d (err=%v)", len(dataA), readErr)
	}
	if err := mgr.CompleteUploadSlot(resA, int64(len(dataA))); err != nil {
		t.Fatalf("complete docs/a.txt failed: %v", err)
	}

	// Duplicate path with different sizes (5 and 12): upload 5-byte file first, then 12-byte file.
	resDup1, pfErr := mgr.ReserveUploadSlot(approved.SessionID, "dup.txt", "auto_suffix", -1)
	if pfErr != nil {
		t.Fatalf("reserve dup.txt #1 failed: %v", pfErr)
	}
	if _, err := io.ReadAll(mgr.WrapBudgetReader(resDup1, bytes.NewReader([]byte("12345")))); err != nil {
		t.Fatalf("read dup.txt #1 failed: %v", err)
	}
	if err := mgr.CompleteUploadSlot(resDup1, 5); err != nil {
		t.Fatalf("complete dup.txt #1 failed: %v", err)
	}

	resDup2, pfErr := mgr.ReserveUploadSlot(approved.SessionID, "dup.txt", "auto_suffix", -1)
	if pfErr != nil {
		t.Fatalf("reserve dup.txt #2 failed: %v", pfErr)
	}
	if _, err := io.ReadAll(mgr.WrapBudgetReader(resDup2, bytes.NewReader([]byte("123456789012")))); err != nil {
		t.Fatalf("read dup.txt #2 (12 bytes) failed: %v", err)
	}
	if err := mgr.CompleteUploadSlot(resDup2, 12); err != nil {
		t.Fatalf("complete dup.txt #2 failed: %v", err)
	}

	// All 3 slots completed -> token is now exhausted/invalidated (403).
	if _, err := mgr.VerifyTransferToken(resolved.TransferToken, peer, true); err == nil || err.Status != http.StatusForbidden {
		t.Fatalf("expected 403 after token exhaustion, got %v", err)
	}
}

func TestParallelUploadSlotBindingAndChunkBudgets(t *testing.T) {
	dir := t.TempDir()
	mgr := New(Options{})
	peer := Requester{DeviceID: "peer-par", ClientIP: "10.0.0.3", IsHost: false}

	created, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "video.mp4", Name: "video.mp4", Size: 10}},
		Sender:               "PeerPar",
		Requester:            peer,
		DestinationDir:       dir,
		RequireReceiveReview: false,
	})
	if pfErr != nil || created.TransferToken == "" {
		t.Fatalf("create session failed: %+v (err=%v)", created, pfErr)
	}

	// First chunk binds fileId to the single slot.
	res0, pfErr := mgr.ReserveParallelUploadSlot(created.SessionID, "file_vid_1", "video.mp4", "auto_suffix", -1)
	if pfErr != nil {
		t.Fatalf("reserve parallel chunk 0 failed: %v", pfErr)
	}
	// A different fileId cannot claim the same single slot concurrently.
	if _, err := mgr.ReserveParallelUploadSlot(created.SessionID, "file_vid_2", "video.mp4", "auto_suffix", -1); err == nil || err.Status != http.StatusForbidden {
		t.Fatalf("expected 403 for second fileId competing for single slot, got %v", err)
	}
	// Mismatched filename on same fileId is rejected with 403.
	if _, err := mgr.ReserveParallelUploadSlot(created.SessionID, "file_vid_1", "other.mp4", "auto_suffix", -1); err == nil || err.Status != http.StatusForbidden {
		t.Fatalf("expected 403 for mismatched filename on bound fileId, got %v", err)
	}

	// Chunk 0 writes 6 bytes.
	r0, rb0 := mgr.WrapChunkBudgetReader(res0, 0, bytes.NewReader([]byte("123456")))
	if _, err := io.ReadAll(r0); err != nil {
		rb0()
		t.Fatalf("chunk 0 read failed: %v", err)
	}

	// Chunk 1 tries to write 5 bytes (6+5 = 11 > 10) -> 413.
	res1, pfErr := mgr.ReserveParallelUploadSlot(created.SessionID, "file_vid_1", "video.mp4", "auto_suffix", -1)
	if pfErr != nil {
		t.Fatalf("reserve parallel chunk 1 failed: %v", pfErr)
	}
	r1, rb1 := mgr.WrapChunkBudgetReader(res1, 1, bytes.NewReader([]byte("78901")))
	_, err1 := io.ReadAll(r1)
	rb1()
	var sizeErr *Error
	if !errors.As(err1, &sizeErr) || sizeErr.Status != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 on cumulative chunk overflow, got %v", err1)
	}

	// Valid chunk 1 writes 4 bytes (6+4 = 10) and completes the slot -> token exhausted.
	r1ok, rb1ok := mgr.WrapChunkBudgetReader(res1, 1, bytes.NewReader([]byte("7890")))
	if _, err := io.ReadAll(r1ok); err != nil {
		rb1ok()
		t.Fatalf("valid chunk 1 read failed: %v", err)
	}
	if err := mgr.CompleteUploadSlot(res1, 10); err != nil {
		t.Fatalf("complete parallel slot failed: %v", err)
	}
	if _, err := mgr.VerifyTransferToken(created.TransferToken, peer, true); err == nil || err.Status != http.StatusForbidden {
		t.Fatalf("expected 403 after parallel upload exhausted token, got %v", err)
	}
}

func TestConcurrentSlotReservationRaceSafety(t *testing.T) {
	dir := t.TempDir()
	mgr := New(Options{})
	peer := Requester{DeviceID: "peer-race", ClientIP: "10.0.0.4", IsHost: false}

	created, pfErr := mgr.CreateSession(CreateParams{
		Files:                []ManifestFile{{RelativePath: "once.txt", Name: "once.txt", Size: 16}},
		Sender:               "PeerRace",
		Requester:            peer,
		DestinationDir:       dir,
		RequireReceiveReview: false,
	})
	if pfErr != nil {
		t.Fatal(pfErr)
	}

	const workers = 12
	var wg sync.WaitGroup
	var wins atomic.Int32
	var rejects atomic.Int32
	start := make(chan struct{})

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			res, err := mgr.ReserveUploadSlot(created.SessionID, "once.txt", "auto_suffix", 4)
			if err == nil && res != nil {
				wins.Add(1)
			} else if err != nil && err.Status == http.StatusForbidden {
				rejects.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()

	if wins.Load() != 1 || rejects.Load() != workers-1 {
		t.Fatalf("expected strictly 1 reservation win and %d rejections, got wins=%d rejects=%d", workers-1, wins.Load(), rejects.Load())
	}
}

func TestReservationHelperEdgeCases(t *testing.T) {
	t.Run("invalid paths and missing fileId precedence", func(t *testing.T) {
		dir := t.TempDir()
		mgr := New(Options{})
		peer := Requester{DeviceID: "peer-invalid", ClientIP: "10.0.0.5", IsHost: false}

		created, pfErr := mgr.CreateSession(CreateParams{
			Files:                []ManifestFile{{RelativePath: "ok.txt", Name: "ok.txt", Size: 10}},
			Sender:               "PeerInvalid",
			Requester:            peer,
			DestinationDir:       dir,
			RequireReceiveReview: false,
		})
		if pfErr != nil {
			t.Fatalf("create session failed: %v", pfErr)
		}

		for _, badPath := range []string{"", "../escape.txt", "a/../b.txt"} {
			if _, err := mgr.ReserveUploadSlot(created.SessionID, badPath, "auto_suffix", 4); err == nil || err.Status != http.StatusForbidden || err.Code != ErrCodeFileNotApproved {
				t.Fatalf("ReserveUploadSlot(%q): expected 403 %s, got %v", badPath, ErrCodeFileNotApproved, err)
			}
			if _, err := mgr.ReserveParallelUploadSlot(created.SessionID, "file_bad", badPath, "auto_suffix", 4); err == nil || err.Status != http.StatusForbidden || err.Code != ErrCodeFileNotApproved {
				t.Fatalf("ReserveParallelUploadSlot(%q): expected 403 %s, got %v", badPath, ErrCodeFileNotApproved, err)
			}
		}

		// Missing fileId must be validated before path normalization.
		if _, err := mgr.ReserveParallelUploadSlot(created.SessionID, "   ", "../escape.txt", "auto_suffix", 4); err == nil || err.Status != http.StatusBadRequest || err.Code != ErrCodeInvalidManifestEntry {
			t.Fatalf("expected 400 %s for missing fileId with invalid path, got %v", ErrCodeInvalidManifestEntry, err)
		}
	})

	t.Run("parallel chunk size overflow on new and bound slots", func(t *testing.T) {
		dir := t.TempDir()
		mgr := New(Options{})
		peer := Requester{DeviceID: "peer-overflow", ClientIP: "10.0.0.6", IsHost: false}

		created, pfErr := mgr.CreateSession(CreateParams{
			Files:                []ManifestFile{{RelativePath: "clip.bin", Name: "clip.bin", Size: 10}},
			Sender:               "PeerOverflow",
			Requester:            peer,
			DestinationDir:       dir,
			RequireReceiveReview: false,
		})
		if pfErr != nil {
			t.Fatalf("create session failed: %v", pfErr)
		}

		// Oversized declared chunk on a new parallel slot returns 413 without binding or consuming the slot.
		if _, err := mgr.ReserveParallelUploadSlot(created.SessionID, "file_clip", "clip.bin", "auto_suffix", 11); err == nil || err.Status != http.StatusRequestEntityTooLarge || err.Code != ErrCodeSizeExceeded {
			t.Fatalf("expected 413 %s for oversized new parallel slot chunk, got %v", ErrCodeSizeExceeded, err)
		}

		// Slot remains available for a valid initial chunk reservation.
		res0, pfErr := mgr.ReserveParallelUploadSlot(created.SessionID, "file_clip", "clip.bin", "auto_suffix", 6)
		if pfErr != nil {
			t.Fatalf("reserve valid initial parallel chunk failed: %v", pfErr)
		}
		if res0.MaxFileBytes != 10 || res0.Target.RelativePath != "clip.bin" {
			t.Fatalf("unexpected reservation metadata: %+v", res0)
		}

		// Write 6 bytes on chunk 0 so writtenBytes == 6.
		r0, rb0 := mgr.WrapChunkBudgetReader(res0, 0, bytes.NewReader([]byte("123456")))
		if _, err := io.ReadAll(r0); err != nil {
			rb0()
			t.Fatalf("chunk 0 read failed: %v", err)
		}

		// Oversized declared chunk on bound parallel slot (6 + 5 > 10) returns 413.
		if _, err := mgr.ReserveParallelUploadSlot(created.SessionID, "file_clip", "clip.bin", "auto_suffix", 5); err == nil || err.Status != http.StatusRequestEntityTooLarge || err.Code != ErrCodeSizeExceeded {
			t.Fatalf("expected 413 %s for oversized bound parallel slot chunk, got %v", ErrCodeSizeExceeded, err)
		}

		// Exact remaining declared chunk (6 + 4 == 10) succeeds on the bound slot.
		res1, pfErr := mgr.ReserveParallelUploadSlot(created.SessionID, "file_clip", "clip.bin", "auto_suffix", 4)
		if pfErr != nil {
			t.Fatalf("reserve exact remaining bound parallel chunk failed: %v", pfErr)
		}
		if res1.SlotID != res0.SlotID {
			t.Fatalf("expected bound slot reuse (%d), got %d", res0.SlotID, res1.SlotID)
		}
	})

	t.Run("zero-byte parts for single-stream and parallel slots", func(t *testing.T) {
		dir := t.TempDir()
		mgr := New(Options{})
		peer := Requester{DeviceID: "peer-zero", ClientIP: "10.0.0.7", IsHost: false}

		created, pfErr := mgr.CreateSession(CreateParams{
			Files: []ManifestFile{
				{RelativePath: "empty.txt", Name: "empty.txt", Size: 0},
				{RelativePath: "par-empty.txt", Name: "par-empty.txt", Size: 0},
			},
			Sender:               "PeerZero",
			Requester:            peer,
			DestinationDir:       dir,
			RequireReceiveReview: false,
		})
		if pfErr != nil {
			t.Fatalf("create session failed: %v", pfErr)
		}

		// Single-stream 0-byte part succeeds.
		resSingle, pfErr := mgr.ReserveUploadSlot(created.SessionID, "empty.txt", "auto_suffix", 0)
		if pfErr != nil {
			t.Fatalf("ReserveUploadSlot zero-byte part failed: %v", pfErr)
		}
		if resSingle.MaxFileBytes != 0 {
			t.Fatalf("expected MaxFileBytes=0, got %d", resSingle.MaxFileBytes)
		}
		if err := mgr.CompleteUploadSlot(resSingle, 0); err != nil {
			t.Fatalf("CompleteUploadSlot zero-byte file failed: %v", err)
		}

		// Parallel 0-byte part succeeds on both new and bound slots.
		resPar0, pfErr := mgr.ReserveParallelUploadSlot(created.SessionID, "file_zero", "par-empty.txt", "auto_suffix", 0)
		if pfErr != nil {
			t.Fatalf("ReserveParallelUploadSlot zero-byte new slot failed: %v", pfErr)
		}
		resPar1, pfErr := mgr.ReserveParallelUploadSlot(created.SessionID, "file_zero", "par-empty.txt", "auto_suffix", 0)
		if pfErr != nil {
			t.Fatalf("ReserveParallelUploadSlot zero-byte bound slot failed: %v", pfErr)
		}
		if resPar1.SlotID != resPar0.SlotID {
			t.Fatalf("expected bound slot reuse (%d), got %d", resPar0.SlotID, resPar1.SlotID)
		}
		// Non-zero chunk on a 0-byte bound slot is still rejected with 413.
		if _, err := mgr.ReserveParallelUploadSlot(created.SessionID, "file_zero", "par-empty.txt", "auto_suffix", 1); err == nil || err.Status != http.StatusRequestEntityTooLarge || err.Code != ErrCodeSizeExceeded {
			t.Fatalf("expected 413 %s for non-zero chunk on 0-byte bound slot, got %v", ErrCodeSizeExceeded, err)
		}
		if err := mgr.CompleteUploadSlot(resPar1, 0); err != nil {
			t.Fatalf("CompleteUploadSlot zero-byte parallel file failed: %v", err)
		}
	})
}

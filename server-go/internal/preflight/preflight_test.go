package preflight

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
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
	target := ResolveApprovedUploadFile(approved, "report.pdf", "auto_suffix")
	if target.DestinationDir != wantDir || target.RelativePath != "final-report.pdf" || target.Policy != "overwrite" {
		t.Fatalf("unexpected resolved upload target: %+v", target)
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

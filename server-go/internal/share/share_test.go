package share

import (
	"testing"
)

func TestStoreBundleReceiveFilterAndPersistence(t *testing.T) {
	st := New()

	// 1. Multi-file bundle creation with deduplication.
	bundle, err := st.CreateFromOptions(CreateOptions{
		Mode: "send",
		Items: []LinkItem{
			{RelPath: "a.txt", Name: "a.txt", Size: 10},
			{RelPath: "b.txt", Name: "b.txt", Size: 20},
			{RelPath: "a.txt", Name: "a.txt", Size: 10}, // duplicate
			{RelPath: "c.txt", Name: "c.txt", Size: 30},
		},
		PIN:        "4242",
		RequirePIN: true,
		AutoAccept: true,
	})
	if err != nil {
		t.Fatalf("create bundle failed: %v", err)
	}
	if !bundle.IsBundle || len(bundle.Items()) != 3 || bundle.Size != 60 {
		t.Fatalf("unexpected bundle: isBundle=%v items=%d size=%d", bundle.IsBundle, len(bundle.Items()), bundle.Size)
	}
	if bundle.FileCount == nil || *bundle.FileCount != 3 {
		t.Fatalf("expected fileCount=3, got %v", bundle.FileCount)
	}

	// 2. Single file send link.
	single, err := st.CreateFromOptions(CreateOptions{
		Mode:       "send",
		Items:      []LinkItem{{RelPath: "docs/spec.pdf", Name: "spec.pdf", Size: 100}},
		AutoAccept: true,
	})
	if err != nil {
		t.Fatalf("create single failed: %v", err)
	}
	if single.IsBundle {
		t.Fatal("single link should not be a bundle")
	}

	// 3. Receive link with quota=1 (singleUse).
	recv, err := st.CreateFromOptions(CreateOptions{
		Mode:       "receive",
		SingleUse:  true,
		AutoAccept: false,
	})
	if err != nil {
		t.Fatalf("create receive failed: %v", err)
	}
	if recv.Mode != "receive" || recv.DropFolder == "" || recv.IsBundle || len(recv.Items()) != 0 {
		t.Fatalf("unexpected receive link: %+v", recv)
	}

	// 4. ListFiltered by mode and path.
	if got := st.ListFiltered("receive", ""); len(got) != 1 || got[0].ID != recv.ID {
		t.Fatalf("expected 1 receive link, got %+v", got)
	}
	if got := st.ListFiltered("send", ""); len(got) != 2 {
		t.Fatalf("expected 2 send links, got %d", len(got))
	}
	if got := st.ListFiltered("", "docs/spec.pdf"); len(got) != 1 || got[0].ID != single.ID {
		t.Fatalf("expected 1 path-matched link, got %+v", got)
	}

	// 5. ConsumeDownloadWithRange/FinishDownloadWithLease and ConsumeUpload + exhaustion.
	_, lease, err := st.ConsumeDownloadWithRange(bundle.Token, "192.168.1.50", nil)
	if err != nil {
		t.Fatalf("consume download failed: %v", err)
	}
	if res, ok := st.FinishDownloadWithLease(lease, true, true); !ok || !res.DownloadCompleted {
		t.Fatalf("finish download failed: ok=%v res=%+v", ok, res)
	}
	if _, err := st.ConsumeUpload(recv.Token); err != nil {
		t.Fatalf("consume upload failed: %v", err)
	}
	if _, err := st.ConsumeUpload(recv.Token); err != ErrExhausted {
		t.Fatalf("expected ErrExhausted on 2nd single-use upload, got %v", err)
	}

	// 6. Snapshot and Restore into fresh store.
	snap := st.Snapshot()
	restored := New()
	restored.Restore(snap)

	if _, err := restored.VerifyPIN(bundle.Token, "0000"); err != ErrBadPIN {
		t.Fatalf("expected ErrBadPIN for wrong PIN after restore, got %v", err)
	}
	rb, err := restored.VerifyPIN(bundle.Token, "4242")
	if err != nil {
		t.Fatalf("expected valid PIN after restore, got %v", err)
	}
	if !rb.IsBundle || len(rb.Items()) != 3 || rb.DownloadCount != 1 {
		t.Fatalf("restored bundle mismatch: %+v items=%d", rb, len(rb.Items()))
	}
	rr, ok := restored.GetLinkByToken(recv.Token)
	if !ok || rr.Mode != "receive" || rr.DropFolder != recv.DropFolder || rr.UploadCount != 1 {
		t.Fatalf("restored receive link mismatch: ok=%v link=%+v", ok, rr)
	}
}

func TestApprovalFlowAndSSECleanup(t *testing.T) {
	st := New()
	link, err := st.CreateFromOptions(CreateOptions{
		Mode:       "send",
		Items:      []LinkItem{{RelPath: "f1.txt", Name: "f1.txt", Size: 5}, {RelPath: "f2.txt", Name: "f2.txt", Size: 5}},
		AutoAccept: false,
	})
	if err != nil {
		t.Fatal(err)
	}

	idx1 := 1
	guestReq, _, err := st.CreateAccessRequestWithPolicyAndPath(link.Token, "192.168.1.50", "iPhone", "download", &idx1, "", "f2.txt (5 B)", nil, false)
	if err != nil || guestReq.Status != "pending" || guestReq.ApprovalToken != "" {
		t.Fatalf("expected pending request, got %+v err=%v", guestReq, err)
	}

	// Approve request.
	ownerReq, _, err := st.DecideAccessRequest(link.ID, guestReq.RequestID, "accept")
	if err != nil || ownerReq.Status != "approved" {
		t.Fatalf("expected approved decision, got %+v err=%v", ownerReq, err)
	}
	polled, err := st.GetAccessRequestStatus(link.Token, guestReq.RequestID, "192.168.1.50")
	if err != nil || polled.Status != "approved" || polled.ApprovalToken == "" {
		t.Fatalf("expected approvalToken after accept, got %+v err=%v", polled, err)
	}

	// Token valid for matching IP + action + itemIndex=1, rejected for mismatched values.
	if !st.VerifyApprovalTokenWithPath(polled.ApprovalToken, link.ID, "192.168.1.50", "download", &idx1, "") {
		t.Fatal("expected approval token to verify for matching scope")
	}
	idx0 := 0
	if st.VerifyApprovalTokenWithPath(polled.ApprovalToken, link.ID, "192.168.1.50", "download", &idx0, "") {
		t.Fatal("expected approval token to reject wrong itemIndex")
	}
	if st.VerifyApprovalTokenWithPath(polled.ApprovalToken, link.ID, "192.168.1.99", "download", &idx1, "") {
		t.Fatal("expected approval token to reject wrong IP")
	}
	if st.VerifyApprovalTokenWithPath(polled.ApprovalToken, link.ID, "192.168.1.50", "upload", &idx1, "") {
		t.Fatal("expected approval token to reject wrong action")
	}

	// SSE subscribe, notify, close, and cleanup.
	ch, unsub, err := st.SubscribeSSE(link.ID, "192.168.1.50")
	if err != nil {
		t.Fatal(err)
	}
	if st.ActiveSSECount() != 1 {
		t.Fatalf("expected 1 active SSE subscriber, got %d", st.ActiveSSECount())
	}
	st.NotifySSE(link.ID, map[string]any{"status": "updated"}, false)
	ev := <-ch
	if ev.Payload["status"] != "updated" || ev.Close {
		t.Fatalf("unexpected SSE event: %+v", ev)
	}
	unsub()
	if st.ActiveSSECount() != 0 {
		t.Fatalf("expected 0 active SSE subscribers after unsub, got %d", st.ActiveSSECount())
	}
}

func TestUpdateWithMetaClearMaxDownloads(t *testing.T) {
	st := New()
	link, err := st.CreateFromOptions(CreateOptions{
		Mode:         "send",
		Items:        []LinkItem{{RelPath: "cap.txt", Name: "cap.txt", Size: 12}},
		MaxDownloads: 5,
		AutoAccept:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if link.MaxDownloads != 5 || link.SingleUse {
		t.Fatalf("expected initial maxDownloads=5 singleUse=false, got %+v", link)
	}

	// Omitting MaxDownloads with SingleUse=false leaves limits > 1 untouched.
	falseVal := false
	resKeep, ok := st.UpdateWithMeta(link.ID, UpdateParams{
		SingleUse: &falseVal,
	})
	if !ok || resKeep.Link.MaxDownloads != 5 || resKeep.MaxDownloadsChanged {
		t.Fatalf("expected maxDownloads=5 unchanged when omitted, got %+v", resKeep)
	}

	// Explicit ClearMaxDownloads resets limits > 1 to 0 (unlimited).
	resClear, ok := st.UpdateWithMeta(link.ID, UpdateParams{
		ClearMaxDownloads: true,
		SingleUse:         &falseVal,
	})
	if !ok || resClear.Link.MaxDownloads != 0 || resClear.Link.SingleUse || !resClear.MaxDownloadsChanged {
		t.Fatalf("expected maxDownloads=0 singleUse=false MaxDownloadsChanged=true, got %+v", resClear)
	}

	// Setting a new limit > 1 and clearing via explicit 0 also resets to 0.
	three := 3
	resThree, ok := st.UpdateWithMeta(link.ID, UpdateParams{MaxDownloads: &three})
	if !ok || resThree.Link.MaxDownloads != 3 {
		t.Fatalf("expected maxDownloads=3, got %+v", resThree)
	}
	zero := 0
	resZero, ok := st.UpdateWithMeta(link.ID, UpdateParams{
		MaxDownloads: &zero,
		SingleUse:    &falseVal,
	})
	if !ok || resZero.Link.MaxDownloads != 0 || resZero.Link.SingleUse || !resZero.MaxDownloadsChanged {
		t.Fatalf("expected maxDownloads=0 after explicit 0, got %+v", resZero)
	}

	// SingleUse=true -> 1, then SingleUse=false with omitted MaxDownloads -> 0.
	trueVal := true
	resSingle, ok := st.UpdateWithMeta(link.ID, UpdateParams{SingleUse: &trueVal})
	if !ok || resSingle.Link.MaxDownloads != 1 || !resSingle.Link.SingleUse {
		t.Fatalf("expected maxDownloads=1 singleUse=true, got %+v", resSingle)
	}
	resSingleOff, ok := st.UpdateWithMeta(link.ID, UpdateParams{SingleUse: &falseVal})
	if !ok || resSingleOff.Link.MaxDownloads != 0 || resSingleOff.Link.SingleUse {
		t.Fatalf("expected maxDownloads=0 singleUse=false, got %+v", resSingleOff)
	}
}

package share

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestRangeGrantCoalescingAndInFlightLifecycle(t *testing.T) {
	g := newRangeGrant(1_000_000, 100)

	// Reserve tail probe [90, 99] and head [0, 49] concurrently (non-overlapping).
	if ok, reason := g.ReserveInFlight(1, 90, 99, DefaultMaxCommittedRanges, DefaultMaxInFlightRanges); !ok || reason != rangeReasonNone {
		t.Fatalf("reserve tail failed: ok=%v reason=%s", ok, reason)
	}
	if ok, reason := g.ReserveInFlight(2, 0, 49, DefaultMaxCommittedRanges, DefaultMaxInFlightRanges); !ok || reason != rangeReasonNone {
		t.Fatalf("reserve head failed: ok=%v reason=%s", ok, reason)
	}

	// Overlapping in-flight range must fail with overlap.
	if ok, reason := g.ReserveInFlight(3, 40, 60, DefaultMaxCommittedRanges, DefaultMaxInFlightRanges); ok || reason != rangeReasonOverlap {
		t.Fatalf("expected overlap against in-flight, got ok=%v reason=%s", ok, reason)
	}

	// Abort head reservation (release) and retry it without overlap error.
	if !g.ReleaseInFlight(2) {
		t.Fatal("expected ReleaseInFlight(2) to return true")
	}
	if ok, reason := g.ReserveInFlight(4, 0, 49, DefaultMaxCommittedRanges, DefaultMaxInFlightRanges); !ok || reason != rangeReasonNone {
		t.Fatalf("retry after release failed: ok=%v reason=%s", ok, reason)
	}

	// Commit tail and head; file is still missing [50, 89].
	if ok, reason := g.CommitInFlight(1, DefaultMaxCommittedRanges); !ok || reason != rangeReasonNone {
		t.Fatalf("commit tail failed: ok=%v reason=%s", ok, reason)
	}
	if ok, reason := g.CommitInFlight(4, DefaultMaxCommittedRanges); !ok || reason != rangeReasonNone {
		t.Fatalf("commit head failed: ok=%v reason=%s", ok, reason)
	}
	if g.IsFullFileCovered() {
		t.Fatal("expected IsFullFileCovered=false before middle gap is filled")
	}
	if len(g.committedRanges) != 2 {
		t.Fatalf("expected 2 disjoint intervals, got %v", g.committedRanges)
	}

	// Bridge the gap [50, 89] -> should coalesce into a single [0, 99] interval.
	if ok, reason := g.ReserveInFlight(5, 50, 89, DefaultMaxCommittedRanges, DefaultMaxInFlightRanges); !ok || reason != rangeReasonNone {
		t.Fatalf("reserve middle failed: ok=%v reason=%s", ok, reason)
	}
	if ok, reason := g.CommitInFlight(5, DefaultMaxCommittedRanges); !ok || reason != rangeReasonNone {
		t.Fatalf("commit middle failed: ok=%v reason=%s", ok, reason)
	}
	if !g.IsFullFileCovered() {
		t.Fatalf("expected IsFullFileCovered=true, committed=%v inFlight=%v", g.committedRanges, g.inFlight)
	}
	if len(g.committedRanges) != 1 || g.committedRanges[0] != (rangeInterval{0, 99}) {
		t.Fatalf("expected single coalesced [0,99], got %v", g.committedRanges)
	}
}

func TestRangeGrantCaps(t *testing.T) {
	g := newRangeGrant(1_000_000, 100000)

	// In-flight cap.
	for i := uint64(1); i <= 4; i++ {
		start := int64(i * 10)
		if ok, _ := g.ReserveInFlight(i, start, start+1, 10, 4); !ok {
			t.Fatalf("expected reserve %d to succeed", i)
		}
	}
	if ok, reason := g.ReserveInFlight(5, 100, 101, 10, 4); ok || reason != rangeReasonInFlightLimit {
		t.Fatalf("expected inflight_limit, got ok=%v reason=%s", ok, reason)
	}

	// Release all and test committed disjoint cap.
	for i := uint64(1); i <= 4; i++ {
		g.ReleaseInFlight(i)
	}
	for i := uint64(1); i <= 3; i++ {
		start := int64(i * 10)
		if ok, _ := g.ReserveInFlight(100+i, start, start+1, 3, 10); !ok {
			t.Fatalf("reserve committed %d failed", i)
		}
		if ok, _ := g.CommitInFlight(100+i, 3); !ok {
			t.Fatalf("commit %d failed", i)
		}
	}
	// Disjoint 4th interval must be rejected with committed_limit.
	if ok, reason := g.ReserveInFlight(200, 90, 91, 3, 10); ok || reason != rangeReasonCommittedLimit {
		t.Fatalf("expected committed_limit, got ok=%v reason=%s", ok, reason)
	}
	// Adjacent interval that coalesces with [10, 11] must still be allowed.
	if ok, reason := g.ReserveInFlight(201, 12, 13, 3, 10); !ok || reason != rangeReasonNone {
		t.Fatalf("expected adjacent range to succeed at committed cap, got ok=%v reason=%s", ok, reason)
	}
}

func TestStoreRangeLeaseExpiryRefundAndConcurrency(t *testing.T) {
	st := New()
	now := time.UnixMilli(1_700_000_000_000)
	st.nowFunc = func() time.Time { return now }

	link, err := st.CreateFromOptions(CreateOptions{
		Mode:       "send",
		Items:      []LinkItem{{RelPath: "ephemeral.bin", Name: "ephemeral.bin", Size: 100}},
		SingleUse:  true,
		Ephemeral:  true,
		AutoAccept: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Client 1 fetches first half and finishes cleanly, then disappears.
	_, h1, err := st.ConsumeDownloadWithRange(link.Token, "10.0.0.1", &ByteRange{Start: 0, End: 49, FileSize: 100})
	if err != nil {
		t.Fatalf("chunk 1 consume failed: %v", err)
	}
	res1, ok := st.FinishDownloadWithLease(h1, true, false)
	if !ok {
		t.Fatal("finish chunk 1 failed")
	}
	if res1.DownloadCompleted || res1.CompletedExhausted || !res1.HasActiveLeases {
		t.Fatalf("unexpected mid-transfer state: %+v", res1)
	}
	if st.ShouldPurgeOnFinish(link.ID) {
		t.Fatal("must not purge ephemeral link while range lease is incomplete")
	}

	// Another client is blocked while Client 1's lease is active.
	if _, _, err := st.ConsumeDownloadWithRange(link.Token, "10.0.0.2", &ByteRange{Start: 0, End: 49, FileSize: 100}); err != ErrExhausted {
		t.Fatalf("expected ErrExhausted for 2nd client while lease active, got %v", err)
	}

	// Advance clock past ShareDownloadLeaseTTL: lease expires and refunds DownloadCount!
	now = now.Add(ShareDownloadLeaseTTL + time.Second)
	if pruned := st.PruneExpiredLeases(); pruned != 1 {
		t.Fatalf("expected 1 pruned expired lease, got %d", pruned)
	}
	afterExpiry, ok := st.GetByID(link.ID)
	if !ok {
		t.Fatal("link disappeared")
	}
	if afterExpiry.DownloadCount != 0 || afterExpiry.CompletedDownloads != 0 {
		t.Fatalf("expected refunded DownloadCount=0 CompletedDownloads=0, got %+v", afterExpiry)
	}
	if st.ShouldPurgeOnFinish(link.ID) {
		t.Fatal("must not purge ephemeral link after uncompleted lease expiry")
	}

	// Client 2 can now download the file in full.
	_, h2, err := st.ConsumeDownloadWithRange(link.Token, "10.0.0.2", nil)
	if err != nil {
		t.Fatalf("client 2 full download after refund failed: %v", err)
	}
	res2, ok := st.FinishDownloadWithLease(h2, true, true)
	if !ok || !res2.DownloadCompleted || !res2.CompletedExhausted || res2.HasActiveLeases {
		t.Fatalf("expected completed exhausted after client 2 full download, got %+v", res2)
	}
	if !st.ShouldPurgeOnFinish(link.ID) {
		t.Fatal("expected ShouldPurgeOnFinish=true after full completion")
	}

	// Concurrency guardrail: maxDownloads=2 under 16 concurrent goroutines must allow at most 2.
	multi, err := st.CreateFromOptions(CreateOptions{
		Mode:         "send",
		Items:        []LinkItem{{RelPath: "multi.bin", Name: "multi.bin", Size: 100}},
		MaxDownloads: 2,
		AutoAccept:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	allowed := 0
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ip := fmt.Sprintf("10.1.0.%d", idx+1)
			if _, _, cErr := st.ConsumeDownloadWithRange(multi.Token, ip, &ByteRange{Start: 0, End: 9, FileSize: 100}); cErr == nil {
				mu.Lock()
				allowed++
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()
	if allowed != 2 {
		t.Fatalf("expected exactly 2 concurrent recipients allowed for maxDownloads=2, got %d", allowed)
	}
}

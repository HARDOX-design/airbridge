package ratelimit

import (
	"bytes"
	"context"
	"io"
	"testing"
	"time"
)

func TestUnlimitedPassThrough(t *testing.T) {
	rl := New(0)
	if rl.Rate() != 0 {
		t.Fatalf("expected rate 0, got %d", rl.Rate())
	}
	src := bytes.NewReader([]byte("hello world"))
	if rl.WrapReader(context.Background(), src) != src {
		t.Fatal("expected WrapReader to return original reader when unlimited")
	}
	var dst bytes.Buffer
	if rl.WrapWriter(context.Background(), &dst) != &dst {
		t.Fatal("expected WrapWriter to return original writer when unlimited")
	}
}

func TestThrottledTransferAndContextCancel(t *testing.T) {
	// 64 KiB/s -> burst is 16 KiB; transferring 32 KiB should take >= ~200ms.
	rl := New(64 * 1024)
	payload := bytes.Repeat([]byte("a"), 32*1024)
	var out bytes.Buffer
	start := time.Now()
	if _, err := io.Copy(rl.WrapWriter(context.Background(), &out), bytes.NewReader(payload)); err != nil {
		t.Fatalf("unexpected copy error: %v", err)
	}
	elapsed := time.Since(start)
	if out.Len() != len(payload) {
		t.Fatalf("expected %d bytes, got %d", len(payload), out.Len())
	}
	if elapsed < 150*time.Millisecond {
		t.Fatalf("expected throttled transfer to take >= 150ms, took %v", elapsed)
	}

	// Context cancellation unblocks waiting transfer quickly.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	rlSlow := New(1024) // 1 KiB/s
	err := rlSlow.Wait(ctx, 16*1024)
	if err == nil {
		t.Fatal("expected context deadline exceeded error")
	}
}

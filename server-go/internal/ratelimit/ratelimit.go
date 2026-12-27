package ratelimit

import (
	"context"
	"io"
	"sync"
	"time"
)

const (
	minSliceBytes = 4 * 1024
	maxSliceBytes = 1024 * 1024
	maxBurstBytes = 32 * 1024 * 1024
	maxRateBytes  = int64(10 * 1024 * 1024 * 1024) // 10 GiB/s
)

// Limiter implements a thread-safe token bucket bandwidth limiter with dynamic rate updates.
// When rate is 0, all operations pass through with zero waiting.
type Limiter struct {
	mu       sync.Mutex
	rate     int64   // bytes/sec; 0 = unlimited
	burst    float64 // max burst bytes
	tokens   float64
	lastTime time.Time
	notifyCh chan struct{}
}

func New(bytesPerSec int64) *Limiter {
	l := &Limiter{
		lastTime: time.Now(),
		notifyCh: make(chan struct{}),
	}
	l.SetRate(bytesPerSec)
	return l
}

func normalizeRate(rate int64) int64 {
	if rate <= 0 {
		return 0
	}
	if rate > maxRateBytes {
		return maxRateBytes
	}
	return rate
}

func computeBurst(rate int64) float64 {
	if rate <= 0 {
		return 0
	}
	quarter := float64(rate) * 0.25
	floor := float64(16 * 1024)
	if float64(rate) < floor {
		floor = float64(rate)
	}
	b := quarter
	if b > maxBurstBytes {
		b = maxBurstBytes
	}
	if b < floor {
		b = floor
	}
	return b
}

func (l *Limiter) Rate() int64 {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	r := l.rate
	l.mu.Unlock()
	return r
}

func (l *Limiter) SetRate(bytesPerSec int64) int64 {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	now := time.Now()
	l.refillLocked(now)
	next := normalizeRate(bytesPerSec)
	l.rate = next
	l.burst = computeBurst(next)
	if next <= 0 {
		l.tokens = 0
	} else if l.tokens > l.burst || l.tokens == 0 {
		l.tokens = l.burst
	}
	l.lastTime = now
	close(l.notifyCh)
	l.notifyCh = make(chan struct{})
	l.mu.Unlock()
	return next
}

func (l *Limiter) SliceSize() int {
	r := l.Rate()
	if r <= 0 {
		return maxSliceBytes
	}
	target := int(r / 16)
	if target < minSliceBytes {
		return minSliceBytes
	}
	if target > maxSliceBytes {
		return maxSliceBytes
	}
	return target
}

func (l *Limiter) refillLocked(now time.Time) {
	if l.rate <= 0 {
		l.lastTime = now
		return
	}
	elapsed := now.Sub(l.lastTime).Seconds()
	if elapsed > 0 {
		l.tokens += elapsed * float64(l.rate)
		if l.tokens > l.burst {
			l.tokens = l.burst
		}
		l.lastTime = now
	}
}

// Wait blocks until n bytes are permitted or ctx is canceled.
func (l *Limiter) Wait(ctx context.Context, n int) error {
	if l == nil || n <= 0 {
		return nil
	}
	remaining := n
	for remaining > 0 {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		l.mu.Lock()
		if l.rate <= 0 {
			l.mu.Unlock()
			return nil
		}
		now := time.Now()
		l.refillLocked(now)

		step := float64(remaining)
		if l.burst > 0 && step > l.burst {
			step = l.burst
		}
		if step < 1 {
			step = 1
		}

		if l.tokens >= step {
			l.tokens -= step
			remaining -= int(step)
			l.mu.Unlock()
			continue
		}

		deficit := step - l.tokens
		waitSec := deficit / float64(l.rate)
		waitDur := time.Duration(waitSec * float64(time.Second))
		if waitDur < time.Millisecond {
			waitDur = time.Millisecond
		}
		ch := l.notifyCh
		l.mu.Unlock()

		timer := time.NewTimer(waitDur)
		var err error
		if ctx != nil {
			select {
			case <-ctx.Done():
				err = ctx.Err()
			case <-ch:
			case <-timer.C:
			}
		} else {
			select {
			case <-ch:
			case <-timer.C:
			}
		}
		timer.Stop()
		if err != nil {
			return err
		}
	}
	return nil
}

// WrapReader returns a rate-limited reader (or r unchanged if l is nil or unlimited).
func (l *Limiter) WrapReader(ctx context.Context, r io.Reader) io.Reader {
	if l == nil || l.Rate() <= 0 {
		return r
	}
	return &limitedReader{ctx: ctx, r: r, limiter: l}
}

type limitedReader struct {
	ctx     context.Context
	r       io.Reader
	limiter *Limiter
}

func (lr *limitedReader) Read(p []byte) (int, error) {
	if lr.limiter.Rate() <= 0 {
		return lr.r.Read(p)
	}
	slice := lr.limiter.SliceSize()
	if len(p) > slice {
		p = p[:slice]
	}
	n, err := lr.r.Read(p)
	if n > 0 {
		if waitErr := lr.limiter.Wait(lr.ctx, n); waitErr != nil {
			return n, waitErr
		}
	}
	return n, err
}

// WrapWriter returns a rate-limited writer (or w unchanged if l is nil or unlimited).
func (l *Limiter) WrapWriter(ctx context.Context, w io.Writer) io.Writer {
	if l == nil || l.Rate() <= 0 {
		return w
	}
	return &limitedWriter{ctx: ctx, w: w, limiter: l}
}

type limitedWriter struct {
	ctx     context.Context
	w       io.Writer
	limiter *Limiter
}

func (lw *limitedWriter) Write(p []byte) (int, error) {
	if lw.limiter.Rate() <= 0 {
		return lw.w.Write(p)
	}
	total := 0
	for len(p) > 0 {
		if lw.limiter.Rate() <= 0 {
			n, err := lw.w.Write(p)
			return total + n, err
		}
		slice := lw.limiter.SliceSize()
		if slice > len(p) {
			slice = len(p)
		}
		if err := lw.limiter.Wait(lw.ctx, slice); err != nil {
			return total, err
		}
		n, err := lw.w.Write(p[:slice])
		total += n
		if err != nil {
			return total, err
		}
		p = p[n:]
	}
	return total, nil
}

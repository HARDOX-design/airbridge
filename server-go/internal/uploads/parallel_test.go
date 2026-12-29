package uploads

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/vault"
)

func openTestManagerAndVault(t *testing.T) (*Manager, *vault.Store, string, string) {
	t.Helper()
	dataDir := t.TempDir()
	vaultDir := t.TempDir()
	mgr, err := Open(dataDir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close() })
	store, err := vault.Open(vaultDir)
	if err != nil {
		t.Fatalf("vault.Open: %v", err)
	}
	return mgr, store, dataDir, vaultDir
}

func TestWriteChunkProgressO1AndStatusSnapshot(t *testing.T) {
	mgr, store, _, vaultDir := openTestManagerAndVault(t)

	// Upload chunks out of order; WriteChunkWithPolicy must return O(1) progress without ReceivedChunks.
	st1, completed, err := mgr.WriteChunkWithPolicy("xfer_o1", "dev1", "out.txt", "auto_suffix", 2, 3, strings.NewReader("CCC"), store, nil)
	if err != nil || completed {
		t.Fatalf("chunk 2: completed=%v err=%v", completed, err)
	}
	if st1.ReceivedCount != 1 || st1.TotalChunks != 3 || st1.Status != "uploading" || st1.ReceivedChunks != nil {
		t.Fatalf("expected O(1) progress without ReceivedChunks, got %#v", st1)
	}

	st2, completed, err := mgr.WriteChunkWithPolicy("xfer_o1", "dev1", "out.txt", "auto_suffix", 0, 3, strings.NewReader("AAA"), store, nil)
	if err != nil || completed {
		t.Fatalf("chunk 0: completed=%v err=%v", completed, err)
	}
	if st2.ReceivedCount != 2 || st2.ReceivedChunks != nil {
		t.Fatalf("expected ReceivedCount=2 and nil ReceivedChunks, got %#v", st2)
	}

	// GetStatus and Pause must still return full sorted ReceivedChunks for resume flows.
	status, err := mgr.GetStatus("xfer_o1", "dev1")
	if err != nil {
		t.Fatalf("GetStatus: %v", err)
	}
	if status.ReceivedCount != 2 || !slices.Equal(status.ReceivedChunks, []int{0, 2}) {
		t.Fatalf("expected sorted [0 2] from GetStatus, got %#v", status)
	}

	paused, err := mgr.Pause("xfer_o1", "dev1")
	if err != nil {
		t.Fatalf("Pause: %v", err)
	}
	if paused.Status != "paused" || paused.ReceivedCount != 2 || !slices.Equal(paused.ReceivedChunks, []int{0, 2}) {
		t.Fatalf("expected paused status with [0 2], got %#v", paused)
	}

	// Final chunk completes upload and still returns O(1) progress without ReceivedChunks.
	st3, completed, err := mgr.WriteChunkWithPolicy("xfer_o1", "dev1", "out.txt", "auto_suffix", 1, 3, strings.NewReader("BBB"), store, nil)
	if err != nil || !completed {
		t.Fatalf("chunk 1: completed=%v err=%v", completed, err)
	}
	if st3.Status != "completed" || st3.ReceivedCount != 3 || st3.ReceivedChunks != nil || st3.SavedName != "out.txt" {
		t.Fatalf("unexpected completion status: %#v", st3)
	}

	got, err := os.ReadFile(filepath.Join(vaultDir, "out.txt"))
	if err != nil || string(got) != "AAABBBCCC" {
		t.Fatalf("unexpected merged file: err=%v data=%q", err, string(got))
	}

	// Completed status endpoint still exposes full sorted ReceivedChunks.
	finalStatus, err := mgr.GetStatus("xfer_o1", "dev1")
	if err != nil {
		t.Fatalf("GetStatus completed: %v", err)
	}
	if finalStatus.Status != "completed" || finalStatus.ReceivedCount != 3 || !slices.Equal(finalStatus.ReceivedChunks, []int{0, 1, 2}) {
		t.Fatalf("unexpected final GetStatus: %#v", finalStatus)
	}
}

func TestNonBlockingMkdirAndCleanup(t *testing.T) {
	t.Run("mkdir does not hold global mutex", func(t *testing.T) {
		mgr, store, _, _ := openTestManagerAndVault(t)

		// Seed an unrelated transfer before installing the hook.
		if _, _, err := mgr.WriteChunkWithPolicy("other_xfer", "dev1", "a.bin", "auto_suffix", 0, 2, strings.NewReader("A"), store, nil); err != nil {
			t.Fatalf("seed other_xfer: %v", err)
		}

		entered := make(chan struct{})
		release := make(chan struct{})
		mgr.mkdirHook = func(stageDir string) {
			if strings.HasPrefix(stageDir, "slow_create-") {
				close(entered)
				<-release
			}
		}

		done := make(chan error, 1)
		go func() {
			_, _, err := mgr.WriteChunkWithPolicy("slow_create", "dev1", "b.bin", "auto_suffix", 0, 2, strings.NewReader("B"), store, nil)
			done <- err
		}()

		<-entered

		// Unrelated GetStatus and WriteChunkWithPolicy must not block while slow_create is in Mkdir.
		statusDone := make(chan error, 1)
		go func() {
			_, err := mgr.GetStatus("other_xfer", "dev1")
			if err != nil {
				statusDone <- err
				return
			}
			_, _, err = mgr.WriteChunkWithPolicy("other_xfer", "dev1", "a.bin", "auto_suffix", 1, 2, strings.NewReader("2"), store, nil)
			statusDone <- err
		}()

		select {
		case err := <-statusDone:
			if err != nil {
				t.Fatalf("unrelated ops failed during Mkdir: %v", err)
			}
		case <-time.After(2 * time.Second):
			close(release)
			t.Fatal("unrelated operations blocked while Mkdir was in progress")
		}

		close(release)
		if err := <-done; err != nil {
			t.Fatalf("slow_create failed: %v", err)
		}
	})

	t.Run("abort, completion, and reap RemoveAll do not hold global mutex", func(t *testing.T) {
		for _, mode := range []string{"abort", "complete", "reap"} {
			t.Run(mode, func(t *testing.T) {
				mgr, store, _, _ := openTestManagerAndVault(t)

				if _, _, err := mgr.WriteChunkWithPolicy("unrelated_1", "dev1", "u.bin", "auto_suffix", 0, 2, strings.NewReader("U"), store, nil); err != nil {
					t.Fatalf("seed unrelated: %v", err)
				}
				if _, _, err := mgr.WriteChunkWithPolicy("target_1", "dev1", "t.bin", "auto_suffix", 0, 2, strings.NewReader("T0"), store, nil); err != nil {
					t.Fatalf("seed target: %v", err)
				}

				entered := make(chan struct{})
				release := make(chan struct{})
				var once sync.Once
				mgr.removeAllHook = func(stageDir string) {
					if strings.HasPrefix(stageDir, "target_1-") {
						once.Do(func() { close(entered) })
						<-release
					}
				}

				done := make(chan error, 1)
				go func() {
					switch mode {
					case "abort":
						done <- mgr.Abort("target_1", "dev1")
					case "complete":
						_, _, err := mgr.WriteChunkWithPolicy("target_1", "dev1", "t.bin", "auto_suffix", 1, 2, strings.NewReader("T1"), store, nil)
						done <- err
					case "reap":
						mgr.mu.Lock()
						mgr.transfers["target_1"].updatedAt = time.Now().Add(-2 * time.Hour)
						mgr.mu.Unlock()
						mgr.ReapExpired(time.Hour)
						done <- nil
					}
				}()

				<-entered

				// Unrelated status and chunk write must complete immediately while RemoveAll is blocked.
				otherDone := make(chan error, 1)
				go func() {
					st, err := mgr.GetStatus("unrelated_1", "dev1")
					if err != nil {
						otherDone <- err
						return
					}
					if st.ReceivedCount != 1 {
						otherDone <- fmt.Errorf("unexpected count: %d", st.ReceivedCount)
						return
					}
					_, _, err = mgr.WriteChunkWithPolicy("unrelated_2", "dev1", "u2.bin", "auto_suffix", 0, 2, strings.NewReader("X"), store, nil)
					otherDone <- err
				}()

				select {
				case err := <-otherDone:
					if err != nil {
						t.Fatalf("unrelated ops failed during %s RemoveAll: %v", mode, err)
					}
				case <-time.After(2 * time.Second):
					close(release)
					t.Fatalf("unrelated operations blocked during %s RemoveAll", mode)
				}

				close(release)
				if err := <-done; err != nil {
					t.Fatalf("%s failed: %v", mode, err)
				}
			})
		}
	})
}

func TestReapExpiredReuseFileIDNoCorruption(t *testing.T) {
	mgr, store, dataDir, vaultDir := openTestManagerAndVault(t)

	if _, _, err := mgr.WriteChunkWithPolicy("reuse_id", "dev1", "old.txt", "auto_suffix", 0, 2, strings.NewReader("OLD"), store, nil); err != nil {
		t.Fatalf("seed old transfer: %v", err)
	}
	mgr.mu.Lock()
	oldStageDir := mgr.transfers["reuse_id"].stageDir
	mgr.transfers["reuse_id"].updatedAt = time.Now().Add(-2 * time.Hour)
	mgr.mu.Unlock()

	entered := make(chan struct{})
	release := make(chan struct{})
	mgr.removeAllHook = func(stageDir string) {
		if stageDir == oldStageDir {
			close(entered)
			<-release
		}
	}

	reapDone := make(chan int, 1)
	go func() {
		reapDone <- mgr.ReapExpired(time.Hour)
	}()

	<-entered

	// While the old stageDir is being deleted outside the mutex, reuse the exact same fileID.
	if _, _, err := mgr.WriteChunkWithPolicy("reuse_id", "dev1", "fresh.txt", "auto_suffix", 0, 2, strings.NewReader("NEW-"), store, nil); err != nil {
		close(release)
		t.Fatalf("new chunk 0 failed: %v", err)
	}

	// Unblock old RemoveAll; it must not delete the new transfer's stageDir.
	close(release)
	if n := <-reapDone; n != 1 {
		t.Fatalf("expected 1 reaped transfer, got %d", n)
	}

	st, completed, err := mgr.WriteChunkWithPolicy("reuse_id", "dev1", "fresh.txt", "auto_suffix", 1, 2, strings.NewReader("DATA"), store, nil)
	if err != nil || !completed {
		t.Fatalf("new chunk 1 failed: completed=%v err=%v", completed, err)
	}
	if st.SavedName != "fresh.txt" {
		t.Fatalf("unexpected savedName: %q", st.SavedName)
	}
	got, err := os.ReadFile(filepath.Join(vaultDir, "fresh.txt"))
	if err != nil || string(got) != "NEW-DATA" {
		t.Fatalf("unexpected fresh.txt content: err=%v data=%q", err, string(got))
	}

	entries, err := os.ReadDir(filepath.Join(dataDir, "chunks"))
	if err != nil {
		t.Fatalf("ReadDir chunks: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected empty chunks dir after cleanup, found %d entries", len(entries))
	}
}

type blockingReader struct {
	started chan struct{}
	release chan struct{}
	once    sync.Once
	data    *bytes.Reader
}

func (b *blockingReader) Read(p []byte) (int, error) {
	b.once.Do(func() { close(b.started) })
	<-b.release
	return b.data.Read(p)
}

func TestConcurrentWriteAndAbortNoResurrectionOrLeak(t *testing.T) {
	mgr, store, dataDir, _ := openTestManagerAndVault(t)

	br := &blockingReader{
		started: make(chan struct{}),
		release: make(chan struct{}),
		data:    bytes.NewReader([]byte("chunk-payload")),
	}

	writeDone := make(chan error, 1)
	go func() {
		_, _, err := mgr.WriteChunkWithPolicy("abort_race", "dev1", "race.bin", "auto_suffix", 0, 2, br, store, nil)
		writeDone <- err
	}()

	<-br.started
	if err := mgr.Abort("abort_race", "dev1"); err != nil {
		close(br.release)
		t.Fatalf("Abort: %v", err)
	}
	close(br.release)

	if err := <-writeDone; !errors.Is(err, ErrAborted) {
		t.Fatalf("expected ErrAborted for in-flight write, got %v", err)
	}

	// Subsequent chunk must not resurrect the aborted session.
	if _, _, err := mgr.WriteChunkWithPolicy("abort_race", "dev1", "race.bin", "auto_suffix", 1, 2, strings.NewReader("late"), store, nil); !errors.Is(err, ErrAborted) {
		t.Fatalf("expected ErrAborted for subsequent chunk, got %v", err)
	}

	// Staging directory must be completely cleaned up with zero leaked files.
	entries, err := os.ReadDir(filepath.Join(dataDir, "chunks"))
	if err != nil {
		t.Fatalf("ReadDir chunks: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected 0 leftover staging dirs after abort, found %d", len(entries))
	}
}

func TestConcurrentDuplicateWriteAndCompletionNoLeak(t *testing.T) {
	mgr, store, dataDir, vaultDir := openTestManagerAndVault(t)

	if _, _, err := mgr.WriteChunkWithPolicy("dup_race", "dev1", "dup.txt", "auto_suffix", 0, 2, strings.NewReader("FIRST-"), store, nil); err != nil {
		t.Fatalf("chunk 0: %v", err)
	}

	// Start a slow duplicate write for chunk 0 while chunk 1 completes the transfer.
	br := &blockingReader{
		started: make(chan struct{}),
		release: make(chan struct{}),
		data:    bytes.NewReader([]byte("FIRST-")),
	}
	dupDone := make(chan error, 1)
	go func() {
		_, _, err := mgr.WriteChunkWithPolicy("dup_race", "dev1", "dup.txt", "auto_suffix", 0, 2, br, store, nil)
		dupDone <- err
	}()

	<-br.started
	st, completed, err := mgr.WriteChunkWithPolicy("dup_race", "dev1", "dup.txt", "auto_suffix", 1, 2, strings.NewReader("SECOND"), store, nil)
	if err != nil || !completed {
		close(br.release)
		t.Fatalf("chunk 1 complete: completed=%v err=%v", completed, err)
	}
	if st.Status != "completed" || st.SavedName != "dup.txt" {
		close(br.release)
		t.Fatalf("unexpected completion status: %#v", st)
	}

	close(br.release)
	if err := <-dupDone; err != nil {
		t.Fatalf("duplicate chunk returned unexpected error: %v", err)
	}

	got, err := os.ReadFile(filepath.Join(vaultDir, "dup.txt"))
	if err != nil || string(got) != "FIRST-SECOND" {
		t.Fatalf("unexpected dup.txt content: err=%v data=%q", err, string(got))
	}

	entries, err := os.ReadDir(filepath.Join(dataDir, "chunks"))
	if err != nil {
		t.Fatalf("ReadDir chunks: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected 0 leftover staging dirs after completion, found %d", len(entries))
	}
}

func BenchmarkWriteChunkProgress(b *testing.B) {
	dataDir := b.TempDir()
	vaultDir := b.TempDir()
	mgr, err := Open(dataDir)
	if err != nil {
		b.Fatal(err)
	}
	defer mgr.Close()
	store, err := vault.Open(vaultDir)
	if err != nil {
		b.Fatal(err)
	}

	const totalChunks = 5000
	// Pre-populate 2,500 chunks to verify per-chunk WriteChunkWithPolicy stays O(1) even with thousands of received chunks.
	payload := []byte("x")
	for i := 0; i < 2500; i++ {
		if _, _, err := mgr.WriteChunkWithPolicy("bench_o1", "dev1", "big.bin", "auto_suffix", i, totalChunks, bytes.NewReader(payload), store, nil); err != nil {
			b.Fatal(err)
		}
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		idx := 2500 + (i % 2499) // keep below totalChunks-1 so transfer stays active
		st, _, err := mgr.WriteChunkWithPolicy("bench_o1", "dev1", "big.bin", "auto_suffix", idx, totalChunks, bytes.NewReader(payload), store, nil)
		if err != nil {
			b.Fatal(err)
		}
		if st.ReceivedChunks != nil {
			b.Fatalf("expected nil ReceivedChunks on chunk write")
		}
	}
}

func BenchmarkAbortCleanupNonBlockingStatus(b *testing.B) {
	dataDir := b.TempDir()
	vaultDir := b.TempDir()
	mgr, err := Open(dataDir)
	if err != nil {
		b.Fatal(err)
	}
	defer mgr.Close()
	store, err := vault.Open(vaultDir)
	if err != nil {
		b.Fatal(err)
	}

	// Keep an unrelated active transfer for concurrent GetStatus checks.
	if _, _, err := mgr.WriteChunkWithPolicy("steady_xfer", "dev1", "steady.bin", "auto_suffix", 0, 10, bytes.NewReader([]byte("s")), store, nil); err != nil {
		b.Fatal(err)
	}

	const stagedChunks = 500
	payload := []byte("chunk-data")

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		fileID := fmt.Sprintf("abort_bench_%d", i)
		for c := 0; c < stagedChunks; c++ {
			if _, _, err := mgr.WriteChunkWithPolicy(fileID, "dev1", "f.bin", "auto_suffix", c, stagedChunks+1, bytes.NewReader(payload), store, nil); err != nil {
				b.Fatal(err)
			}
		}
		b.StartTimer()

		done := make(chan error, 1)
		go func() {
			done <- mgr.Abort(fileID, "dev1")
		}()
		if _, err := mgr.GetStatus("steady_xfer", "dev1"); err != nil {
			b.Fatal(err)
		}
		if err := <-done; err != nil {
			b.Fatal(err)
		}
	}
}

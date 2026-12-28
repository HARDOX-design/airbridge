package vault

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func setupBenchVault2000(b *testing.B) *Store {
	b.Helper()
	dir := b.TempDir()
	payload := []byte("airbridge benchmark payload bytes 0123456789abcdef\n")
	for d := 0; d < 20; d++ {
		sub := filepath.Join(dir, "project", fmt.Sprintf("dir_%02d", d))
		if err := os.MkdirAll(sub, 0o755); err != nil {
			b.Fatalf("MkdirAll: %v", err)
		}
		for f := 0; f < 100; f++ {
			p := filepath.Join(sub, fmt.Sprintf("file_%03d.txt", f))
			if err := os.WriteFile(p, payload, 0o644); err != nil {
				b.Fatalf("WriteFile: %v", err)
			}
		}
	}
	store, err := Open(dir)
	if err != nil {
		b.Fatalf("Open: %v", err)
	}
	b.Cleanup(func() { _ = store.Close() })
	return store
}

func BenchmarkPlanFolderZip2000(b *testing.B) {
	store := setupBenchVault2000(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		plan, err := store.PlanFolderZip("project")
		if err != nil {
			b.Fatalf("PlanFolderZip: %v", err)
		}
		if len(plan.Entries) != 2000 {
			b.Fatalf("expected 2000 entries, got %d", len(plan.Entries))
		}
	}
}

func BenchmarkPlanAndStreamFolderZip2000(b *testing.B) {
	store := setupBenchVault2000(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		plan, err := store.PlanFolderZip("project")
		if err != nil {
			b.Fatalf("PlanFolderZip: %v", err)
		}
		if err := store.StreamPlannedZip(io.Discard, plan); err != nil {
			b.Fatalf("StreamPlannedZip: %v", err)
		}
	}
}

func BenchmarkPlanBatchPaths2000(b *testing.B) {
	store := setupBenchVault2000(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		plan, err := store.PlanBatchPaths([]string{"project"})
		if err != nil {
			b.Fatalf("PlanBatchPaths: %v", err)
		}
		if len(plan.Entries) != 2000 {
			b.Fatalf("expected 2000 entries, got %d", len(plan.Entries))
		}
	}
}

func BenchmarkPlanAndStreamBatch2000(b *testing.B) {
	store := setupBenchVault2000(b)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		plan, err := store.PlanBatchPaths([]string{"project"})
		if err != nil {
			b.Fatalf("PlanBatchPaths: %v", err)
		}
		if err := store.StreamPlannedZip(io.Discard, plan); err != nil {
			b.Fatalf("StreamPlannedZip: %v", err)
		}
	}
}

package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/security"
)

func TestConcurrentListFilesTargetedIsolationAndMutationInvalidation(t *testing.T) {
	srv, dir, sec, _ := newTargetedTestServer(t)

	writeFile := func(rel, content string) {
		t.Helper()
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}
	}
	writeFile("public.txt", "everyone")
	writeFile("for-alice.txt", "alice-only")
	writeFile("shared-dir/open.txt", "open")
	writeFile("shared-dir/bob-secret.txt", "bob-only")

	sec.SetTargetedFile("for-alice.txt", security.TargetedMeta{RecipientIDs: []string{"dev_alice"}})
	sec.SetTargetedFile("shared-dir/bob-secret.txt", security.TargetedMeta{RecipientIDs: []string{"dev_bob"}})

	listNames := func(devID string) (map[string]int, error) {
		res := doPeerRequest(t, sec, http.MethodGet, srv.URL+"/api/files", devID, "")
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("GET /api/files(%q) status = %d", devID, res.StatusCode)
		}
		var payload struct {
			Files []struct {
				Name      string `json:"name"`
				FileCount int    `json:"fileCount"`
			} `json:"files"`
		}
		if err := json.NewDecoder(res.Body).Decode(&payload); err != nil {
			return nil, err
		}
		out := make(map[string]int, len(payload.Files))
		for _, f := range payload.Files {
			out[f.Name] = f.FileCount
		}
		return out, nil
	}

	// Run 12 concurrent GET /api/files across host, alice, bob, and eve.
	var wg sync.WaitGroup
	errs := make(chan error, 12)
	callers := []string{"", "dev_alice", "dev_bob", "dev_eve"}
	for i := 0; i < 12; i++ {
		devID := callers[i%len(callers)]
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, err := listNames(devID)
			if err != nil {
				errs <- err
				return
			}
			switch devID {
			case "": // host sees everything
				if _, ok := got["for-alice.txt"]; !ok {
					errs <- fmt.Errorf("host missing for-alice.txt: %v", got)
				}
				if got["shared-dir"] != 2 {
					errs <- fmt.Errorf("host shared-dir count = %d, want 2", got["shared-dir"])
				}
			case "dev_alice":
				if _, ok := got["for-alice.txt"]; !ok {
					errs <- fmt.Errorf("alice missing for-alice.txt: %v", got)
				}
				if got["shared-dir"] != 1 {
					errs <- fmt.Errorf("alice shared-dir count = %d, want 1", got["shared-dir"])
				}
			case "dev_bob":
				if _, ok := got["for-alice.txt"]; ok {
					errs <- fmt.Errorf("bob leaked for-alice.txt: %v", got)
				}
				if got["shared-dir"] != 2 {
					errs <- fmt.Errorf("bob shared-dir count = %d, want 2", got["shared-dir"])
				}
			case "dev_eve":
				if _, ok := got["for-alice.txt"]; ok {
					errs <- fmt.Errorf("eve leaked for-alice.txt: %v", got)
				}
				if got["shared-dir"] != 1 {
					errs <- fmt.Errorf("eve shared-dir count = %d, want 1", got["shared-dir"])
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	// Upload via HTTP immediately invalidates cache.
	upRes := doMultipartPeerUpload(t, sec, srv.URL+"/api/upload", "", nil, "files", "fresh.txt", "hello")
	_ = upRes.Body.Close()
	if upRes.StatusCode != http.StatusOK {
		t.Fatalf("upload status = %d", upRes.StatusCode)
	}
	got, err := listNames("")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got["fresh.txt"]; !ok {
		t.Fatalf("expected fresh.txt immediately after upload, got %v", got)
	}

	// Rename via HTTP immediately invalidates cache.
	renameReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/files/rename", bytes.NewBufferString(`{"oldPath":"fresh.txt","newName":"renamed.txt"}`))
	renameReq.Header.Set("Content-Type", "application/json")
	renameRes, err := http.DefaultClient.Do(renameReq)
	if err != nil {
		t.Fatalf("rename: %v", err)
	}
	_ = renameRes.Body.Close()
	if renameRes.StatusCode != http.StatusOK {
		t.Fatalf("rename status = %d", renameRes.StatusCode)
	}
	got, err = listNames("")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got["fresh.txt"]; ok {
		t.Fatalf("fresh.txt still present after rename: %v", got)
	}
	if _, ok := got["renamed.txt"]; !ok {
		t.Fatalf("renamed.txt missing after rename: %v", got)
	}

	// Delete via HTTP immediately invalidates cache.
	delReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/api/files/renamed.txt", nil)
	delRes, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatalf("delete: %v", err)
	}
	_ = delRes.Body.Close()
	if delRes.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d", delRes.StatusCode)
	}
	got, err = listNames("")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got["renamed.txt"]; ok {
		t.Fatalf("renamed.txt still present after delete: %v", got)
	}
}

package updater

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return fn(r)
}

func makeZip(t *testing.T, name string, content []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create(name)
	if err != nil {
		t.Fatalf("zip create: %v", err)
	}
	if _, err := w.Write(content); err != nil {
		t.Fatalf("zip write: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func TestCompareSemverAndParseSHA256SumsAndAllowedURL(t *testing.T) {
	if CompareSemver("v1.2.1", "1.2.0") != 1 {
		t.Fatalf("expected 1.2.1 > 1.2.0")
	}
	if CompareSemver("1.2.0", "v1.2.0") != 0 {
		t.Fatalf("expected equal")
	}
	if CompareSemver("1.1.9", "1.2.0") != -1 {
		t.Fatalf("expected 1.1.9 < 1.2.0")
	}

	hash := strings.Repeat("a", 64)
	sums := ParseSHA256Sums(hash + "  *AirBridge-v1.3.0-windows-x64.zip\ninvalid line\n")
	if sums["AirBridge-v1.3.0-windows-x64.zip"] != hash {
		t.Fatalf("unexpected parsed sums: %v", sums)
	}

	if !IsAllowedURL("https://objects.githubusercontent.com/file") {
		t.Fatalf("expected allowed GitHub release host")
	}
	if IsAllowedURL("http://github.com/file") || IsAllowedURL("https://evil.example/file") {
		t.Fatalf("expected HTTP and untrusted hosts to be rejected")
	}
}

func TestExtractZipBinary(t *testing.T) {
	payload := []byte("MZ-fake-binary")
	archive := makeZip(t, "nested/AirBridge-windows-x64.exe", payload)
	got, err := ExtractZipBinary(archive, "AirBridge-windows-x64.exe")
	if err != nil {
		t.Fatalf("ExtractZipBinary: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("got %q, want %q", got, payload)
	}
}

func TestCheckAndUpdateValidTamperedAndDisallowedRedirect(t *testing.T) {
	newBin := []byte("NEW-BINARY-CONTENT")
	target := Target{Label: "windows-x64", Ext: ".zip", BinName: "AirBridge-windows-x64.exe"}
	archiveName := AssetName("1.3.0", target)
	archive := makeZip(t, target.BinName, newBin)
	sum := sha256.Sum256(archive)
	validSum := hex.EncodeToString(sum[:])

	metaJSON, _ := json.Marshal(map[string]any{
		"tag_name": "v1.3.0",
		"assets": []map[string]any{
			{"name": archiveName, "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.3.0/" + archiveName},
			{"name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.3.0/SHA256SUMS.txt"},
		},
	})

	newTestUpdater := func(execPath string, rt roundTripFunc) *Updater {
		return &Updater{
			repo:       DefaultRepo,
			enabled:    true,
			currentVer: "1.2.0",
			execPath:   execPath,
			target:     target,
			client:     &http.Client{Transport: rt},
			status:     Status{Status: "idle", Enabled: true, CurrentVersion: "1.2.0"},
		}
	}

	resp := func(code int, body []byte, loc string) *http.Response {
		h := make(http.Header)
		if loc != "" {
			h.Set("Location", loc)
		}
		return &http.Response{
			StatusCode: code,
			Header:     h,
			Body:       io.NopCloser(bytes.NewReader(body)),
		}
	}

	// 1. Valid update with allowed redirect swaps binary atomically.
	exe1 := filepath.Join(t.TempDir(), "AirBridge.exe")
	if err := os.WriteFile(exe1, []byte("OLD"), 0o755); err != nil {
		t.Fatal(err)
	}
	u1 := newTestUpdater(exe1, func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case "https://api.github.com/repos/ursishant/airbridge/releases/latest":
			return resp(200, metaJSON, ""), nil
		case "https://github.com/ursishant/airbridge/releases/download/v1.3.0/SHA256SUMS.txt":
			return resp(200, []byte(fmt.Sprintf("%s  %s\n", validSum, archiveName)), ""), nil
		case "https://github.com/ursishant/airbridge/releases/download/v1.3.0/" + archiveName:
			return resp(302, nil, "https://objects.githubusercontent.com/assets/"+archiveName), nil
		case "https://objects.githubusercontent.com/assets/" + archiveName:
			return resp(200, archive, ""), nil
		default:
			return resp(404, nil, ""), nil
		}
	})
	st1 := u1.CheckAndUpdate()
	if st1.Status != "ready" || st1.DownloadedVersion != "1.3.0" {
		t.Fatalf("expected ready v1.3.0, got %+v", st1)
	}
	got, err := os.ReadFile(exe1)
	if err != nil || !bytes.Equal(got, newBin) {
		t.Fatalf("expected swapped binary %q, got %q (err=%v)", newBin, got, err)
	}

	// 2. Tampered archive fails SHA-256 check and leaves binary untouched.
	exe2 := filepath.Join(t.TempDir(), "AirBridge.exe")
	if err := os.WriteFile(exe2, []byte("OLD"), 0o755); err != nil {
		t.Fatal(err)
	}
	badArchive := append([]byte(nil), archive...)
	badArchive[0] ^= 0xff
	u2 := newTestUpdater(exe2, func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case "https://api.github.com/repos/ursishant/airbridge/releases/latest":
			return resp(200, metaJSON, ""), nil
		case "https://github.com/ursishant/airbridge/releases/download/v1.3.0/SHA256SUMS.txt":
			return resp(200, []byte(fmt.Sprintf("%s  %s\n", validSum, archiveName)), ""), nil
		case "https://github.com/ursishant/airbridge/releases/download/v1.3.0/" + archiveName:
			return resp(200, badArchive, ""), nil
		default:
			return resp(404, nil, ""), nil
		}
	})
	st2 := u2.CheckAndUpdate()
	if st2.Status != "error" || !strings.Contains(st2.Error, "SHA-256") {
		t.Fatalf("expected SHA-256 error, got %+v", st2)
	}
	got2, _ := os.ReadFile(exe2)
	if string(got2) != "OLD" {
		t.Fatalf("expected original binary untouched, got %q", got2)
	}

	// 3. Disallowed redirect host is rejected.
	exe3 := filepath.Join(t.TempDir(), "AirBridge.exe")
	if err := os.WriteFile(exe3, []byte("OLD"), 0o755); err != nil {
		t.Fatal(err)
	}
	u3 := newTestUpdater(exe3, func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case "https://api.github.com/repos/ursishant/airbridge/releases/latest":
			return resp(200, metaJSON, ""), nil
		case "https://github.com/ursishant/airbridge/releases/download/v1.3.0/SHA256SUMS.txt":
			return resp(200, []byte(fmt.Sprintf("%s  %s\n", validSum, archiveName)), ""), nil
		case "https://github.com/ursishant/airbridge/releases/download/v1.3.0/" + archiveName:
			return resp(302, nil, "https://evil.example/payload.zip"), nil
		default:
			return resp(404, nil, ""), nil
		}
	})
	st3 := u3.CheckAndUpdate()
	if st3.Status != "error" || !strings.Contains(st3.Error, "disallowed") {
		t.Fatalf("expected disallowed redirect error, got %+v", st3)
	}
}

func TestStatusIsStandaloneSerialization(t *testing.T) {
	t.Run("standalone active", func(t *testing.T) {
		t.Setenv("AIRBRIDGE_DISABLE_AUTO_UPDATE", "")
		u := New("1.2.0", true)
		st := u.Status()
		if !st.IsStandalone {
			t.Fatalf("expected IsStandalone=true, got %+v", st)
		}
		raw, err := json.Marshal(st)
		if err != nil {
			t.Fatalf("marshal status: %v", err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("unmarshal status: %v", err)
		}
		val, ok := decoded["isStandalone"].(bool)
		if !ok || !val {
			t.Fatalf("expected isStandalone=true in JSON, got %s", string(raw))
		}
	})

	t.Run("standalone with auto update disabled via env", func(t *testing.T) {
		t.Setenv("AIRBRIDGE_DISABLE_AUTO_UPDATE", "1")
		u := New("1.2.0", true)
		st := u.Status()
		if !st.IsStandalone || st.Enabled || st.Status != "disabled" {
			t.Fatalf("expected IsStandalone=true, Enabled=false, Status=disabled; got %+v", st)
		}
		raw, err := json.Marshal(st)
		if err != nil {
			t.Fatalf("marshal status: %v", err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("unmarshal status: %v", err)
		}
		val, ok := decoded["isStandalone"].(bool)
		if !ok || !val {
			t.Fatalf("expected isStandalone=true in JSON when disabled via env, got %s", string(raw))
		}
	})

	t.Run("non-standalone disabled", func(t *testing.T) {
		t.Setenv("AIRBRIDGE_DISABLE_AUTO_UPDATE", "")
		u := New("1.2.0", false)
		st := u.Status()
		if st.IsStandalone || st.Enabled || st.Status != "disabled" {
			t.Fatalf("expected IsStandalone=false, Enabled=false, Status=disabled; got %+v", st)
		}
		raw, err := json.Marshal(st)
		if err != nil {
			t.Fatalf("marshal status: %v", err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("unmarshal status: %v", err)
		}
		val, ok := decoded["isStandalone"].(bool)
		if !ok || val {
			t.Fatalf("expected isStandalone=false in JSON, got %s", string(raw))
		}
	})
}

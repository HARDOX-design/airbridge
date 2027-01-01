package updater

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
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
	if CompareSemver("2.0.0-beta.3", "2.0.0-beta.2") != 1 {
		t.Fatalf("expected 2.0.0-beta.3 > 2.0.0-beta.2")
	}
	if CompareSemver("2.0.0", "2.0.0-beta.2") != 1 {
		t.Fatalf("expected stable 2.0.0 > 2.0.0-beta.2")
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

func makeTestResponse(code int, body []byte, loc string) *http.Response {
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

func assertValidRFC3339UTC(t *testing.T, ts string) {
	t.Helper()
	parsed, err := time.Parse(time.RFC3339, ts)
	if err != nil {
		t.Fatalf("expected valid RFC 3339 timestamp, got %q (err=%v)", ts, err)
	}
	if !strings.HasSuffix(ts, "Z") || parsed.Location() != time.UTC {
		t.Fatalf("expected UTC RFC 3339 timestamp ending with Z, got %q", ts)
	}
}

func TestCheckAndUpdatePreservesReadyOnErrors(t *testing.T) {
	target := Target{Label: "windows-x64", Ext: ".zip", BinName: "AirBridge-windows-x64.exe"}

	t.Run("HTTP 500 from GitHub preserves ready", func(t *testing.T) {
		exe := filepath.Join(t.TempDir(), "AirBridge.exe")
		u := &Updater{
			repo:       DefaultRepo,
			enabled:    true,
			currentVer: "1.2.0",
			execPath:   exe,
			target:     target,
			client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return makeTestResponse(500, []byte("server error"), ""), nil
			})},
			status: Status{
				Status:            "ready",
				Enabled:           true,
				CurrentVersion:    "1.2.0",
				LatestVersion:     "1.3.0",
				DownloadedVersion: "1.3.0",
			},
		}
		st := u.CheckAndUpdate()
		if st.Status != "ready" || st.DownloadedVersion != "1.3.0" || st.Error != "" {
			t.Fatalf("expected preserved ready v1.3.0 without error, got %+v", st)
		}
	})

	t.Run("network error preserves ready", func(t *testing.T) {
		exe := filepath.Join(t.TempDir(), "AirBridge.exe")
		u := &Updater{
			repo:       DefaultRepo,
			enabled:    true,
			currentVer: "1.2.0",
			execPath:   exe,
			target:     target,
			client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return nil, errors.New("dial tcp: connection refused")
			})},
			status: Status{
				Status:            "ready",
				Enabled:           true,
				CurrentVersion:    "1.2.0",
				LatestVersion:     "1.3.0",
				DownloadedVersion: "1.3.0",
			},
		}
		st := u.CheckAndUpdate()
		if st.Status != "ready" || st.DownloadedVersion != "1.3.0" || st.Error != "" {
			t.Fatalf("expected preserved ready v1.3.0 without error, got %+v", st)
		}
	})

	t.Run("download error for newer release preserves ready", func(t *testing.T) {
		exe := filepath.Join(t.TempDir(), "AirBridge.exe")
		archiveName := AssetName("1.4.0", target)
		metaJSON, _ := json.Marshal(map[string]any{
			"tag_name": "v1.4.0",
			"html_url": "https://github.com/ursishant/airbridge/releases/tag/v1.4.0",
			"assets": []map[string]any{
				{"name": archiveName, "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.4.0/" + archiveName},
				{"name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.4.0/SHA256SUMS.txt"},
			},
		})
		u := &Updater{
			repo:       DefaultRepo,
			enabled:    true,
			currentVer: "1.2.0",
			execPath:   exe,
			target:     target,
			client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.String() == "https://api.github.com/repos/ursishant/airbridge/releases/latest" {
					return makeTestResponse(200, metaJSON, ""), nil
				}
				return makeTestResponse(503, []byte("unavailable"), ""), nil
			})},
			status: Status{
				Status:            "ready",
				Enabled:           true,
				CurrentVersion:    "1.2.0",
				LatestVersion:     "1.3.0",
				DownloadedVersion: "1.3.0",
			},
		}
		st := u.CheckAndUpdate()
		if st.Status != "ready" || st.DownloadedVersion != "1.3.0" || st.Error != "" {
			t.Fatalf("expected preserved ready v1.3.0 on download failure, got %+v", st)
		}
	})
}

func TestCheckAndUpdateSkipsDuplicateDownloadWhenReady(t *testing.T) {
	target := Target{Label: "windows-x64", Ext: ".zip", BinName: "AirBridge-windows-x64.exe"}
	archiveName := AssetName("1.3.0", target)
	releaseURL := "https://github.com/ursishant/airbridge/releases/tag/v1.3.0"
	metaJSON, _ := json.Marshal(map[string]any{
		"tag_name": "v1.3.0",
		"html_url": releaseURL,
		"assets": []map[string]any{
			{"name": archiveName, "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.3.0/" + archiveName},
			{"name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.3.0/SHA256SUMS.txt"},
		},
	})

	for _, tc := range []struct {
		name          string
		downloadedVer string
	}{
		{name: "equal version", downloadedVer: "1.3.0"},
		{name: "higher downloaded version", downloadedVer: "1.4.0"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			downloadRequested := false
			u := &Updater{
				repo:       DefaultRepo,
				enabled:    true,
				currentVer: "1.2.0",
				execPath:   filepath.Join(t.TempDir(), "AirBridge.exe"),
				target:     target,
				client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					if r.URL.String() == "https://api.github.com/repos/ursishant/airbridge/releases/latest" {
						return makeTestResponse(200, metaJSON, ""), nil
					}
					downloadRequested = true
					return makeTestResponse(500, nil, ""), nil
				})},
				status: Status{
					Status:            "ready",
					Enabled:           true,
					CurrentVersion:    "1.2.0",
					LatestVersion:     tc.downloadedVer,
					DownloadedVersion: tc.downloadedVer,
				},
			}
			st := u.CheckAndUpdate()
			if downloadRequested {
				t.Fatalf("expected duplicate download to be skipped")
			}
			if st.Status != "ready" || st.DownloadedVersion != tc.downloadedVer || st.LatestVersion != "1.3.0" {
				t.Fatalf("unexpected status: %+v", st)
			}
			if st.ReleaseURL != releaseURL {
				t.Fatalf("expected ReleaseURL %q, got %q", releaseURL, st.ReleaseURL)
			}
			assertValidRFC3339UTC(t, st.CheckedAt)
		})
	}
}

func TestCheckAndUpdateUpgradesFromReadyToNewerRelease(t *testing.T) {
	target := Target{Label: "windows-x64", Ext: ".zip", BinName: "AirBridge-windows-x64.exe"}
	newBin := []byte("BINARY-V1.4.0")
	archiveName := AssetName("1.4.0", target)
	archive := makeZip(t, target.BinName, newBin)
	sum := sha256.Sum256(archive)
	validSum := hex.EncodeToString(sum[:])
	releaseURL := "https://github.com/ursishant/airbridge/releases/tag/v1.4.0"

	metaJSON, _ := json.Marshal(map[string]any{
		"tag_name": "v1.4.0",
		"html_url": releaseURL,
		"assets": []map[string]any{
			{"name": archiveName, "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.4.0/" + archiveName},
			{"name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.4.0/SHA256SUMS.txt"},
		},
	})

	exe := filepath.Join(t.TempDir(), "AirBridge.exe")
	if err := os.WriteFile(exe, []byte("BINARY-V1.3.0"), 0o755); err != nil {
		t.Fatal(err)
	}

	u := &Updater{
		repo:       DefaultRepo,
		enabled:    true,
		currentVer: "1.2.0",
		execPath:   exe,
		target:     target,
		client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			switch r.URL.String() {
			case "https://api.github.com/repos/ursishant/airbridge/releases/latest":
				return makeTestResponse(200, metaJSON, ""), nil
			case "https://github.com/ursishant/airbridge/releases/download/v1.4.0/SHA256SUMS.txt":
				return makeTestResponse(200, []byte(fmt.Sprintf("%s  %s\n", validSum, archiveName)), ""), nil
			case "https://github.com/ursishant/airbridge/releases/download/v1.4.0/" + archiveName:
				return makeTestResponse(200, archive, ""), nil
			default:
				return makeTestResponse(404, nil, ""), nil
			}
		})},
		status: Status{
			Status:            "ready",
			Enabled:           true,
			CurrentVersion:    "1.2.0",
			LatestVersion:     "1.3.0",
			DownloadedVersion: "1.3.0",
		},
	}

	st := u.CheckAndUpdate()
	if st.Status != "ready" || st.DownloadedVersion != "1.4.0" || st.LatestVersion != "1.4.0" {
		t.Fatalf("expected ready v1.4.0, got %+v", st)
	}
	if st.ReleaseURL != releaseURL {
		t.Fatalf("expected ReleaseURL %q, got %q", releaseURL, st.ReleaseURL)
	}
	assertValidRFC3339UTC(t, st.CheckedAt)

	gotBin, err := os.ReadFile(exe)
	if err != nil || !bytes.Equal(gotBin, newBin) {
		t.Fatalf("expected binary %q, got %q (err=%v)", newBin, gotBin, err)
	}
}

func TestCheckedAtAndReleaseURLValidation(t *testing.T) {
	tests := []struct {
		name    string
		rawURL  string
		version string
		repo    string
		want    string
	}{
		{
			name:    "trusted tag URL",
			rawURL:  "https://github.com/ursishant/airbridge/releases/tag/v1.3.0",
			version: "1.3.0",
			repo:    DefaultRepo,
			want:    "https://github.com/ursishant/airbridge/releases/tag/v1.3.0",
		},
		{
			name:    "trusted base releases URL",
			rawURL:  "https://github.com/ursishant/airbridge/releases",
			version: "1.3.0",
			repo:    DefaultRepo,
			want:    "https://github.com/ursishant/airbridge/releases",
		},
		{
			name:    "untrusted host falls back to tag URL",
			rawURL:  "https://evil.example/ursishant/airbridge/releases/tag/v1.3.0",
			version: "1.3.0",
			repo:    DefaultRepo,
			want:    "https://github.com/ursishant/airbridge/releases/tag/v1.3.0",
		},
		{
			name:    "http scheme rejected",
			rawURL:  "http://github.com/ursishant/airbridge/releases/tag/v1.3.0",
			version: "1.3.0",
			repo:    DefaultRepo,
			want:    "https://github.com/ursishant/airbridge/releases/tag/v1.3.0",
		},
		{
			name:    "different repo rejected",
			rawURL:  "https://github.com/other/repo/releases/tag/v1.3.0",
			version: "1.3.0",
			repo:    DefaultRepo,
			want:    "https://github.com/ursishant/airbridge/releases/tag/v1.3.0",
		},
		{
			name:    "path traversal rejected",
			rawURL:  "https://github.com/ursishant/airbridge/releases/../../other/repo",
			version: "1.3.0",
			repo:    DefaultRepo,
			want:    "https://github.com/ursishant/airbridge/releases/tag/v1.3.0",
		},
		{
			name:    "missing html_url falls back to tag URL",
			rawURL:  "",
			version: "v2.0.0-beta.1",
			repo:    DefaultRepo,
			want:    "https://github.com/ursishant/airbridge/releases/tag/v2.0.0-beta.1",
		},
		{
			name:    "invalid version falls back to base releases URL",
			rawURL:  "",
			version: "not-a-semver",
			repo:    DefaultRepo,
			want:    "https://github.com/ursishant/airbridge/releases",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := ResolveReleaseNotesURL(tc.rawURL, tc.version, tc.repo)
			if got != tc.want {
				t.Fatalf("ResolveReleaseNotesURL(%q, %q, %q) = %q, want %q", tc.rawURL, tc.version, tc.repo, got, tc.want)
			}
		})
	}

	// Verify JSON output from CheckAndUpdate includes checkedAt and releaseUrl.
	metaJSON, _ := json.Marshal(map[string]any{
		"tag_name": "v1.2.0",
		"html_url": "https://evil.example/phish",
		"assets":   []map[string]any{},
	})
	u := &Updater{
		repo:       DefaultRepo,
		enabled:    true,
		currentVer: "1.2.0",
		execPath:   filepath.Join(t.TempDir(), "AirBridge"),
		target:     Target{Label: "linux-x64", Ext: ".tar.xz", BinName: "AirBridge-linux-x64"},
		client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return makeTestResponse(200, metaJSON, ""), nil
		})},
		status: Status{Status: "idle", Enabled: true, CurrentVersion: "1.2.0"},
	}
	st := u.CheckAndUpdate()
	if st.Status != "up_to_date" {
		t.Fatalf("expected up_to_date, got %+v", st)
	}
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("marshal status: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal status: %v", err)
	}
	checkedAt, _ := decoded["checkedAt"].(string)
	assertValidRFC3339UTC(t, checkedAt)
	releaseURL, _ := decoded["releaseUrl"].(string)
	wantURL := "https://github.com/ursishant/airbridge/releases/tag/v1.2.0"
	if releaseURL != wantURL {
		t.Fatalf("expected fallback releaseUrl %q, got %q", wantURL, releaseURL)
	}
}

func TestWindowsSwapRollbackAndRetry(t *testing.T) {
	t.Run("second rename failure rolls back backup and deletes staged", func(t *testing.T) {
		dir := t.TempDir()
		exe := filepath.Join(dir, "AirBridge.exe")
		if err := os.WriteFile(exe, []byte("ORIGINAL-BINARY"), 0o755); err != nil {
			t.Fatal(err)
		}

		target := Target{Label: "windows-x64", Ext: ".zip", BinName: "AirBridge-windows-x64.exe"}
		newBin := []byte("NEW-BINARY")
		archiveName := AssetName("1.3.0", target)
		archive := makeZip(t, target.BinName, newBin)
		sum := sha256.Sum256(archive)
		validSum := hex.EncodeToString(sum[:])

		metaJSON, _ := json.Marshal(map[string]any{
			"tag_name": "v1.3.0",
			"html_url": "https://github.com/ursishant/airbridge/releases/tag/v1.3.0",
			"assets": []map[string]any{
				{"name": archiveName, "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.3.0/" + archiveName},
				{"name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/ursishant/airbridge/releases/download/v1.3.0/SHA256SUMS.txt"},
			},
		})

		staged := exe + ".new"
		u := &Updater{
			repo:       DefaultRepo,
			enabled:    true,
			currentVer: "1.2.0",
			execPath:   exe,
			target:     target,
			goos:       "windows",
			swap: &swapOps{
				rename: func(oldpath, newpath string) error {
					if oldpath == staged && newpath == exe {
						return errors.New("antivirus lock failure")
					}
					return os.Rename(oldpath, newpath)
				},
				sleep:       func(time.Duration) {},
				retryDelays: []time.Duration{time.Millisecond},
			},
			client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				switch r.URL.String() {
				case "https://api.github.com/repos/ursishant/airbridge/releases/latest":
					return makeTestResponse(200, metaJSON, ""), nil
				case "https://github.com/ursishant/airbridge/releases/download/v1.3.0/SHA256SUMS.txt":
					return makeTestResponse(200, []byte(fmt.Sprintf("%s  %s\n", validSum, archiveName)), ""), nil
				case "https://github.com/ursishant/airbridge/releases/download/v1.3.0/" + archiveName:
					return makeTestResponse(200, archive, ""), nil
				default:
					return makeTestResponse(404, nil, ""), nil
				}
			})},
			status: Status{Status: "idle", Enabled: true, CurrentVersion: "1.2.0"},
		}

		st := u.CheckAndUpdate()
		if st.Status != "error" || !strings.Contains(st.Error, "antivirus lock failure") {
			t.Fatalf("expected swap error status, got %+v", st)
		}
		got, err := os.ReadFile(exe)
		if err != nil || string(got) != "ORIGINAL-BINARY" {
			t.Fatalf("expected original binary restored at %s, got %q (err=%v)", exe, got, err)
		}
		if _, err := os.Stat(staged); !os.IsNotExist(err) {
			t.Fatalf("expected staged file %s to be deleted, stat err=%v", staged, err)
		}
	})

	t.Run("transient rename errors retry and succeed", func(t *testing.T) {
		dir := t.TempDir()
		exe := filepath.Join(dir, "AirBridge.exe")
		staged := exe + ".new"
		if err := os.WriteFile(exe, []byte("OLD"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(staged, []byte("NEW"), 0o755); err != nil {
			t.Fatal(err)
		}

		firstAttempts := 0
		secondAttempts := 0
		sleeps := 0
		err := swapWindowsBinary(exe, staged, &swapOps{
			rename: func(oldpath, newpath string) error {
				if oldpath == exe {
					firstAttempts++
					if firstAttempts == 1 {
						return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: syscall.EBUSY}
					}
				}
				if oldpath == staged {
					secondAttempts++
					if secondAttempts <= 2 {
						return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: os.ErrPermission}
					}
				}
				return os.Rename(oldpath, newpath)
			},
			sleep:       func(time.Duration) { sleeps++ },
			retryDelays: []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
		})
		if err != nil {
			t.Fatalf("expected swap to succeed after transient retries, got %v", err)
		}
		if sleeps != 3 {
			t.Fatalf("expected 3 retry sleeps, got %d", sleeps)
		}
		got, err := os.ReadFile(exe)
		if err != nil || string(got) != "NEW" {
			t.Fatalf("expected NEW at %s, got %q (err=%v)", exe, got, err)
		}
	})

	t.Run("locked .old falls back to unique backup path and rolls back cleanly", func(t *testing.T) {
		dir := t.TempDir()
		exe := filepath.Join(dir, "AirBridge.exe")
		staged := exe + ".new"
		lockedOld := exe + ".old"
		if err := os.WriteFile(exe, []byte("CURRENT"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(staged, []byte("STAGED"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(lockedOld, []byte("LOCKED-OLD"), 0o755); err != nil {
			t.Fatal(err)
		}

		expectedUniqueBackup := fmt.Sprintf("%s.old.4242.1700000000000", exe)
		usedBackup := ""
		err := swapWindowsBinary(exe, staged, &swapOps{
			remove: func(name string) error {
				if name == lockedOld {
					return os.ErrPermission
				}
				return os.Remove(name)
			},
			rename: func(oldpath, newpath string) error {
				if oldpath == exe {
					usedBackup = newpath
				}
				if oldpath == staged && newpath == exe {
					return errors.New("final rename blocked")
				}
				return os.Rename(oldpath, newpath)
			},
			sleep:       func(time.Duration) {},
			retryDelays: []time.Duration{time.Millisecond},
			pid:         func() int { return 4242 },
			nowUnixMs:   func() int64 { return 1700000000000 },
		})
		if err == nil {
			t.Fatalf("expected error on failed second rename")
		}
		if usedBackup != expectedUniqueBackup {
			t.Fatalf("expected unique backup path %q, got %q", expectedUniqueBackup, usedBackup)
		}
		got, err := os.ReadFile(exe)
		if err != nil || string(got) != "CURRENT" {
			t.Fatalf("expected CURRENT restored, got %q (err=%v)", got, err)
		}
		gotLocked, err := os.ReadFile(lockedOld)
		if err != nil || string(gotLocked) != "LOCKED-OLD" {
			t.Fatalf("expected locked .old untouched, got %q (err=%v)", gotLocked, err)
		}
	})
}

func TestCleanupOldBinaryRemovesAllBackupVariants(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "AirBridge.exe")
	oldExact := exe + ".old"
	oldUnique1 := exe + ".old.1234.1700000000000"
	oldUnique2 := exe + ".old.5678.1700000000001"
	unrelated := filepath.Join(dir, "notes.txt")

	for _, p := range []string{exe, oldExact, oldUnique1, oldUnique2, unrelated} {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	cleanupOldBinaryAt(exe, nil)

	for _, removed := range []string{oldExact, oldUnique1, oldUnique2} {
		if _, err := os.Stat(removed); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be removed, stat err=%v", removed, err)
		}
	}
	for _, kept := range []string{exe, unrelated} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("expected %s to remain, stat err=%v", kept, err)
		}
	}
}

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
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	DefaultRepo      = "ursishant/airbridge"
	MaxMetadataBytes = 1024 * 1024
	MaxDownloadBytes = 100 * 1024 * 1024
	DownloadTimeout  = 60 * time.Second
	MetadataTimeout  = 10 * time.Second
	MaxRedirects     = 5
)

var allowedHosts = map[string]struct{}{
	"api.github.com":                       {},
	"github.com":                           {},
	"objects.githubusercontent.com":        {},
	"release-assets.githubusercontent.com": {},
}

type Status struct {
	Status            string `json:"status"`
	Enabled           bool   `json:"enabled"`
	IsStandalone      bool   `json:"isStandalone"`
	CurrentVersion    string `json:"currentVersion"`
	LatestVersion     string `json:"latestVersion,omitempty"`
	DownloadedVersion string `json:"downloadedVersion,omitempty"`
	Error             string `json:"error,omitempty"`
}

type Target struct {
	Label   string
	Ext     string
	BinName string
}

func ResolveTarget(goos, goarch string) (Target, bool) {
	switch goos + "-" + goarch {
	case "darwin-arm64":
		return Target{Label: "macos-arm64", Ext: ".tar.xz", BinName: "AirBridge-macos-arm64"}, true
	case "darwin-amd64":
		return Target{Label: "macos-x64", Ext: ".tar.xz", BinName: "AirBridge-macos-x64"}, true
	case "linux-amd64":
		return Target{Label: "linux-x64", Ext: ".tar.xz", BinName: "AirBridge-linux-x64"}, true
	case "linux-arm64":
		return Target{Label: "linux-arm64", Ext: ".tar.xz", BinName: "AirBridge-linux-arm64"}, true
	case "windows-amd64":
		return Target{Label: "windows-x64", Ext: ".zip", BinName: "AirBridge-windows-x64.exe"}, true
	default:
		return Target{}, false
	}
}

func AssetName(version string, t Target) string {
	clean := strings.TrimPrefix(strings.TrimSpace(version), "v")
	return fmt.Sprintf("AirBridge-v%s-%s%s", clean, t.Label, t.Ext)
}

func IsAllowedURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" {
		return false
	}
	_, ok := allowedHosts[strings.ToLower(u.Hostname())]
	return ok
}

func CompareSemver(a, b string) int {
	pa, oka := parseSemver(a)
	pb, okb := parseSemver(b)
	if !oka || !okb {
		return 0
	}
	for i := 0; i < 3; i++ {
		if pa[i] != pb[i] {
			if pa[i] > pb[i] {
				return 1
			}
			return -1
		}
	}
	return 0
}

func parseSemver(raw string) ([3]int, bool) {
	var out [3]int
	clean := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	if idx := strings.IndexAny(clean, "-+"); idx != -1 {
		clean = clean[:idx]
	}
	parts := strings.Split(clean, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i := 0; i < 3; i++ {
		v, err := strconv.Atoi(parts[i])
		if err != nil || v < 0 {
			return out, false
		}
		out[i] = v
	}
	return out, true
}

func ParseSHA256Sums(text string) map[string]string {
	out := make(map[string]string)
	for _, line := range strings.Split(text, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) < 2 || len(fields[0]) != 64 {
			continue
		}
		name := path.Base(strings.TrimPrefix(fields[1], "*"))
		out[name] = strings.ToLower(fields[0])
	}
	return out
}

func ExtractZipBinary(archive []byte, binName string) ([]byte, error) {
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		return nil, err
	}
	for _, f := range zr.File {
		if path.Base(strings.ReplaceAll(f.Name, "\\", "/")) != binName {
			continue
		}
		if f.FileInfo().IsDir() || f.Mode()&os.ModeSymlink != 0 {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(io.LimitReader(rc, MaxDownloadBytes+1))
		_ = rc.Close()
		if err != nil {
			return nil, err
		}
		if len(data) > MaxDownloadBytes {
			return nil, errors.New("extracted binary exceeds limit")
		}
		return data, nil
	}
	return nil, errors.New("binary not found inside zip archive")
}

type Updater struct {
	repo       string
	enabled    bool
	currentVer string
	execPath   string
	target     Target
	client     *http.Client

	mu     sync.Mutex
	status Status
}

func New(currentVersion string, isStandalone bool) *Updater {
	execPath, _ := os.Executable()
	enabled := isStandalone
	t, ok := ResolveTarget(runtime.GOOS, runtime.GOARCH)
	if !ok {
		enabled = false
	}
	if strings.TrimSpace(os.Getenv("AIRBRIDGE_DISABLE_AUTO_UPDATE")) == "1" {
		enabled = false
	}
	initStatus := "idle"
	if !enabled {
		initStatus = "disabled"
	}
	return &Updater{
		repo:       DefaultRepo,
		enabled:    enabled,
		currentVer: currentVersion,
		execPath:   execPath,
		target:     t,
		client:     &http.Client{},
		status: Status{
			Status:         initStatus,
			Enabled:        enabled,
			IsStandalone:   isStandalone,
			CurrentVersion: currentVersion,
		},
	}
}

func (u *Updater) ExecPath() string {
	return u.execPath
}

func (u *Updater) Status() Status {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.status
}

func (u *Updater) CheckAndUpdate() Status {
	u.mu.Lock()
	if !u.enabled || u.status.Status == "checking" || u.status.Status == "downloading" {
		st := u.status
		u.mu.Unlock()
		return st
	}
	u.status.Status = "checking"
	u.status.Error = ""
	u.mu.Unlock()

	latestURL := fmt.Sprintf("https://api.github.com/repos/%s/releases/latest", u.repo)
	metaBytes, err := u.fetchBounded(latestURL, MaxMetadataBytes, MetadataTimeout)
	if err != nil {
		return u.fail(err)
	}
	var release struct {
		TagName string `json:"tag_name"`
		Assets  []struct {
			Name               string `json:"name"`
			BrowserDownloadURL string `json:"browser_download_url"`
		} `json:"assets"`
	}
	if err := json.Unmarshal(metaBytes, &release); err != nil {
		return u.fail(err)
	}
	latestVer := strings.TrimPrefix(strings.TrimSpace(release.TagName), "v")
	u.mu.Lock()
	u.status.LatestVersion = latestVer
	u.mu.Unlock()

	if CompareSemver(latestVer, u.currentVer) <= 0 {
		u.mu.Lock()
		u.status.Status = "up_to_date"
		st := u.status
		u.mu.Unlock()
		return st
	}

	wantAsset := AssetName(latestVer, u.target)
	var archiveURL, sumsURL string
	for _, a := range release.Assets {
		if a.Name == wantAsset {
			archiveURL = a.BrowserDownloadURL
		} else if a.Name == "SHA256SUMS.txt" {
			sumsURL = a.BrowserDownloadURL
		}
	}
	if archiveURL == "" || sumsURL == "" {
		u.mu.Lock()
		u.status.Status = "available"
		st := u.status
		u.mu.Unlock()
		return st
	}

	u.mu.Lock()
	u.status.Status = "downloading"
	u.mu.Unlock()

	sumsRaw, err := u.fetchBounded(sumsURL, MaxMetadataBytes, MetadataTimeout)
	if err != nil {
		return u.fail(err)
	}
	expected := ParseSHA256Sums(string(sumsRaw))[wantAsset]
	if expected == "" {
		return u.fail(errors.New("missing SHA-256 entry for platform archive"))
	}

	archiveBytes, err := u.fetchBounded(archiveURL, MaxDownloadBytes, DownloadTimeout)
	if err != nil {
		return u.fail(err)
	}
	sum := sha256.Sum256(archiveBytes)
	if hex.EncodeToString(sum[:]) != expected {
		return u.fail(errors.New("SHA-256 verification failed"))
	}

	var binBytes []byte
	if u.target.Ext == ".zip" {
		binBytes, err = ExtractZipBinary(archiveBytes, u.target.BinName)
	} else {
		binBytes, err = extractTarXZBinary(archiveBytes, wantAsset, u.target.BinName)
	}
	if err != nil {
		return u.fail(err)
	}

	staged := u.execPath + ".new"
	if err := os.WriteFile(staged, binBytes, 0o755); err != nil {
		return u.fail(err)
	}
	if runtime.GOOS == "windows" {
		old := u.execPath + ".old"
		_ = os.Remove(old)
		if err := os.Rename(u.execPath, old); err != nil {
			_ = os.Remove(staged)
			return u.fail(err)
		}
	}
	if err := os.Rename(staged, u.execPath); err != nil {
		_ = os.Remove(staged)
		return u.fail(err)
	}

	u.mu.Lock()
	u.status.DownloadedVersion = latestVer
	u.status.Status = "ready"
	st := u.status
	u.mu.Unlock()
	return st
}

func (u *Updater) fail(err error) Status {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.status.Status = "error"
	u.status.Error = err.Error()
	return u.status
}

func (u *Updater) fetchBounded(rawURL string, maxBytes int64, timeout time.Duration) ([]byte, error) {
	curr := rawURL
	for redirects := 0; redirects <= MaxRedirects; redirects++ {
		if !IsAllowedURL(curr) {
			return nil, errors.New("disallowed update URL")
		}
		req, err := http.NewRequest(http.MethodGet, curr, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", "AirBridge-Go/"+u.currentVer)
		req.Header.Set("Accept", "application/vnd.github+json, application/octet-stream")

		client := *u.client
		client.Timeout = timeout
		client.CheckRedirect = func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			loc := resp.Header.Get("Location")
			_ = resp.Body.Close()
			if loc == "" {
				return nil, errors.New("empty redirect location")
			}
			next, err := url.Parse(curr)
			if err != nil {
				return nil, err
			}
			ref, err := url.Parse(loc)
			if err != nil {
				return nil, err
			}
			curr = next.ResolveReference(ref).String()
			continue
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("update HTTP %d", resp.StatusCode)
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > maxBytes {
			return nil, errors.New("update payload exceeds limit")
		}
		return data, nil
	}
	return nil, errors.New("too many redirects")
}

func extractTarXZBinary(archive []byte, archiveName, binName string) ([]byte, error) {
	tmp, err := os.MkdirTemp("", "airbridge-upd-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)
	archPath := filepath.Join(tmp, archiveName)
	if err := os.WriteFile(archPath, archive, 0o600); err != nil {
		return nil, err
	}
	outDir := filepath.Join(tmp, "out")
	if err := os.MkdirAll(outDir, 0o700); err != nil {
		return nil, err
	}
	cmd := exec.Command("tar", "-xJf", archPath, "-C", outDir)
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	binPath := filepath.Join(outDir, binName)
	info, err := os.Lstat(binPath)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("extracted binary is invalid")
	}
	return os.ReadFile(binPath)
}

func CleanupOldBinary() {
	exe, err := os.Executable()
	if err != nil || exe == "" {
		return
	}
	_ = os.Remove(exe + ".old")
}

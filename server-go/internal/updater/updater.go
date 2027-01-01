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
	"syscall"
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

var windowsSwapRetryDelays = []time.Duration{
	50 * time.Millisecond,
	100 * time.Millisecond,
	200 * time.Millisecond,
}

type Status struct {
	Status            string `json:"status"`
	Enabled           bool   `json:"enabled"`
	IsStandalone      bool   `json:"isStandalone"`
	CurrentVersion    string `json:"currentVersion"`
	LatestVersion     string `json:"latestVersion,omitempty"`
	DownloadedVersion string `json:"downloadedVersion,omitempty"`
	CheckedAt         string `json:"checkedAt,omitempty"`
	ReleaseURL        string `json:"releaseUrl,omitempty"`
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

func sanitizeRepo(repo string) string {
	parts := strings.Split(strings.TrimSpace(repo), "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return DefaultRepo
	}
	for _, part := range parts {
		if part == "." || part == ".." {
			return DefaultRepo
		}
		for _, r := range part {
			isAlphaNum := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
			if !isAlphaNum && r != '_' && r != '.' && r != '-' {
				return DefaultRepo
			}
		}
	}
	return parts[0] + "/" + parts[1]
}

func isSafeSemverTag(cleanVer string) bool {
	if cleanVer == "" {
		return false
	}
	for _, r := range cleanVer {
		isAlphaNum := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
		if !isAlphaNum && r != '.' && r != '-' && r != '+' {
			return false
		}
	}
	return true
}

func IsAllowedReleaseNotesURL(raw, repo string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "https" || u.User != nil || !strings.EqualFold(u.Host, "github.com") {
		return false
	}
	safeRepo := sanitizeRepo(repo)
	expectedBase := "/" + safeRepo + "/releases"
	cleanedPath := path.Clean(u.Path)
	return cleanedPath == expectedBase || strings.HasPrefix(cleanedPath, expectedBase+"/")
}

func ResolveReleaseNotesURL(raw, version, repo string) string {
	if IsAllowedReleaseNotesURL(raw, repo) {
		return strings.TrimSpace(raw)
	}
	baseURL := "https://github.com/" + sanitizeRepo(repo) + "/releases"
	cleanVer := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if _, ok := parseSemver(cleanVer); ok && isSafeSemverTag(cleanVer) {
		return baseURL + "/tag/v" + cleanVer
	}
	return baseURL
}

type parsedSemver struct {
	core       [3]int
	prerelease string
}

func CompareSemver(a, b string) int {
	pa, oka := parseSemver(a)
	pb, okb := parseSemver(b)
	if !oka || !okb {
		return 0
	}
	for i := 0; i < 3; i++ {
		if pa.core[i] != pb.core[i] {
			if pa.core[i] > pb.core[i] {
				return 1
			}
			return -1
		}
	}
	if pa.prerelease == pb.prerelease {
		return 0
	}
	if pa.prerelease == "" {
		return 1
	}
	if pb.prerelease == "" {
		return -1
	}
	return comparePrerelease(pa.prerelease, pb.prerelease)
}

func comparePrerelease(a, b string) int {
	as := strings.Split(a, ".")
	bs := strings.Split(b, ".")
	n := len(as)
	if len(bs) < n {
		n = len(bs)
	}
	for i := 0; i < n; i++ {
		ai, aErr := strconv.Atoi(as[i])
		bi, bErr := strconv.Atoi(bs[i])
		if aErr == nil && bErr == nil {
			if ai != bi {
				if ai > bi {
					return 1
				}
				return -1
			}
			continue
		}
		if as[i] != bs[i] {
			if as[i] > bs[i] {
				return 1
			}
			return -1
		}
	}
	if len(as) == len(bs) {
		return 0
	}
	if len(as) > len(bs) {
		return 1
	}
	return -1
}

func parseSemver(raw string) (parsedSemver, bool) {
	var out parsedSemver
	clean := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	if idx := strings.Index(clean, "+"); idx != -1 {
		clean = clean[:idx]
	}
	if idx := strings.Index(clean, "-"); idx != -1 {
		out.prerelease = clean[idx+1:]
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
		out.core[i] = v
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

type swapOps struct {
	rename      func(oldpath, newpath string) error
	lstat       func(name string) (os.FileInfo, error)
	remove      func(name string) error
	sleep       func(time.Duration)
	retryDelays []time.Duration
	nowUnixMs   func() int64
	pid         func() int
}

type Updater struct {
	repo       string
	enabled    bool
	currentVer string
	execPath   string
	target     Target
	client     *http.Client
	goos       string
	swap       *swapOps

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

func (u *Updater) isWindows() bool {
	if u.goos != "" {
		return u.goos == "windows"
	}
	return runtime.GOOS == "windows"
}

func (u *Updater) CheckAndUpdate() Status {
	u.mu.Lock()
	if !u.enabled || u.status.Status == "checking" || u.status.Status == "downloading" {
		st := u.status
		u.mu.Unlock()
		return st
	}
	previousStatus := u.status.Status
	downloadedVersion := u.status.DownloadedVersion
	u.status.Status = "checking"
	u.status.Error = ""
	u.mu.Unlock()

	latestURL := fmt.Sprintf("https://api.github.com/repos/%s/releases/latest", u.repo)
	if parsed, ok := parseSemver(u.currentVer); ok && parsed.prerelease != "" {
		latestURL = fmt.Sprintf("https://api.github.com/repos/%s/releases?per_page=20", u.repo)
	}
	metaBytes, err := u.fetchBounded(latestURL, MaxMetadataBytes, MetadataTimeout)
	if err != nil {
		return u.fail(err, previousStatus)
	}
	var release struct {
		TagName    string `json:"tag_name"`
		HTMLURL    string `json:"html_url"`
		Prerelease bool   `json:"prerelease"`
		Assets     []struct {
			Name               string `json:"name"`
			BrowserDownloadURL string `json:"browser_download_url"`
		} `json:"assets"`
	}
	if parsed, ok := parseSemver(u.currentVer); ok && parsed.prerelease != "" {
		var releases []struct {
			TagName    string `json:"tag_name"`
			HTMLURL    string `json:"html_url"`
			Prerelease bool   `json:"prerelease"`
			Draft      bool   `json:"draft"`
			Assets     []struct {
				Name               string `json:"name"`
				BrowserDownloadURL string `json:"browser_download_url"`
			} `json:"assets"`
		}
		if err := json.Unmarshal(metaBytes, &releases); err != nil {
			return u.fail(err, previousStatus)
		}
		found := false
		for _, candidate := range releases {
			if candidate.Draft || !candidate.Prerelease {
				continue
			}
			ver := strings.TrimPrefix(strings.TrimSpace(candidate.TagName), "v")
			if strings.HasPrefix(candidate.TagName, "go-beta-") {
				ver = strings.TrimPrefix(candidate.TagName, "go-beta-")
				if n, convErr := strconv.Atoi(ver); convErr == nil {
					ver = fmt.Sprintf("2.0.0-beta.%d", n)
				}
			}
			if _, ok := parseSemver(ver); !ok {
				continue
			}
			if !found || CompareSemver(ver, strings.TrimPrefix(release.TagName, "v")) > 0 {
				release.TagName = ver
				release.HTMLURL = candidate.HTMLURL
				release.Prerelease = true
				release.Assets = candidate.Assets
				found = true
			}
		}
		if !found {
			return u.fail(errors.New("no matching prerelease found"), previousStatus)
		}
	} else if err := json.Unmarshal(metaBytes, &release); err != nil {
		return u.fail(err, previousStatus)
	}
	latestVer := strings.TrimPrefix(strings.TrimSpace(release.TagName), "v")
	if _, ok := parseSemver(latestVer); !ok {
		return u.fail(errors.New("invalid release version"), previousStatus)
	}
	checkedAt := time.Now().UTC().Format(time.RFC3339)
	releaseURL := ResolveReleaseNotesURL(release.HTMLURL, latestVer, u.repo)
	u.mu.Lock()
	u.status.CheckedAt = checkedAt
	u.status.LatestVersion = latestVer
	u.status.ReleaseURL = releaseURL
	u.mu.Unlock()

	if CompareSemver(latestVer, u.currentVer) <= 0 {
		u.mu.Lock()
		u.status.Status = "up_to_date"
		st := u.status
		u.mu.Unlock()
		return st
	}

	if downloadedVersion != "" && CompareSemver(latestVer, downloadedVersion) <= 0 {
		u.mu.Lock()
		u.status.Status = "ready"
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
		return u.fail(err, previousStatus)
	}
	expected := ParseSHA256Sums(string(sumsRaw))[wantAsset]
	if expected == "" {
		return u.fail(errors.New("missing SHA-256 entry for platform archive"), previousStatus)
	}

	archiveBytes, err := u.fetchBounded(archiveURL, MaxDownloadBytes, DownloadTimeout)
	if err != nil {
		return u.fail(err, previousStatus)
	}
	sum := sha256.Sum256(archiveBytes)
	if hex.EncodeToString(sum[:]) != expected {
		return u.fail(errors.New("SHA-256 verification failed"), previousStatus)
	}

	var binBytes []byte
	if u.target.Ext == ".zip" {
		binBytes, err = ExtractZipBinary(archiveBytes, u.target.BinName)
	} else {
		binBytes, err = extractTarXZBinary(archiveBytes, wantAsset, u.target.BinName)
	}
	if err != nil {
		return u.fail(err, previousStatus)
	}

	staged := u.execPath + ".new"
	if err := os.WriteFile(staged, binBytes, 0o755); err != nil {
		return u.fail(err, previousStatus)
	}
	if u.isWindows() {
		if err := swapWindowsBinary(u.execPath, staged, u.swap); err != nil {
			_ = os.Remove(staged)
			return u.fail(err, previousStatus)
		}
	} else {
		if err := os.Rename(staged, u.execPath); err != nil {
			_ = os.Remove(staged)
			return u.fail(err, previousStatus)
		}
	}

	u.mu.Lock()
	u.status.DownloadedVersion = latestVer
	u.status.Status = "ready"
	st := u.status
	u.mu.Unlock()
	return st
}

func (u *Updater) fail(err error, previousStatus string) Status {
	u.mu.Lock()
	defer u.mu.Unlock()
	if previousStatus == "ready" {
		u.status.Status = "ready"
		u.status.Error = ""
		return u.status
	}
	u.status.Status = "error"
	u.status.Error = err.Error()
	return u.status
}

func isTransientWindowsRenameError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrPermission) ||
		errors.Is(err, syscall.EBUSY) ||
		errors.Is(err, syscall.EPERM) ||
		errors.Is(err, syscall.EACCES) {
		return true
	}
	if runtime.GOOS == "windows" {
		var errno syscall.Errno
		if errors.As(err, &errno) && (errno == 32 || errno == 33) {
			return true
		}
	}
	return false
}

func renameWithRetry(src, dest string, renameFn func(string, string) error, sleepFn func(time.Duration), retryDelays []time.Duration) error {
	for attempt := 0; ; attempt++ {
		err := renameFn(src, dest)
		if err == nil {
			return nil
		}
		if attempt < len(retryDelays) && isTransientWindowsRenameError(err) {
			sleepFn(retryDelays[attempt])
			continue
		}
		return err
	}
}

func swapWindowsBinary(execPath, stagedPath string, ops *swapOps) error {
	renameFn := os.Rename
	lstatFn := os.Lstat
	removeFn := os.Remove
	sleepFn := time.Sleep
	retryDelays := windowsSwapRetryDelays
	nowUnixMsFn := func() int64 { return time.Now().UnixMilli() }
	pidFn := os.Getpid

	if ops != nil {
		if ops.rename != nil {
			renameFn = ops.rename
		}
		if ops.lstat != nil {
			lstatFn = ops.lstat
		}
		if ops.remove != nil {
			removeFn = ops.remove
		}
		if ops.sleep != nil {
			sleepFn = ops.sleep
		}
		if ops.retryDelays != nil {
			retryDelays = ops.retryDelays
		}
		if ops.nowUnixMs != nil {
			nowUnixMsFn = ops.nowUnixMs
		}
		if ops.pid != nil {
			pidFn = ops.pid
		}
	}

	cleanupOldBinaryAt(execPath, removeFn)

	backupPath := execPath + ".old"
	if _, err := lstatFn(backupPath); err == nil {
		backupPath = fmt.Sprintf("%s.old.%d.%d", execPath, pidFn(), nowUnixMsFn())
	}

	if err := renameWithRetry(execPath, backupPath, renameFn, sleepFn, retryDelays); err != nil {
		return err
	}
	if err := renameWithRetry(stagedPath, execPath, renameFn, sleepFn, retryDelays); err != nil {
		_ = renameWithRetry(backupPath, execPath, renameFn, sleepFn, retryDelays)
		return err
	}
	return nil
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
	cleanupOldBinaryAt(exe, os.Remove)
}

func cleanupOldBinaryAt(execPath string, removeFn func(string) error) {
	if execPath == "" {
		return
	}
	if removeFn == nil {
		removeFn = os.Remove
	}
	_ = removeFn(execPath + ".old")
	dir := filepath.Dir(execPath)
	prefix := filepath.Base(execPath) + ".old."
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), prefix) {
			_ = removeFn(filepath.Join(dir, entry.Name()))
		}
	}
}

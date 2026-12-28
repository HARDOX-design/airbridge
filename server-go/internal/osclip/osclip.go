package osclip

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	MaxTextBytes       = 256 * 1024
	MaxImageBytes      = 10 * 1024 * 1024
	maxTargetsBytes    = 64 * 1024
	DefaultPollEvery   = 600 * time.Millisecond
	DefaultWriteTimout = 4 * time.Second
)

// ErrImageClipboardUnsupported is returned when the host OS clipboard cannot write images
// (e.g., Linux without wl-copy or xclip, or xsel-only X11 sessions).
var ErrImageClipboardUnsupported = errors.New("host clipboard image write is unsupported")

// Capabilities describes host OS clipboard capabilities using the shared Node/Go schema.
type Capabilities struct {
	Platform      string `json:"platform"`
	DisplayServer string `json:"displayServer"`
	Status        string `json:"status"`
	CanRead       bool   `json:"canRead"`
	CanWrite      bool   `json:"canWrite"`
	CanReadImage  bool   `json:"canReadImage"`
	CanWriteImage bool   `json:"canWriteImage"`
	CanWatch      bool   `json:"canWatch"`
	ReadTool      string `json:"readTool"`
	WriteTool     string `json:"writeTool"`
	Hint          string `json:"hint"`
}

type linuxImageMime struct {
	mime string
	ext  string
}

var linuxImageMimes = []linuxImageMime{
	{mime: "image/png", ext: "png"},
	{mime: "image/jpeg", ext: "jpg"},
	{mime: "image/webp", ext: "webp"},
	{mime: "image/gif", ext: "gif"},
}

var (
	reMacPNG  = regexp.MustCompile(`«class PNGf»,\s*(\d+)`)
	reMacJPEG = regexp.MustCompile(`(?:«class JPEG»|JPEG picture),\s*(\d+)`)
	reMacTIFF = regexp.MustCompile(`(?:«class TIFF»|TIFF picture),\s*(\d+)`)
)

// MacImageDesc describes an image flavor reported by macOS `clipboard info`.
type MacImageDesc struct {
	AppleClass string
	Ext        string
	MimeType   string
	Size       int64
	Signature  string
}

// ParseMacClipboardImageInfo extracts the preferred image flavor from `osascript -e 'clipboard info'`.
func ParseMacClipboardImageInfo(info string) (MacImageDesc, bool) {
	if strings.TrimSpace(info) == "" {
		return MacImageDesc{}, false
	}
	candidates := []struct {
		re         *regexp.Regexp
		appleClass string
		ext        string
		mime       string
	}{
		{reMacPNG, "PNGf", "png", "image/png"},
		{reMacJPEG, "JPEG", "jpg", "image/jpeg"},
		{reMacTIFF, "TIFF", "tiff", "image/tiff"},
	}
	for _, c := range candidates {
		m := c.re.FindStringSubmatch(info)
		if len(m) < 2 {
			continue
		}
		sz, err := strconv.ParseInt(m[1], 10, 64)
		if err != nil || sz <= 0 {
			continue
		}
		return MacImageDesc{
			AppleClass: c.appleClass,
			Ext:        c.ext,
			MimeType:   c.mime,
			Size:       sz,
			Signature:  fmt.Sprintf("%s:%d", c.appleClass, sz),
		}, true
	}
	return MacImageDesc{}, false
}

// FormatMacWatcherScript returns a JXA script emitting NSPasteboard changeCount updates.
func FormatMacWatcherScript(interval time.Duration) string {
	ms := interval.Milliseconds()
	if ms < 100 {
		ms = 100
	}
	secs := float64(ms) / 1000.0
	return strings.Join([]string{
		"ObjC.import('AppKit');",
		"ObjC.import('Foundation');",
		"const pb = $.NSPasteboard.generalPasteboard;",
		"const out = $.NSFileHandle.fileHandleWithStandardOutput;",
		"let last = Number(pb.changeCount);",
		"while (true) {",
		fmt.Sprintf("  $.NSThread.sleepForTimeInterval(%.3f);", secs),
		"  const count = Number(pb.changeCount);",
		"  if (count !== last) {",
		"    last = count;",
		"    const data = $(String(count) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding);",
		"    out.writeData(data);",
		"  }",
		"}",
	}, "\n")
}

// FormatWinWatcherScript returns a PowerShell script emitting clipboard sequence bumps.
func FormatWinWatcherScript(interval time.Duration) string {
	ms := interval.Milliseconds()
	if ms < 100 {
		ms = 100
	}
	return strings.Join([]string{
		`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AirBridgeClipSeq { [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber(); }'`,
		`$last = [AirBridgeClipSeq]::GetClipboardSequenceNumber()`,
		`while ($true) {`,
		fmt.Sprintf(`  Start-Sleep -Milliseconds %d`, ms),
		`  $seq = [AirBridgeClipSeq]::GetClipboardSequenceNumber()`,
		`  if ($seq -ne $last) {`,
		`    $last = $seq`,
		`    [Console]::Out.WriteLine($seq)`,
		`    [Console]::Out.Flush()`,
		`  }`,
		`}`,
	}, "\n")
}

// Config configures the host OS clipboard watcher and writer.
type Config struct {
	Platform    string
	PollEvery   time.Duration
	SeedOnStart bool
	CanSync     func() bool
	OnText      func(text string)
	OnImage     func(data []byte, filename string)

	// Optional overrides for unit tests.
	readText      func() string
	readImageSig  func() string
	readImageData func(sig string) ([]byte, string, bool)
	getenv        func(string) string
	lookPath      func(string) (string, error)
}

// Watcher monitors the host OS clipboard for text and image changes (including screenshots)
// and supports echo-suppressed writes back to the host OS clipboard.
type Watcher struct {
	cfg Config

	linuxHasWayland bool
	linuxHasX11     bool
	linuxCopyTool   string
	linuxCopyPath   string
	linuxReadTool   string
	linuxReadPath   string
	linuxWatchSeq   atomic.Uint64

	mu              sync.Mutex
	lastText        string
	lastImageHash   string
	lastImageSig    string
	lastSeq         string
	watcherCancel   context.CancelFunc
	watcherRunning  bool
	parentCtx       context.Context
	parentCancel    context.CancelFunc
	stopped         bool
	seedDone        bool
	checkMu         sync.Mutex
	fallbackPolling bool
}

func probeLinuxCopyTool(getenv func(string) string, lookPath func(string) (string, error)) (tool, binPath string) {
	if strings.TrimSpace(getenv("WAYLAND_DISPLAY")) != "" {
		if p, err := lookPath("wl-copy"); err == nil && p != "" {
			return "wl-copy", p
		}
	}
	if strings.TrimSpace(getenv("DISPLAY")) != "" {
		if p, err := lookPath("xclip"); err == nil && p != "" {
			return "xclip", p
		}
		if p, err := lookPath("xsel"); err == nil && p != "" {
			return "xsel", p
		}
	}
	return "", ""
}

func probeLinuxReadTool(getenv func(string) string, lookPath func(string) (string, error)) (tool, binPath string) {
	if strings.TrimSpace(getenv("WAYLAND_DISPLAY")) != "" {
		if p, err := lookPath("wl-paste"); err == nil && p != "" {
			return "wl-paste", p
		}
	}
	if strings.TrimSpace(getenv("DISPLAY")) != "" {
		if p, err := lookPath("xclip"); err == nil && p != "" {
			return "xclip", p
		}
		if p, err := lookPath("xsel"); err == nil && p != "" {
			return "xsel", p
		}
	}
	return "", ""
}

func selectLinuxImageMime(targetsOutput string) (mime, ext string, ok bool) {
	if strings.TrimSpace(targetsOutput) == "" {
		return "", "", false
	}
	offered := make(map[string]struct{})
	for _, rawLine := range strings.Split(targetsOutput, "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if idx := strings.IndexByte(line, ';'); idx >= 0 {
			line = strings.TrimSpace(line[:idx])
		}
		if line != "" {
			offered[strings.ToLower(line)] = struct{}{}
		}
	}
	for _, candidate := range linuxImageMimes {
		if _, found := offered[candidate.mime]; found {
			return candidate.mime, candidate.ext, true
		}
	}
	return "", "", false
}

func parseLinuxImageSig(sig string) (mime, ext string, ok bool) {
	if !strings.HasPrefix(sig, "LINUX:") {
		return "", "", false
	}
	parts := strings.SplitN(sig, ":", 3)
	if len(parts) != 3 {
		return "", "", false
	}
	target := strings.ToLower(strings.TrimSpace(parts[1]))
	for _, candidate := range linuxImageMimes {
		if candidate.mime == target {
			return candidate.mime, candidate.ext, true
		}
	}
	return "", "", false
}

func detectImageFormat(data []byte) (mime, ext string, ok bool) {
	if len(data) < 12 {
		return "", "", false
	}
	if bytes.HasPrefix(data, []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}) {
		return "image/png", "png", true
	}
	if bytes.HasPrefix(data, []byte{0xFF, 0xD8, 0xFF}) {
		return "image/jpeg", "jpg", true
	}
	if bytes.HasPrefix(data, []byte("GIF87a")) || bytes.HasPrefix(data, []byte("GIF89a")) {
		return "image/gif", "gif", true
	}
	if bytes.HasPrefix(data, []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")) {
		return "image/webp", "webp", true
	}
	return "", "", false
}

func isSupportedLinuxImageMime(mimeType string) bool {
	mt := strings.ToLower(strings.TrimSpace(mimeType))
	for _, candidate := range linuxImageMimes {
		if candidate.mime == mt {
			return true
		}
	}
	return false
}

func New(cfg Config) *Watcher {
	if cfg.Platform == "" {
		cfg.Platform = runtime.GOOS
	}
	if cfg.PollEvery <= 0 {
		cfg.PollEvery = DefaultPollEvery
	}
	if cfg.getenv == nil {
		cfg.getenv = os.Getenv
	}
	if cfg.lookPath == nil {
		cfg.lookPath = exec.LookPath
	}
	w := &Watcher{
		cfg: cfg,
	}
	if w.cfg.Platform == "linux" {
		w.linuxHasWayland = strings.TrimSpace(w.cfg.getenv("WAYLAND_DISPLAY")) != ""
		w.linuxHasX11 = strings.TrimSpace(w.cfg.getenv("DISPLAY")) != ""
		w.linuxCopyTool, w.linuxCopyPath = probeLinuxCopyTool(w.cfg.getenv, w.cfg.lookPath)
		w.linuxReadTool, w.linuxReadPath = probeLinuxReadTool(w.cfg.getenv, w.cfg.lookPath)
	}
	if w.cfg.readText == nil {
		w.cfg.readText = w.defaultReadText
	}
	if w.cfg.readImageSig == nil {
		w.cfg.readImageSig = w.defaultReadImageSig
	}
	if w.cfg.readImageData == nil {
		w.cfg.readImageData = w.defaultReadImageData
	}
	return w
}

func (w *Watcher) Supported() bool {
	if w.cfg.Platform == "darwin" || w.cfg.Platform == "windows" {
		return true
	}
	if w.cfg.Platform == "linux" {
		return w.linuxCopyTool != ""
	}
	return false
}

// ImageWriteSupported reports whether WriteImageFile can write images to the host clipboard.
func (w *Watcher) ImageWriteSupported() bool {
	if w.cfg.Platform == "darwin" || w.cfg.Platform == "windows" {
		return true
	}
	if w.cfg.Platform == "linux" {
		return w.linuxCopyTool == "wl-copy" || w.linuxCopyTool == "xclip"
	}
	return false
}

// Capabilities returns structured host clipboard capability and remediation metadata.
func (w *Watcher) Capabilities() Capabilities {
	platform := w.cfg.Platform
	if platform == "windows" {
		platform = "win32"
	}
	if w.cfg.Platform == "darwin" || w.cfg.Platform == "windows" {
		return Capabilities{
			Platform:      platform,
			DisplayServer: "native",
			Status:        "ready",
			CanRead:       true,
			CanWrite:      true,
			CanReadImage:  true,
			CanWriteImage: true,
			CanWatch:      true,
		}
	}
	if w.cfg.Platform != "linux" {
		return Capabilities{
			Platform:      platform,
			DisplayServer: "none",
			Status:        "unavailable",
		}
	}

	canRead := w.linuxReadTool != ""
	canWrite := w.linuxCopyTool != ""
	canReadImage := w.linuxReadTool == "wl-paste" || w.linuxReadTool == "xclip"
	canWriteImage := w.linuxCopyTool == "wl-copy" || w.linuxCopyTool == "xclip"
	canWatch := w.linuxReadTool == "wl-paste"

	displayServer := "none"
	if w.linuxHasWayland {
		displayServer = "wayland"
	} else if w.linuxHasX11 {
		displayServer = "x11"
	}

	status := "unavailable"
	hint := ""
	switch {
	case displayServer == "none":
		status = "unavailable"
		hint = ""
	case canRead && canWrite && canReadImage && canWriteImage:
		status = "ready"
		hint = ""
	case canRead || canWrite:
		status = "partial"
		usesXsel := w.linuxReadTool == "xsel" || w.linuxCopyTool == "xsel"
		if w.linuxHasWayland {
			if usesXsel {
				hint = "xsel only supports text clipboard sync. Install wl-clipboard (Wayland) or xclip (X11) to enable image clipboard sync (e.g. sudo apt install wl-clipboard)."
			} else {
				hint = "Install wl-clipboard for full Wayland clipboard text and image sync (e.g. sudo apt install wl-clipboard)."
			}
		} else {
			if usesXsel {
				hint = "xsel only supports text clipboard sync. Install xclip to enable image clipboard sync (e.g. sudo apt install xclip)."
			} else {
				hint = "Install xclip for full X11 clipboard text and image sync (e.g. sudo apt install xclip)."
			}
		}
	default:
		status = "unavailable"
		if w.linuxHasWayland && w.linuxHasX11 {
			hint = "Install wl-clipboard (Wayland) or xclip (X11) to enable host clipboard sync (e.g. sudo apt install wl-clipboard)."
		} else if w.linuxHasWayland {
			hint = "Install wl-clipboard to enable Wayland host clipboard sync (e.g. sudo apt install wl-clipboard)."
		} else {
			hint = "Install xclip to enable X11 host clipboard sync (e.g. sudo apt install xclip)."
		}
	}

	return Capabilities{
		Platform:      "linux",
		DisplayServer: displayServer,
		Status:        status,
		CanRead:       canRead,
		CanWrite:      canWrite,
		CanReadImage:  canReadImage,
		CanWriteImage: canWriteImage,
		CanWatch:      canWatch,
		ReadTool:      w.linuxReadTool,
		WriteTool:     w.linuxCopyTool,
		Hint:          hint,
	}
}

func (w *Watcher) watchSupported() bool {
	if w.cfg.Platform == "darwin" || w.cfg.Platform == "windows" {
		return true
	}
	if w.cfg.Platform == "linux" {
		return w.linuxReadTool != ""
	}
	return false
}

func (w *Watcher) hasPersistentWatcher() bool {
	if w.cfg.Platform == "darwin" || w.cfg.Platform == "windows" {
		return true
	}
	if w.cfg.Platform == "linux" {
		return w.linuxReadTool == "wl-paste"
	}
	return false
}

func (w *Watcher) SetLastText(text string) {
	w.mu.Lock()
	w.lastText = text
	w.mu.Unlock()
}

func (w *Watcher) SetLastImageHash(sha string) {
	w.mu.Lock()
	w.lastImageHash = strings.ToLower(strings.TrimSpace(sha))
	w.mu.Unlock()
}

func (w *Watcher) canSync() bool {
	if w.cfg.CanSync == nil {
		return true
	}
	return w.cfg.CanSync()
}

// Start seeds current clipboard state (if enabled) and begins watching lazily.
func (w *Watcher) Start(ctx context.Context) {
	if !w.watchSupported() {
		return
	}
	pCtx, pCancel := context.WithCancel(ctx)
	w.mu.Lock()
	if w.parentCtx != nil || w.stopped {
		w.mu.Unlock()
		pCancel()
		return
	}
	w.parentCtx = pCtx
	w.parentCancel = pCancel
	w.mu.Unlock()

	go func() {
		if w.cfg.SeedOnStart {
			if txt := w.cfg.readText(); txt != "" {
				w.SetLastText(txt)
			}
			if sig := w.cfg.readImageSig(); sig != "" {
				w.mu.Lock()
				w.lastImageSig = sig
				w.mu.Unlock()
				if data, _, ok := w.cfg.readImageData(sig); ok && len(data) > 0 {
					w.SetLastImageHash(sha256Hex(data))
				}
			}
		}
		w.mu.Lock()
		w.seedDone = true
		w.mu.Unlock()
		w.NotifyStateChanged()
	}()
}

// Stop terminates any active OS watcher subprocess cleanly.
func (w *Watcher) Stop() {
	w.mu.Lock()
	w.stopped = true
	pCancel := w.parentCancel
	wCancel := w.watcherCancel
	w.watcherCancel = nil
	w.watcherRunning = false
	w.mu.Unlock()
	if wCancel != nil {
		wCancel()
	}
	if pCancel != nil {
		pCancel()
	}
}

// NotifyStateChanged starts or stops the persistent watcher based on connected clients and room settings.
func (w *Watcher) NotifyStateChanged() {
	if !w.watchSupported() {
		return
	}
	w.mu.Lock()
	if w.stopped || !w.seedDone || w.parentCtx == nil {
		w.mu.Unlock()
		return
	}
	wantRun := w.canSync()
	running := w.watcherRunning
	pCtx := w.parentCtx
	if !wantRun {
		wCancel := w.watcherCancel
		w.watcherCancel = nil
		w.watcherRunning = false
		w.mu.Unlock()
		if wCancel != nil {
			wCancel()
		}
		return
	}
	if running {
		w.mu.Unlock()
		return
	}
	wCtx, wCancel := context.WithCancel(pCtx)
	w.watcherCancel = wCancel
	w.watcherRunning = true
	useFallback := w.fallbackPolling || !w.hasPersistentWatcher()
	w.mu.Unlock()

	if useFallback {
		go w.runFallbackPoll(wCtx)
		return
	}
	go w.runPersistentWatcher(wCtx)
}

func (w *Watcher) runPersistentWatcher(ctx context.Context) {
	restarts := 0
	for {
		if ctx.Err() != nil {
			return
		}
		startedAt := time.Now()
		err := w.execWatcherOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if time.Since(startedAt) >= 30*time.Second {
			restarts = 0
		}
		restarts++
		if restarts >= 3 {
			w.mu.Lock()
			w.fallbackPolling = true
			w.mu.Unlock()
			w.runFallbackPoll(ctx)
			return
		}
		delay := time.Duration(restarts) * time.Second
		if err != nil {
			delay = time.Duration(restarts*2) * time.Second
		}
		t := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
	}
}

func (w *Watcher) execWatcherOnce(ctx context.Context) error {
	var cmd *exec.Cmd
	isLinuxWayland := false
	if w.cfg.Platform == "darwin" {
		cmd = exec.CommandContext(ctx, "osascript", "-l", "JavaScript", "-e", FormatMacWatcherScript(w.cfg.PollEvery))
		cmd.Env = macUTF8Env()
	} else if w.cfg.Platform == "linux" {
		if w.linuxReadTool != "wl-paste" || w.linuxReadPath == "" {
			return errors.New("wayland clipboard watcher unavailable")
		}
		isLinuxWayland = true
		cmd = exec.CommandContext(ctx, w.linuxReadPath, "--watch", "echo", "changed")
	} else {
		cmd = exec.CommandContext(ctx, "powershell", "-STA", "-NoProfile", "-Command", FormatWinWatcherScript(w.cfg.PollEvery))
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		seq := strings.TrimSpace(scanner.Text())
		if seq == "" {
			continue
		}
		if isLinuxWayland {
			seq = strconv.FormatUint(w.linuxWatchSeq.Add(1), 10)
		}
		w.mu.Lock()
		if seq == w.lastSeq {
			w.mu.Unlock()
			continue
		}
		w.lastSeq = seq
		w.mu.Unlock()
		if !w.canSync() {
			w.NotifyStateChanged()
			_ = cmd.Process.Kill()
			break
		}
		w.CheckOnce()
	}
	return cmd.Wait()
}

func (w *Watcher) runFallbackPoll(ctx context.Context) {
	ticker := time.NewTicker(w.cfg.PollEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !w.canSync() {
				w.NotifyStateChanged()
				return
			}
			w.CheckOnce()
		}
	}
}

// CheckOnce inspects the host clipboard, preferring changed images (screenshots) before text.
func (w *Watcher) CheckOnce() {
	w.checkMu.Lock()
	defer w.checkMu.Unlock()

	if !w.canSync() {
		return
	}

	if sig := w.cfg.readImageSig(); sig != "" {
		w.mu.Lock()
		prevSig := w.lastImageSig
		w.mu.Unlock()
		if sig != prevSig {
			data, filename, ok := w.cfg.readImageData(sig)
			w.mu.Lock()
			w.lastImageSig = sig
			w.mu.Unlock()
			if ok && len(data) > 0 && len(data) <= MaxImageBytes {
				hash := sha256Hex(data)
				w.mu.Lock()
				dup := hash == w.lastImageHash
				if !dup {
					w.lastImageHash = hash
				}
				w.mu.Unlock()
				if !dup && w.canSync() && w.cfg.OnImage != nil {
					w.cfg.OnImage(data, filename)
				}
			}
		}
		return
	}
	w.mu.Lock()
	w.lastImageSig = ""
	w.mu.Unlock()

	txt := w.cfg.readText()
	if txt == "" || strings.TrimSpace(txt) == "" || len(txt) > MaxTextBytes {
		return
	}
	w.mu.Lock()
	dup := txt == w.lastText
	if !dup {
		w.lastText = txt
	}
	w.mu.Unlock()
	if !dup && w.canSync() && w.cfg.OnText != nil {
		w.cfg.OnText(txt)
	}
}

// WriteText writes text to the host OS clipboard and suppresses watcher echo.
func (w *Watcher) WriteText(text string) error {
	if text == "" || len(text) > MaxTextBytes {
		return nil
	}
	w.SetLastText(text)
	if !w.Supported() {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
	defer cancel()

	var cmd *exec.Cmd
	if w.cfg.Platform == "darwin" {
		cmd = exec.CommandContext(ctx, "pbcopy")
		cmd.Env = macUTF8Env()
	} else if w.cfg.Platform == "linux" {
		switch w.linuxCopyTool {
		case "wl-copy":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath)
		case "xclip":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath, "-selection", "clipboard", "-i")
		case "xsel":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath, "--clipboard", "--input")
		default:
			return nil
		}
		// Keep stdout/stderr detached (/dev/null) so wl-copy/xclip background holders never block exit.
		cmd.Stdout = nil
		cmd.Stderr = nil
	} else {
		cmd = exec.CommandContext(ctx, "powershell", "-NoProfile", "-Command",
			"[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())")
	}
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run()
}

// WriteImageFile writes an image file to the host OS clipboard and suppresses watcher echo.
func (w *Watcher) WriteImageFile(filePath, mimeType, sha string) error {
	if !filepath.IsAbs(filePath) {
		return errors.New("image path must be absolute")
	}
	if sha != "" {
		w.SetLastImageHash(sha)
	}
	if !w.Supported() {
		if w.cfg.Platform == "linux" && (w.linuxHasWayland || w.linuxHasX11) {
			return ErrImageClipboardUnsupported
		}
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
	defer cancel()

	if w.cfg.Platform == "darwin" {
		srcPath := filePath
		if mimeType != "image/png" {
			tmpDir, err := os.MkdirTemp("", "airbridge-clip-w-*")
			if err != nil {
				return err
			}
			defer os.RemoveAll(tmpDir)
			_ = os.Chmod(tmpDir, 0o700)
			tmpPng := filepath.Join(tmpDir, "write.png")
			sips := exec.CommandContext(ctx, "/usr/bin/sips", "-s", "format", "png", filePath, "--out", tmpPng)
			sips.Env = macUTF8Env()
			if err := sips.Run(); err != nil {
				return err
			}
			srcPath = tmpPng
		}
		script := strings.Join([]string{
			"on run argv",
			"set srcPath to item 1 of argv",
			"set the clipboard to (read (POSIX file srcPath) as «class PNGf»)",
			"end run",
		}, "\n")
		cmd := exec.CommandContext(ctx, "osascript", "-e", script, "--", srcPath)
		cmd.Env = macUTF8Env()
		return cmd.Run()
	}

	if w.cfg.Platform == "linux" {
		if w.linuxCopyTool != "wl-copy" && w.linuxCopyTool != "xclip" {
			return ErrImageClipboardUnsupported
		}
		mt := strings.ToLower(strings.TrimSpace(mimeType))
		if mt == "" {
			mt = "image/png"
		}
		if !isSupportedLinuxImageMime(mt) {
			return errors.New("unsupported clipboard image mime type")
		}
		f, err := os.Open(filePath)
		if err != nil {
			return err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > MaxImageBytes {
			return errors.New("clipboard image exceeds size limit or is invalid")
		}
		var cmd *exec.Cmd
		switch w.linuxCopyTool {
		case "wl-copy":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath, "--type", mt)
		case "xclip":
			cmd = exec.CommandContext(ctx, w.linuxCopyPath, "-selection", "clipboard", "-t", mt, "-i")
		default:
			return ErrImageClipboardUnsupported
		}
		cmd.Stdin = f
		// Keep stdout/stderr detached (/dev/null) so wl-copy/xclip background holders never block exit.
		cmd.Stdout = nil
		cmd.Stderr = nil
		return cmd.Run()
	}

	cmd := exec.CommandContext(ctx, "powershell", "-STA", "-NoProfile", "-Command",
		`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img = [System.Drawing.Image]::FromFile($env:AB_CLIP_IN); try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }`)
	cmd.Env = append(os.Environ(), "AB_CLIP_IN="+filePath)
	return cmd.Run()
}

func runBoundedStdout(ctx context.Context, cancel context.CancelFunc, cmd *exec.Cmd, maxBytes int64) ([]byte, bool) {
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, false
	}
	if err := cmd.Start(); err != nil {
		return nil, false
	}
	data, readErr := io.ReadAll(io.LimitReader(stdout, maxBytes+1))
	if int64(len(data)) > maxBytes {
		cancel()
		_ = cmd.Wait()
		return nil, false
	}
	waitErr := cmd.Wait()
	if readErr != nil || waitErr != nil || ctx.Err() != nil {
		return nil, false
	}
	return data, true
}

func (w *Watcher) readLinuxTargets(ctx context.Context, cancel context.CancelFunc) (string, bool) {
	var cmd *exec.Cmd
	switch w.linuxReadTool {
	case "wl-paste":
		cmd = exec.CommandContext(ctx, w.linuxReadPath, "--list-types")
	case "xclip":
		cmd = exec.CommandContext(ctx, w.linuxReadPath, "-selection", "clipboard", "-o", "-t", "TARGETS")
	default:
		return "", false
	}
	data, ok := runBoundedStdout(ctx, cancel, cmd, maxTargetsBytes)
	if !ok {
		return "", false
	}
	return string(data), true
}

func (w *Watcher) readLinuxImageBytes(ctx context.Context, cancel context.CancelFunc, mime string) ([]byte, string, bool) {
	var cmd *exec.Cmd
	switch w.linuxReadTool {
	case "wl-paste":
		cmd = exec.CommandContext(ctx, w.linuxReadPath, "--type", mime)
	case "xclip":
		cmd = exec.CommandContext(ctx, w.linuxReadPath, "-selection", "clipboard", "-o", "-t", mime)
	default:
		return nil, "", false
	}
	data, ok := runBoundedStdout(ctx, cancel, cmd, MaxImageBytes)
	if !ok || len(data) == 0 || int64(len(data)) > MaxImageBytes {
		return nil, "", false
	}
	detectedMime, ext, valid := detectImageFormat(data)
	if !valid {
		return nil, "", false
	}
	_ = detectedMime
	return data, ext, true
}

func (w *Watcher) defaultReadText() string {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	var cmd *exec.Cmd
	if w.cfg.Platform == "darwin" {
		cmd = exec.CommandContext(ctx, "pbpaste")
		cmd.Env = macUTF8Env()
	} else if w.cfg.Platform == "windows" {
		cmd = exec.CommandContext(ctx, "powershell", "-NoProfile", "-Command",
			"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw")
	} else if w.cfg.Platform == "linux" {
		switch w.linuxReadTool {
		case "wl-paste":
			cmd = exec.CommandContext(ctx, w.linuxReadPath, "--no-newline")
		case "xclip":
			cmd = exec.CommandContext(ctx, w.linuxReadPath, "-selection", "clipboard", "-o")
		case "xsel":
			cmd = exec.CommandContext(ctx, w.linuxReadPath, "--clipboard", "--output")
		default:
			return ""
		}
	} else {
		return ""
	}
	data, ok := runBoundedStdout(ctx, cancel, cmd, MaxTextBytes)
	if !ok {
		return ""
	}
	return string(data)
}

func (w *Watcher) defaultReadImageSig() string {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if w.cfg.Platform == "darwin" {
		cmd := exec.CommandContext(ctx, "osascript", "-e", "clipboard info")
		cmd.Env = macUTF8Env()
		out, err := cmd.Output()
		if err != nil {
			return ""
		}
		desc, ok := ParseMacClipboardImageInfo(string(out))
		if !ok {
			return ""
		}
		return desc.Signature
	}
	if w.cfg.Platform == "windows" {
		cmd := exec.CommandContext(ctx, "powershell", "-STA", "-NoProfile", "-Command",
			`Add-Type -AssemblyName System.Windows.Forms; if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { Write-Output ("WIN:" + $img.Width + "x" + $img.Height + ":" + $img.RawFormat.Guid.ToString()); $img.Dispose() } }`)
		out, err := cmd.Output()
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(out))
	}
	if w.cfg.Platform == "linux" {
		if w.linuxReadTool != "wl-paste" && w.linuxReadTool != "xclip" {
			return ""
		}
		targets, ok := w.readLinuxTargets(ctx, cancel)
		if !ok {
			return ""
		}
		mime, _, ok := selectLinuxImageMime(targets)
		if !ok {
			return ""
		}
		imgCtx, imgCancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
		defer imgCancel()
		data, _, ok := w.readLinuxImageBytes(imgCtx, imgCancel, mime)
		if !ok {
			return ""
		}
		detectedMime, _, valid := detectImageFormat(data)
		if !valid {
			return ""
		}
		return fmt.Sprintf("LINUX:%s:%s", detectedMime, sha256Hex(data))
	}
	return ""
}

func (w *Watcher) defaultReadImageData(sig string) ([]byte, string, bool) {
	if w.cfg.Platform == "linux" {
		if w.linuxReadTool != "wl-paste" && w.linuxReadTool != "xclip" {
			return nil, "", false
		}
		ctx, cancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
		defer cancel()
		mime, _, ok := parseLinuxImageSig(sig)
		if !ok {
			targets, tOk := w.readLinuxTargets(ctx, cancel)
			if !tOk {
				return nil, "", false
			}
			mime, _, ok = selectLinuxImageMime(targets)
			if !ok {
				return nil, "", false
			}
		}
		data, ext, ok := w.readLinuxImageBytes(ctx, cancel, mime)
		if !ok {
			return nil, "", false
		}
		return data, fmt.Sprintf("screenshot_%d.%s", time.Now().UnixMilli(), ext), true
	}

	tmpDir, err := os.MkdirTemp("", "airbridge-clip-r-*")
	if err != nil {
		return nil, "", false
	}
	defer os.RemoveAll(tmpDir)
	_ = os.Chmod(tmpDir, 0o700)
	tmpRaw := filepath.Join(tmpDir, "read.raw")
	tmpPng := filepath.Join(tmpDir, "read.png")

	ctx, cancel := context.WithTimeout(context.Background(), DefaultWriteTimout)
	defer cancel()

	if w.cfg.Platform == "darwin" {
		parts := strings.SplitN(sig, ":", 2)
		appleClass := parts[0]
		if appleClass != "PNGf" && appleClass != "JPEG" && appleClass != "TIFF" {
			return nil, "", false
		}
		script := strings.Join([]string{
			"on run argv",
			"set targetPath to item 1 of argv",
			"set fRef to open for access (POSIX file targetPath) with write permission",
			"try",
			"set eof fRef to 0",
			fmt.Sprintf("set imgData to the clipboard as «class %s»", appleClass),
			"write imgData to fRef",
			"close access fRef",
			"on error errMsg number errNum",
			"try",
			"close access fRef",
			"end try",
			"error errMsg number errNum",
			"end try",
			"end run",
		}, "\n")
		cmd := exec.CommandContext(ctx, "osascript", "-e", script, "--", tmpRaw)
		cmd.Env = macUTF8Env()
		if err := cmd.Run(); err != nil {
			return nil, "", false
		}
		target := tmpRaw
		ext := "png"
		if appleClass == "JPEG" {
			ext = "jpg"
		} else if appleClass == "TIFF" {
			sips := exec.CommandContext(ctx, "/usr/bin/sips", "-s", "format", "png", tmpRaw, "--out", tmpPng)
			sips.Env = macUTF8Env()
			if err := sips.Run(); err != nil {
				return nil, "", false
			}
			target = tmpPng
		}
		data, ok := readBoundedFile(target, MaxImageBytes)
		if !ok {
			return nil, "", false
		}
		return data, fmt.Sprintf("screenshot_%d.%s", time.Now().UnixMilli(), ext), true
	}

	if w.cfg.Platform == "windows" {
		cmd := exec.CommandContext(ctx, "powershell", "-STA", "-NoProfile", "-Command",
			`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { $img.Save($env:AB_CLIP_OUT, [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose() } }`)
		cmd.Env = append(os.Environ(), "AB_CLIP_OUT="+tmpPng)
		if err := cmd.Run(); err != nil {
			return nil, "", false
		}
		data, ok := readBoundedFile(tmpPng, MaxImageBytes)
		if !ok {
			return nil, "", false
		}
		return data, fmt.Sprintf("screenshot_%d.png", time.Now().UnixMilli()), true
	}

	return nil, "", false
}

func readBoundedFile(filePath string, maxBytes int64) ([]byte, bool) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxBytes {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || int64(len(data)) > maxBytes || len(data) == 0 {
		return nil, false
	}
	return data, true
}

func macUTF8Env() []string {
	return append(os.Environ(), "LANG=en_US.UTF-8", "LC_CTYPE=UTF-8")
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

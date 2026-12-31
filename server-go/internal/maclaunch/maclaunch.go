package maclaunch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
)

const (
	defaultHealthAttempts = 24
	defaultHealthInterval = 250 * time.Millisecond
	maxErrBodySnippet     = 512
)

// Options configures dependency-injectable OS and HTTP interactions for
// `airbridge mac-launch`.
type Options struct {
	Platform       string
	HomeDir        string
	ExecPath       string
	Getenv         func(string) string
	HTTPClient     *http.Client
	HealthClient   *http.Client
	RunCmd         func(name string, args ...string) (string, error)
	StartEngine    func(binPath string, args []string, env []string, logFile *os.File) error
	FileExists     func(path string) bool
	Sleep          func(time.Duration)
	HealthAttempts int
	HealthInterval time.Duration
	Stdout         io.Writer
	Stderr         io.Writer
}

// ParsedArgs holds CLI flags and dropped paths passed to `airbridge mac-launch`.
type ParsedArgs struct {
	Hidden            bool
	NoTray            bool
	ClipboardText     string
	HasClipboardText  bool
	DropPaths         []string
	EnginePath        string
	DefaultUploadsDir string
	ShowHelp          bool
}

// ResolvedConfig captures the active runtime paths and network settings loaded
// via config.Load and persist.Load.
type ResolvedConfig struct {
	DataDir      string
	UploadsDir   string
	HTTPPort     int
	HTTPSPort    int
	HTTPSEnabled bool
}

// DropFailure records a single failed file upload or directory traversal.
type DropFailure struct {
	Path  string
	Stage string
	Err   error
}

func resolveDefaults(opts Options) Options {
	if strings.TrimSpace(opts.Platform) == "" {
		opts.Platform = runtime.GOOS
	}
	if opts.Stdout == nil {
		opts.Stdout = os.Stdout
	}
	if opts.Stderr == nil {
		opts.Stderr = os.Stderr
	}
	if opts.Getenv == nil {
		opts.Getenv = os.Getenv
	}
	if strings.TrimSpace(opts.HomeDir) == "" {
		opts.HomeDir, _ = os.UserHomeDir()
	}
	if strings.TrimSpace(opts.ExecPath) == "" {
		if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
			if resolved, symErr := filepath.EvalSymlinks(exe); symErr == nil && resolved != "" {
				exe = resolved
			}
			opts.ExecPath = exe
		}
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: 5 * time.Minute}
	}
	if opts.HealthClient == nil {
		opts.HealthClient = &http.Client{Timeout: 1 * time.Second}
	}
	if opts.HealthAttempts <= 0 {
		opts.HealthAttempts = defaultHealthAttempts
	}
	if opts.HealthInterval <= 0 {
		opts.HealthInterval = defaultHealthInterval
	}
	if opts.Sleep == nil {
		opts.Sleep = time.Sleep
	}
	return opts
}

func (o Options) runCmd(name string, args ...string) (string, error) {
	if o.RunCmd != nil {
		return o.RunCmd(name, args...)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	return string(out), err
}

func (o Options) fileExists(path string) bool {
	if o.FileExists != nil {
		return o.FileExists(path)
	}
	_, err := os.Stat(path)
	return err == nil
}

func (o Options) startEngine(binPath string, args []string, env []string, logFile *os.File) error {
	if o.StartEngine != nil {
		return o.StartEngine(binPath, args, env, logFile)
	}
	cmd := exec.Command(binPath, args...)
	cmd.Env = env
	if logFile != nil {
		cmd.Stdout = logFile
		cmd.Stderr = logFile
	}
	detachProcess(cmd)
	return cmd.Start()
}

// ParseArgs parses CLI arguments passed to `airbridge mac-launch`, preserving
// --hidden, --no-tray, --clipboard-text, -psn_* (ignored), and dropped paths.
func ParseArgs(args []string) (ParsedArgs, error) {
	var parsed ParsedArgs
	positionalOnly := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if positionalOnly {
			parsed.DropPaths = append(parsed.DropPaths, arg)
			continue
		}
		switch {
		case arg == "--":
			positionalOnly = true
		case arg == "-h" || arg == "--help":
			parsed.ShowHelp = true
		case arg == "--hidden":
			parsed.Hidden = true
		case arg == "--no-tray":
			parsed.NoTray = true
		case arg == "--clipboard-text":
			if i+1 >= len(args) {
				return parsed, errors.New("missing value for --clipboard-text")
			}
			i++
			parsed.ClipboardText = args[i]
			parsed.HasClipboardText = true
		case strings.HasPrefix(arg, "--clipboard-text="):
			parsed.ClipboardText = strings.TrimPrefix(arg, "--clipboard-text=")
			parsed.HasClipboardText = true
		case arg == "--engine":
			if i+1 >= len(args) {
				return parsed, errors.New("missing value for --engine")
			}
			i++
			parsed.EnginePath = args[i]
		case strings.HasPrefix(arg, "--engine="):
			parsed.EnginePath = strings.TrimPrefix(arg, "--engine=")
		case arg == "--default-uploads-dir":
			if i+1 >= len(args) {
				return parsed, errors.New("missing value for --default-uploads-dir")
			}
			i++
			parsed.DefaultUploadsDir = args[i]
		case strings.HasPrefix(arg, "--default-uploads-dir="):
			parsed.DefaultUploadsDir = strings.TrimPrefix(arg, "--default-uploads-dir=")
		case strings.HasPrefix(arg, "-psn_"):
			// macOS LaunchServices Process Serial Number argument; ignore.
		default:
			parsed.DropPaths = append(parsed.DropPaths, arg)
		}
	}
	return parsed, nil
}

// ResolveConfig loads runtime data/uploads directories and HTTP/HTTPS settings
// from config.Load and persist.Load, applying env overrides identically to the
// main AirBridge server.
func ResolveConfig(getenv func(string) string, defaultUploadsDir string) ResolvedConfig {
	if getenv == nil {
		getenv = os.Getenv
	}
	cfg := config.Load()

	snap, hasSnap, snapErr := persist.Load(cfg.DataDir)
	persisted := netinfo.DefaultNetworkSettings()
	if snapErr == nil && hasSnap && snap.NetworkSettings != nil {
		persisted = *snap.NetworkSettings
	} else {
		persisted.HTTPPort = cfg.Port
		persisted.HTTPSPort = cfg.HTTPSPort
		persisted.HTTPSEnabled = !cfg.DisableTLS
	}

	startupNet := netinfo.ResolveStartupNetworkConfig(getenv, persisted)

	uploadsDir := cfg.UploadsDir
	if strings.TrimSpace(getenv("AIRBRIDGE_UPLOADS_DIR")) == "" {
		if snapErr == nil && hasSnap && strings.TrimSpace(snap.VaultDestination) != "" {
			uploadsDir = strings.TrimSpace(snap.VaultDestination)
		} else if strings.TrimSpace(uploadsDir) == "" && strings.TrimSpace(defaultUploadsDir) != "" {
			uploadsDir = strings.TrimSpace(defaultUploadsDir)
		}
	}

	return ResolvedConfig{
		DataDir:      cfg.DataDir,
		UploadsDir:   uploadsDir,
		HTTPPort:     startupNet.HTTPPort,
		HTTPSPort:    startupNet.HTTPSPort,
		HTTPSEnabled: startupNet.HTTPSEnabled,
	}
}

func ensureLogFile(homeDir string) (string, error) {
	base := strings.TrimSpace(homeDir)
	if base == "" {
		base = "."
	}
	logDir := filepath.Join(base, "Library", "Logs", "AirBridge")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return "", fmt.Errorf("create log dir %q: %w", logDir, err)
	}
	if err := os.Chmod(logDir, 0o700); err != nil {
		return "", fmt.Errorf("chmod 0700 log dir %q: %w", logDir, err)
	}
	return filepath.Join(logDir, "airbridge.log"), nil
}

func appendStructuredLog(logPath, level, event string, kv ...string) {
	if strings.TrimSpace(logPath) == "" {
		return
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	defer func() { _ = f.Close() }()

	var b strings.Builder
	b.WriteString(time.Now().UTC().Format(time.RFC3339))
	b.WriteString(" [mac-launch] level=")
	b.WriteString(level)
	b.WriteString(" event=")
	b.WriteString(event)
	for i := 0; i+1 < len(kv); i += 2 {
		b.WriteByte(' ')
		b.WriteString(kv[i])
		b.WriteByte('=')
		b.WriteString(fmt.Sprintf("%q", kv[i+1]))
	}
	b.WriteByte('\n')
	_, _ = f.WriteString(b.String())
}

const notifyAppleScript = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`

func notifyUser(opts Options, title, message string) {
	if strings.TrimSpace(title) == "" {
		title = "AirBridge"
	}
	_, _ = opts.runCmd("osascript", "-e", notifyAppleScript, title, message)
}

func isServerHealthy(client *http.Client, httpPort int) bool {
	if httpPort <= 0 {
		return false
	}
	healthURL := fmt.Sprintf("http://127.0.0.1:%d/api/health", httpPort)
	resp, err := client.Get(healthURL)
	if err == nil {
		status := resp.StatusCode
		_ = resp.Body.Close()
		if status == http.StatusOK {
			return true
		}
		if status != http.StatusNotFound {
			return false
		}
	} else {
		return false
	}

	// Fallback for Node.js server checkouts that expose /api/info without /api/health.
	infoURL := fmt.Sprintf("http://127.0.0.1:%d/api/info", httpPort)
	infoResp, infoErr := client.Get(infoURL)
	if infoErr != nil {
		return false
	}
	_ = infoResp.Body.Close()
	return infoResp.StatusCode == http.StatusOK
}

func buildEngineEnv(baseEnv []string, dataDir, uploadsDir string, hasExplicitUploadsEnv bool) []string {
	overrides := map[string]string{
		"AUTO_OPEN":          "false",
		"AIRBRIDGE_DATA_DIR": dataDir,
	}
	if hasExplicitUploadsEnv && strings.TrimSpace(uploadsDir) != "" {
		overrides["AIRBRIDGE_UPLOADS_DIR"] = uploadsDir
	}

	out := make([]string, 0, len(baseEnv)+len(overrides))
	seen := make(map[string]bool, len(overrides))
	for _, kv := range baseEnv {
		key, _, hasEq := strings.Cut(kv, "=")
		if hasEq {
			if val, ok := overrides[key]; ok {
				out = append(out, key+"="+val)
				seen[key] = true
				continue
			}
		}
		out = append(out, kv)
	}
	for k, v := range overrides {
		if !seen[k] {
			out = append(out, k+"="+v)
		}
	}
	return out
}

func ensureServerRunning(opts Options, cfg ResolvedConfig, parsed ParsedArgs, logPath string) error {
	if isServerHealthy(opts.HealthClient, cfg.HTTPPort) {
		return nil
	}

	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		appendStructuredLog(logPath, "error", "mkdir_data_failed", "dir", cfg.DataDir, "error", err.Error())
	}
	if strings.TrimSpace(cfg.UploadsDir) != "" {
		if err := os.MkdirAll(cfg.UploadsDir, 0o755); err != nil {
			appendStructuredLog(logPath, "error", "mkdir_uploads_failed", "dir", cfg.UploadsDir, "error", err.Error())
		}
	}

	binPath := strings.TrimSpace(parsed.EnginePath)
	if binPath == "" {
		binPath = opts.ExecPath
	}
	if binPath == "" {
		err := errors.New("could not resolve AirBridge executable path")
		appendStructuredLog(logPath, "error", "engine_path_missing", "error", err.Error())
		notifyUser(opts, "AirBridge", "Could not start AirBridge: executable path not found.")
		return err
	}

	engineArgs := []string{"--hidden"}
	if parsed.NoTray {
		engineArgs = append(engineArgs, "--no-tray")
	}

	hasExplicitUploads := strings.TrimSpace(opts.Getenv("AIRBRIDGE_UPLOADS_DIR")) != ""
	engineEnv := buildEngineEnv(os.Environ(), cfg.DataDir, cfg.UploadsDir, hasExplicitUploads)

	var logFile *os.File
	if logPath != "" {
		if f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
			logFile = f
			defer func() { _ = logFile.Close() }()
		}
	}

	if err := opts.startEngine(binPath, engineArgs, engineEnv, logFile); err != nil {
		appendStructuredLog(logPath, "error", "engine_start_failed", "bin", binPath, "error", err.Error())
		notifyUser(opts, "AirBridge", fmt.Sprintf("Failed to start AirBridge server: %v", err))
		return fmt.Errorf("start engine %q: %w", binPath, err)
	}

	for attempt := 0; attempt < opts.HealthAttempts; attempt++ {
		if isServerHealthy(opts.HealthClient, cfg.HTTPPort) {
			return nil
		}
		opts.Sleep(opts.HealthInterval)
	}

	err := fmt.Errorf("AirBridge server did not become healthy on port %d within %s", cfg.HTTPPort, time.Duration(opts.HealthAttempts)*opts.HealthInterval)
	appendStructuredLog(logPath, "error", "startup_timeout", "port", fmt.Sprintf("%d", cfg.HTTPPort), "error", err.Error())
	notifyUser(opts, "AirBridge", fmt.Sprintf("AirBridge did not start in time on port %d. Check airbridge.log for details.", cfg.HTTPPort))
	return err
}

func readErrorSnippet(r io.Reader) string {
	if r == nil {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(r, maxErrBodySnippet))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func postClipboard(client *http.Client, httpPort int, text string) error {
	body, err := json.Marshal(struct {
		Text string `json:"text"`
		From string `json:"from"`
	}{
		Text: text,
		From: "macOS Services",
	})
	if err != nil {
		return fmt.Errorf("encode clipboard payload: %w", err)
	}

	endpoint := fmt.Sprintf("http://127.0.0.1:%d/api/clipboard", httpPort)
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build clipboard request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("POST /api/clipboard: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := readErrorSnippet(resp.Body)
		if snippet != "" {
			return fmt.Errorf("POST /api/clipboard returned HTTP %d: %s", resp.StatusCode, snippet)
		}
		return fmt.Errorf("POST /api/clipboard returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func uploadFile(client *http.Client, httpPort int, absPath, relPath string) error {
	f, err := os.Open(absPath)
	if err != nil {
		return fmt.Errorf("open %q: %w", absPath, err)
	}
	defer func() { _ = f.Close() }()

	pathsJSON, err := json.Marshal([]string{relPath})
	if err != nil {
		return fmt.Errorf("encode paths metadata: %w", err)
	}

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	contentType := mw.FormDataContentType()

	writeErrCh := make(chan error, 1)
	go func() {
		defer func() { _ = pw.Close() }()
		if err := mw.WriteField("paths", string(pathsJSON)); err != nil {
			_ = pw.CloseWithError(err)
			writeErrCh <- err
			return
		}
		part, err := mw.CreateFormFile("files", filepath.Base(absPath))
		if err != nil {
			_ = pw.CloseWithError(err)
			writeErrCh <- err
			return
		}
		if _, err := io.Copy(part, f); err != nil {
			_ = pw.CloseWithError(err)
			writeErrCh <- err
			return
		}
		if err := mw.Close(); err != nil {
			_ = pw.CloseWithError(err)
			writeErrCh <- err
			return
		}
		writeErrCh <- nil
	}()

	endpoint := fmt.Sprintf("http://127.0.0.1:%d/api/upload", httpPort)
	req, err := http.NewRequest(http.MethodPost, endpoint, pr)
	if err != nil {
		_ = pr.Close()
		<-writeErrCh
		return fmt.Errorf("build upload request: %w", err)
	}
	req.Header.Set("Content-Type", contentType)

	resp, reqErr := client.Do(req)
	writeErr := <-writeErrCh
	if reqErr != nil {
		return fmt.Errorf("POST /api/upload for %q: %w", relPath, reqErr)
	}
	defer func() { _ = resp.Body.Close() }()
	if writeErr != nil {
		return fmt.Errorf("stream multipart body for %q: %w", relPath, writeErr)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := readErrorSnippet(resp.Body)
		if snippet != "" {
			return fmt.Errorf("POST /api/upload for %q returned HTTP %d: %s", relPath, resp.StatusCode, snippet)
		}
		return fmt.Errorf("POST /api/upload for %q returned HTTP %d", relPath, resp.StatusCode)
	}
	return nil
}

func uploadDroppedPaths(client *http.Client, httpPort int, dropPaths []string, logPath string) (total int, failures []DropFailure) {
	for _, rawItem := range dropPaths {
		info, err := os.Stat(rawItem)
		if err != nil {
			total++
			appendStructuredLog(logPath, "error", "drop_stat_failed", "path", rawItem, "error", err.Error())
			failures = append(failures, DropFailure{Path: rawItem, Stage: "stat", Err: err})
			continue
		}
		if !info.IsDir() {
			total++
			rel := filepath.Base(rawItem)
			if err := uploadFile(client, httpPort, rawItem, rel); err != nil {
				appendStructuredLog(logPath, "error", "upload_failed", "path", rawItem, "rel", rel, "error", err.Error())
				failures = append(failures, DropFailure{Path: rawItem, Stage: "upload", Err: err})
			}
			continue
		}

		cleanDir := filepath.Clean(rawItem)
		baseDir := filepath.Base(cleanDir)
		_ = filepath.WalkDir(cleanDir, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				total++
				appendStructuredLog(logPath, "error", "folder_walk_failed", "path", path, "error", walkErr.Error())
				failures = append(failures, DropFailure{Path: path, Stage: "walk", Err: walkErr})
				return nil
			}
			if d.IsDir() {
				return nil
			}
			if !d.Type().IsRegular() {
				// Follow symlinks to regular files if applicable, skip sockets/pipes.
				fi, statErr := os.Stat(path)
				if statErr != nil || !fi.Mode().IsRegular() {
					return nil
				}
			}
			subRel, relErr := filepath.Rel(cleanDir, path)
			if relErr != nil {
				total++
				appendStructuredLog(logPath, "error", "folder_rel_failed", "path", path, "error", relErr.Error())
				failures = append(failures, DropFailure{Path: path, Stage: "walk", Err: relErr})
				return nil
			}
			total++
			rel := filepath.ToSlash(filepath.Join(baseDir, subRel))
			if err := uploadFile(client, httpPort, path, rel); err != nil {
				appendStructuredLog(logPath, "error", "upload_failed", "path", path, "rel", rel, "error", err.Error())
				failures = append(failures, DropFailure{Path: path, Stage: "upload", Err: err})
			}
			return nil
		})
	}
	return total, failures
}

// Run executes the `airbridge mac-launch` CLI subcommand.
func Run(args []string, opts Options) error {
	opts = resolveDefaults(opts)
	parsed, err := ParseArgs(args)
	if err != nil {
		return err
	}
	if parsed.ShowHelp {
		fmt.Fprintln(opts.Stdout, "Usage: airbridge mac-launch [--hidden] [--no-tray] [--clipboard-text <text>] [files/folders...]")
		return nil
	}

	logPath, logErr := ensureLogFile(opts.HomeDir)
	if logErr != nil {
		fmt.Fprintf(opts.Stderr, "warning: failed to prepare log directory: %v\n", logErr)
	}

	cfg := ResolveConfig(opts.Getenv, parsed.DefaultUploadsDir)

	if err := ensureServerRunning(opts, cfg, parsed, logPath); err != nil {
		return err
	}

	var firstErr error
	if parsed.HasClipboardText && parsed.ClipboardText != "" {
		if err := postClipboard(opts.HTTPClient, cfg.HTTPPort, parsed.ClipboardText); err != nil {
			appendStructuredLog(logPath, "error", "clipboard_failed", "port", fmt.Sprintf("%d", cfg.HTTPPort), "error", err.Error())
			notifyUser(opts, "AirBridge", "Failed to send text to AirBridge clipboard. Check airbridge.log for details.")
			firstErr = err
		}
	}

	if len(parsed.DropPaths) > 0 {
		total, failures := uploadDroppedPaths(opts.HTTPClient, cfg.HTTPPort, parsed.DropPaths, logPath)
		if len(failures) > 0 {
			var msg string
			if len(failures) == 1 && total == 1 {
				msg = fmt.Sprintf("Failed to upload %s to AirBridge. Check airbridge.log for details.", filepath.Base(failures[0].Path))
			} else {
				msg = fmt.Sprintf("Failed to upload %d of %d items to AirBridge. Check airbridge.log for details.", len(failures), total)
			}
			notifyUser(opts, "AirBridge", msg)
			if firstErr == nil {
				firstErr = failures[0].Err
			}
		}
	}

	if parsed.Hidden {
		return firstErr
	}

	primaryURL := fmt.Sprintf("http://localhost:%d", cfg.HTTPPort)
	info, _ := FetchServerInfo(opts.HealthClient, cfg.HTTPPort)
	origins := BuildCandidateOrigins(primaryURL, info, cfg.HTTPPort, cfg.HTTPSPort, cfg.HTTPSEnabled)
	if err := FocusOrOpenBrowser(opts, primaryURL, origins); err != nil {
		appendStructuredLog(logPath, "error", "browser_focus_failed", "url", primaryURL, "error", err.Error())
		if firstErr == nil {
			firstErr = err
		}
	}

	return firstErr
}

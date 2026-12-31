package maclaunch

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/persist"
)

func TestParseArgs(t *testing.T) {
	parsed, err := ParseArgs([]string{
		"-psn_0_98765",
		"--hidden",
		"--no-tray",
		"--clipboard-text", "hello world",
		"/tmp/file1.txt",
		"--",
		"-weird-name.txt",
	})
	if err != nil {
		t.Fatalf("ParseArgs failed: %v", err)
	}
	if !parsed.Hidden || !parsed.NoTray {
		t.Fatalf("expected Hidden and NoTray true, got %+v", parsed)
	}
	if !parsed.HasClipboardText || parsed.ClipboardText != "hello world" {
		t.Fatalf("unexpected clipboard text: %+v", parsed)
	}
	if len(parsed.DropPaths) != 2 || parsed.DropPaths[0] != "/tmp/file1.txt" || parsed.DropPaths[1] != "-weird-name.txt" {
		t.Fatalf("unexpected drop paths: %+v", parsed.DropPaths)
	}

	parsedEq, err := ParseArgs([]string{"--clipboard-text=inline value", "--engine=/opt/airbridge"})
	if err != nil {
		t.Fatalf("ParseArgs inline failed: %v", err)
	}
	if parsedEq.ClipboardText != "inline value" || parsedEq.EnginePath != "/opt/airbridge" {
		t.Fatalf("unexpected inline parsed values: %+v", parsedEq)
	}

	if _, err := ParseArgs([]string{"--clipboard-text"}); err == nil {
		t.Fatalf("expected error for missing --clipboard-text value")
	}
}

func TestResolveConfigDynamicPortsFromConfigJSON(t *testing.T) {
	dataDir := t.TempDir()
	customVault := filepath.Join(t.TempDir(), "custom-vault")

	ns := netinfo.NetworkSettings{
		HTTPPort:     6161,
		HTTPSPort:    6543,
		HTTPSEnabled: true,
	}
	if err := persist.SaveConfig(dataDir, persist.ConfigSnapshot{
		NetworkSettings:  &ns,
		VaultDestination: customVault,
	}); err != nil {
		t.Fatalf("SaveConfig failed: %v", err)
	}

	t.Setenv("AIRBRIDGE_DATA_DIR", dataDir)
	t.Setenv("AIRBRIDGE_UPLOADS_DIR", "")
	t.Setenv("PORT", "")
	t.Setenv("HTTPS_PORT", "")
	t.Setenv("DISABLE_HTTPS", "")

	resolved := ResolveConfig(os.Getenv, "")
	if resolved.HTTPPort != 6161 || resolved.HTTPSPort != 6543 || !resolved.HTTPSEnabled {
		t.Fatalf("expected dynamic ports 6161/6543 HTTPS=true, got %+v", resolved)
	}
	if resolved.UploadsDir != customVault {
		t.Fatalf("expected persisted vaultDestination %q, got %q", customVault, resolved.UploadsDir)
	}

	// Update config.json again to simulate Settings port change without reinstalling app bundle.
	ns.HTTPPort = 7272
	ns.HTTPSPort = 7643
	ns.HTTPSEnabled = false
	if err := persist.SaveConfig(dataDir, persist.ConfigSnapshot{
		NetworkSettings: &ns,
	}); err != nil {
		t.Fatalf("SaveConfig update failed: %v", err)
	}

	resolved2 := ResolveConfig(os.Getenv, "")
	if resolved2.HTTPPort != 7272 || resolved2.HTTPSPort != 7643 || resolved2.HTTPSEnabled {
		t.Fatalf("expected updated ports 7272/7643 HTTPS=false, got %+v", resolved2)
	}

	// Env overrides take precedence over persisted config.json.
	t.Setenv("PORT", "8081")
	t.Setenv("HTTPS_PORT", "8444")
	t.Setenv("DISABLE_HTTPS", "0")
	resolvedEnv := ResolveConfig(os.Getenv, "")
	if resolvedEnv.HTTPPort != 8081 || resolvedEnv.HTTPSPort != 8444 || !resolvedEnv.HTTPSEnabled {
		t.Fatalf("expected env override ports 8081/8444 HTTPS=true, got %+v", resolvedEnv)
	}
}

func TestBuildCandidateOrigins(t *testing.T) {
	httpsPort := 5443
	info := &ServerInfo{
		PrimaryIP: "192.168.1.42",
		AllIPs: []netinfo.InterfaceEntry{
			{Interface: "en0", Address: "192.168.1.42"},
			{Interface: "en1", Address: "10.0.0.15"},
		},
		Port:          5050,
		HTTPSPort:     &httpsPort,
		URL:           "http://192.168.1.42:5050",
		HTTPSURL:      "https://192.168.1.42:5443",
		LocalHostname: "macbook.local",
	}

	origins := BuildCandidateOrigins("http://localhost:5050", info, 5050, 5443, true)
	want := []string{
		"http://localhost:5050",
		"http://127.0.0.1:5050",
		"https://localhost:5443",
		"https://127.0.0.1:5443",
		"http://192.168.1.42:5050",
		"https://192.168.1.42:5443",
		"http://10.0.0.15:5050",
		"https://10.0.0.15:5443",
		"http://macbook.local:5050",
		"https://macbook.local:5443",
	}
	originSet := make(map[string]bool, len(origins))
	for _, o := range origins {
		if originSet[o] {
			t.Fatalf("duplicate origin %q in %v", o, origins)
		}
		originSet[o] = true
	}
	for _, w := range want {
		if !originSet[w] {
			t.Errorf("missing expected candidate origin %q in %v", w, origins)
		}
	}
}

func TestRunUploadsSingleFileAndRecursiveFolderAndClipboard(t *testing.T) {
	var mu sync.Mutex
	uploaded := make(map[string]string)
	var clipPayloads []struct {
		Text string `json:"text"`
		From string `json:"from"`
	}

	var port int
	httpsPort := 5443
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/info":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(ServerInfo{
				PrimaryIP:     "192.168.1.77",
				AllIPs:        []netinfo.InterfaceEntry{{Address: "192.168.1.77"}},
				Port:          port,
				HTTPSPort:     &httpsPort,
				URL:           "http://192.168.1.77:" + strconv.Itoa(port),
				HTTPSURL:      "https://192.168.1.77:5443",
				LocalHostname: "studio.local",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/upload":
			mr, err := r.MultipartReader()
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			var pathsList []string
			fileIdx := 0
			for {
				part, err := mr.NextPart()
				if errors.Is(err, io.EOF) {
					break
				}
				if err != nil {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				data, _ := io.ReadAll(part)
				_ = part.Close()
				if part.FileName() == "" {
					if part.FormName() == "paths" {
						_ = json.Unmarshal(data, &pathsList)
					}
					continue
				}
				rel := part.FileName()
				if fileIdx < len(pathsList) && pathsList[fileIdx] != "" {
					rel = pathsList[fileIdx]
				}
				fileIdx++
				mu.Lock()
				uploaded[rel] = string(data)
				mu.Unlock()
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/clipboard":
			var body struct {
				Text string `json:"text"`
				From string `json:"from"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			mu.Lock()
			clipPayloads = append(clipPayloads, body)
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"success":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	port, _ = strconv.Atoi(u.Port())

	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	ns := netinfo.NetworkSettings{HTTPPort: port, HTTPSPort: httpsPort, HTTPSEnabled: true}
	if err := persist.SaveConfig(dataDir, persist.ConfigSnapshot{NetworkSettings: &ns}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AIRBRIDGE_DATA_DIR", dataDir)
	t.Setenv("PORT", "")
	t.Setenv("HTTPS_PORT", "")
	t.Setenv("DISABLE_HTTPS", "")

	// Prepare dropped file and nested folder.
	dropFile := filepath.Join(root, "hello.txt")
	if err := os.WriteFile(dropFile, []byte("single-file-body"), 0o644); err != nil {
		t.Fatal(err)
	}
	nestedDir := filepath.Join(root, "Project", "sub")
	if err := os.MkdirAll(nestedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nestedDir, "notes.md"), []byte("nested-body"), 0o644); err != nil {
		t.Fatal(err)
	}

	var focusedArgs []string
	opts := Options{
		HomeDir: root,
		RunCmd: func(name string, args ...string) (string, error) {
			if name == "pgrep" && len(args) >= 2 && strings.Contains(args[1], "Google Chrome") {
				return "1234", nil
			}
			if name == "osascript" {
				focusedArgs = append([]string{}, args...)
				return "focused", nil
			}
			return "", errors.New("not running")
		},
	}

	err := Run([]string{
		"-psn_0_12345",
		"--clipboard-text", "Hello \"AirBridge\"\nLine 2",
		dropFile,
		filepath.Join(root, "Project"),
	}, opts)
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if uploaded["hello.txt"] != "single-file-body" {
		t.Errorf("expected hello.txt uploaded, got %+v", uploaded)
	}
	if uploaded["Project/sub/notes.md"] != "nested-body" {
		t.Errorf("expected Project/sub/notes.md uploaded, got %+v", uploaded)
	}
	if len(clipPayloads) != 1 || clipPayloads[0].Text != "Hello \"AirBridge\"\nLine 2" || clipPayloads[0].From != "macOS Services" {
		t.Errorf("unexpected clipboard payloads: %+v", clipPayloads)
	}

	// Verify log directory mode is 0700 on Unix.
	if runtime.GOOS != "windows" {
		logDirInfo, err := os.Stat(filepath.Join(root, "Library", "Logs", "AirBridge"))
		if err != nil {
			t.Fatalf("expected log directory created: %v", err)
		}
		if perm := logDirInfo.Mode().Perm(); perm != 0o700 {
			t.Errorf("log dir permissions = %o, want 0700", perm)
		}
	}

	// Verify browser focus received HTTP, HTTPS, and LAN origins.
	joinedFocus := strings.Join(focusedArgs, " ")
	for _, wantOrigin := range []string{
		"http://localhost:" + strconv.Itoa(port),
		"http://127.0.0.1:" + strconv.Itoa(port),
		"https://localhost:5443",
		"http://192.168.1.77:" + strconv.Itoa(port),
		"https://192.168.1.77:5443",
	} {
		if !strings.Contains(joinedFocus, wantOrigin) {
			t.Errorf("expected osascript focus args to include %q, got %v", wantOrigin, focusedArgs)
		}
	}
}

func TestRunLogsAndNotifiesOnUploadAndClipboardErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/health":
			w.WriteHeader(http.StatusOK)
		case "/api/upload":
			http.Error(w, "disk full", http.StatusInsufficientStorage)
		case "/api/clipboard":
			http.Error(w, "clipboard disabled", http.StatusForbidden)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())

	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	t.Setenv("AIRBRIDGE_DATA_DIR", dataDir)
	t.Setenv("PORT", strconv.Itoa(port))

	dropFile := filepath.Join(root, "fail.bin")
	if err := os.WriteFile(dropFile, []byte("data"), 0o644); err != nil {
		t.Fatal(err)
	}
	missingPath := filepath.Join(root, "does-not-exist.txt")

	var notifications []string
	opts := Options{
		HomeDir: root,
		RunCmd: func(name string, args ...string) (string, error) {
			if name == "osascript" && len(args) >= 4 && strings.Contains(args[1], "display notification") {
				notifications = append(notifications, args[2]+": "+args[3])
				return "", nil
			}
			return "", errors.New("not running")
		},
	}

	err := Run([]string{"--hidden", "--clipboard-text", "secret", dropFile, missingPath}, opts)
	if err == nil {
		t.Fatalf("expected error when clipboard and uploads fail")
	}

	if len(notifications) != 2 {
		t.Fatalf("expected 2 notifications (clipboard + uploads), got %d: %v", len(notifications), notifications)
	}

	logBytes, err := os.ReadFile(filepath.Join(root, "Library", "Logs", "AirBridge", "airbridge.log"))
	if err != nil {
		t.Fatalf("expected structured airbridge.log: %v", err)
	}
	logText := string(logBytes)
	for _, want := range []string{
		"event=clipboard_failed",
		"HTTP 403",
		"event=upload_failed",
		"HTTP 507",
		"event=drop_stat_failed",
	} {
		if !strings.Contains(logText, want) {
			t.Errorf("expected airbridge.log to contain %q, got:\n%s", want, logText)
		}
	}
}

func TestRunStartsEngineAndNotifiesOnStartupTimeout(t *testing.T) {
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	t.Setenv("AIRBRIDGE_DATA_DIR", dataDir)
	// Use a port unlikely to be listening by binding and immediately closing.
	closedSrv := httptest.NewServer(http.NewServeMux())
	u, _ := url.Parse(closedSrv.URL)
	deadPort, _ := strconv.Atoi(u.Port())
	closedSrv.Close()
	t.Setenv("PORT", strconv.Itoa(deadPort))

	var startedBin string
	var startedArgs []string
	var startedEnv []string
	var notifications []string

	opts := Options{
		HomeDir:        root,
		ExecPath:       "/usr/local/bin/airbridge",
		HealthAttempts: 2,
		HealthInterval: 1 * time.Millisecond,
		Sleep:          func(time.Duration) {},
		StartEngine: func(binPath string, args []string, env []string, logFile *os.File) error {
			startedBin = binPath
			startedArgs = append([]string{}, args...)
			startedEnv = append([]string{}, env...)
			return nil
		},
		RunCmd: func(name string, args ...string) (string, error) {
			if name == "osascript" && len(args) >= 4 && strings.Contains(args[1], "display notification") {
				notifications = append(notifications, args[3])
				return "", nil
			}
			return "", nil
		},
	}

	err := Run([]string{"--hidden", "--no-tray"}, opts)
	if err == nil {
		t.Fatalf("expected startup timeout error")
	}
	if startedBin != "/usr/local/bin/airbridge" {
		t.Fatalf("expected engine %q started, got %q", "/usr/local/bin/airbridge", startedBin)
	}
	if strings.Join(startedArgs, " ") != "--hidden --no-tray" {
		t.Fatalf("expected engine args '--hidden --no-tray', got %v", startedArgs)
	}
	envJoined := strings.Join(startedEnv, "\n")
	if !strings.Contains(envJoined, "AUTO_OPEN=false") || !strings.Contains(envJoined, "AIRBRIDGE_DATA_DIR="+dataDir) {
		t.Fatalf("expected AUTO_OPEN=false and AIRBRIDGE_DATA_DIR in engine env")
	}
	if len(notifications) != 1 || !strings.Contains(notifications[0], "did not start in time") {
		t.Fatalf("expected startup timeout notification, got %v", notifications)
	}
	logBytes, err := os.ReadFile(filepath.Join(root, "Library", "Logs", "AirBridge", "airbridge.log"))
	if err != nil {
		t.Fatalf("expected airbridge.log on timeout: %v", err)
	}
	if !strings.Contains(string(logBytes), "event=startup_timeout") {
		t.Fatalf("expected event=startup_timeout in log, got:\n%s", string(logBytes))
	}
}

func TestFocusOrOpenBrowserOpensVisibleChromeWindowWhenRunningWithoutTab(t *testing.T) {
	root := t.TempDir()
	var cmds []string
	opts := Options{
		HomeDir: root,
		FileExists: func(path string) bool {
			return path == "/Applications/Google Chrome.app"
		},
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			if name == "pgrep" && len(args) >= 2 && strings.Contains(args[1], "Google Chrome") {
				return "4242", nil
			}
			if name == "osascript" {
				// Simulate Chrome running with no AirBridge tab.
				return "", nil
			}
			return "", nil
		},
	}

	origins := []string{
		"http://localhost:5050",
		"https://localhost:5443",
		"https://192.168.1.50:5443",
	}
	if err := FocusOrOpenBrowser(opts, "http://localhost:5050", origins); err != nil {
		t.Fatalf("FocusOrOpenBrowser failed: %v", err)
	}

	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, "open -n -a /Applications/Google Chrome.app --args") {
		t.Fatalf("expected open -n -a Google Chrome.app when Chrome is already running with no AirBridge tab, got:\n%s", joined)
	}
	if !strings.Contains(joined, "--app=http://localhost:5050") {
		t.Fatalf("expected --app=http://localhost:5050 in open args, got:\n%s", joined)
	}
}

func TestFocusOrOpenBrowserMatchesSafariHTTPSOrLANTab(t *testing.T) {
	root := t.TempDir()
	var openCalled bool
	var safariArgs []string
	opts := Options{
		HomeDir: root,
		RunCmd: func(name string, args ...string) (string, error) {
			if name == "open" {
				openCalled = true
				return "", nil
			}
			if name == "pgrep" && len(args) >= 2 && strings.Contains(args[1], "Safari.app") {
				return "9001", nil
			}
			if name == "osascript" {
				safariArgs = append([]string{}, args...)
				return "focused", nil
			}
			return "", errors.New("not running")
		},
	}

	origins := []string{"http://localhost:5050", "https://192.168.1.50:5443"}
	if err := FocusOrOpenBrowser(opts, "http://localhost:5050", origins); err != nil {
		t.Fatalf("FocusOrOpenBrowser Safari failed: %v", err)
	}
	if openCalled {
		t.Fatalf("expected open NOT to be called when Safari focused an existing tab")
	}
	if !strings.Contains(strings.Join(safariArgs, " "), "https://192.168.1.50:5443") {
		t.Fatalf("expected Safari osascript to receive HTTPS LAN origin, got %v", safariArgs)
	}
}

func TestRunHelpOutput(t *testing.T) {
	var stdout bytes.Buffer
	if err := Run([]string{"--help"}, Options{Stdout: &stdout}); err != nil {
		t.Fatalf("Run --help failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "airbridge mac-launch") {
		t.Fatalf("unexpected help output: %s", stdout.String())
	}
}

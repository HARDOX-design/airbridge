package installer

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/autostart"
	"github.com/ursishant/airbridge/server-go/internal/config"
	"github.com/ursishant/airbridge/server-go/internal/persist"
	"github.com/ursishant/airbridge/server-go/internal/security"
)

func TestRunInstallSeedsConfigAndPreservesExistingState(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	dataDir := filepath.Join(root, "data")
	uploadsDir := filepath.Join(root, "uploads")
	binPath := filepath.Join(root, "bin", "airbridge")
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("bin"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Pre-seed existing persisted security state to ensure upgrades preserve it.
	if err := persist.SaveConfig(dataDir, persist.ConfigSnapshot{
		OfficeSecurity:  security.OfficeConfig{Enabled: true},
		ApprovedDevices: []string{"dev-1"},
	}); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	opts := Options{
		Platform: "linux",
		HomeDir:  home,
		PathEnv:  "/usr/bin:/bin",
		ExecPath: binPath,
		Stdout:   &stdout,
		Stderr:   &stderr,
		RunCmd: func(name string, args ...string) (string, error) {
			return "", nil
		},
	}

	err := RunInstall([]string{
		"--port", "6161",
		"--https-port", "6543",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
		"--no-autostart",
		"--no-open",
	}, opts)
	if err != nil {
		t.Fatalf("RunInstall failed: %v (stderr: %s)", err, stderr.String())
	}

	// Verify persist.Load reads seeded NetworkSettings and preserves OfficeSecurity.
	snap, ok, err := persist.Load(dataDir)
	if err != nil || !ok {
		t.Fatalf("persist.Load failed: ok=%v err=%v", ok, err)
	}
	if snap.NetworkSettings == nil || snap.NetworkSettings.HTTPPort != 6161 || snap.NetworkSettings.HTTPSPort != 6543 {
		t.Fatalf("unexpected NetworkSettings: %+v", snap.NetworkSettings)
	}
	if !snap.OfficeSecurity.Enabled || len(snap.ApprovedDevices) != 1 || snap.ApprovedDevices[0] != "dev-1" {
		t.Fatalf("expected existing security settings preserved, got %+v", snap)
	}

	// Verify config.Load reads top-level port/httpsPort/uploadsDir too.
	t.Setenv("AIRBRIDGE_DATA_DIR", dataDir)
	t.Setenv("PORT", "")
	t.Setenv("HTTPS_PORT", "")
	t.Setenv("AIRBRIDGE_UPLOADS_DIR", "")
	cfg := config.Load()
	if cfg.Port != 6161 || cfg.HTTPSPort != 6543 || cfg.UploadsDir != uploadsDir {
		t.Fatalf("unexpected config.Load result: %+v", cfg)
	}

	// Verify --no-autostart output prints manual start and PATH guidance.
	out := stdout.String()
	if !strings.Contains(out, "Not running") {
		t.Fatalf("expected 'Not running' status under --no-autostart, got:\n%s", out)
	}
	if !strings.Contains(out, "Start:") || !strings.Contains(out, binPath) {
		t.Fatalf("expected manual start command in output, got:\n%s", out)
	}
	if !strings.Contains(out, "export PATH=") {
		t.Fatalf("expected PATH export guidance when binDir not in PATH, got:\n%s", out)
	}
	if !strings.Contains(out, "(once started)") {
		t.Fatalf("expected '(once started)' qualifier for Host URL, got:\n%s", out)
	}
}

func TestRunInstallAndUninstallLinuxSystemd(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	dataDir := filepath.Join(root, "data")
	uploadsDir := filepath.Join(root, "uploads")
	binDir := filepath.Join(home, ".local", "bin")
	binPath := filepath.Join(binDir, "airbridge")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(uploadsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	userFile := filepath.Join(uploadsDir, "important.txt")
	if err := os.WriteFile(userFile, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}

	var cmds []string
	var opened []string
	var stdout bytes.Buffer
	opts := Options{
		Platform: "linux",
		HomeDir:  home,
		PathEnv:  binDir + ":/usr/bin",
		ExecPath: binPath,
		Stdout:   &stdout,
		Stderr:   &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			return "", nil
		},
		CheckHealth: func(url string) bool { return true },
		OpenURL: func(target string) error {
			opened = append(opened, target)
			return nil
		},
	}

	if err := RunInstall([]string{
		"--port", "5151",
		"--https-port", "5543",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
	}, opts); err != nil {
		t.Fatalf("RunInstall linux failed: %v", err)
	}

	unitPath := filepath.Join(home, ".config", "systemd", "user", autostart.LinuxSystemdUnitName)
	if _, err := os.Stat(unitPath); err != nil {
		t.Fatalf("expected systemd unit at %s: %v", unitPath, err)
	}
	if !strings.Contains(stdout.String(), "Status:    Running") {
		t.Fatalf("expected Running status, got:\n%s", stdout.String())
	}
	if len(opened) != 1 || opened[0] != "http://localhost:5151" {
		t.Fatalf("expected browser opened to http://localhost:5151, got %v", opened)
	}

	// Uninstall must stop service, remove unit & binary, and preserve uploadsDir.
	cmds = nil
	if err := RunUninstall([]string{
		"--bin-path", binPath,
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
	}, opts); err != nil {
		t.Fatalf("RunUninstall linux failed: %v", err)
	}
	if _, err := os.Stat(unitPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected systemd unit removed")
	}
	if _, err := os.Stat(binPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected binary removed")
	}
	if _, err := os.Stat(userFile); err != nil {
		t.Fatalf("expected user file in uploadsDir to be preserved: %v", err)
	}
	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, "systemctl --user stop airbridge.service") {
		t.Fatalf("expected systemctl stop during uninstall, got:\n%s", joined)
	}
}

func TestRunInstallAndUninstallMacOSSingleBinary(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	appDir := filepath.Join(root, "Applications")
	dataDir := filepath.Join(root, "data")
	uploadsDir := filepath.Join(root, "uploads")
	binPath := filepath.Join(home, ".local", "bin", "airbridge")
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("mac-bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	iconPath := filepath.Join(root, "AirBridge.icns")
	if err := os.WriteFile(iconPath, []byte("icns-data"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Simulate stale airbridge-engine from older dual-binary install.
	staleEngine := filepath.Join(appDir, "AirBridge.app", "Contents", "MacOS", "airbridge-engine")
	if err := os.MkdirAll(filepath.Dir(staleEngine), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(staleEngine, []byte("old-engine"), 0o755); err != nil {
		t.Fatal(err)
	}

	var cmds []string
	var stdout bytes.Buffer
	opts := Options{
		Platform: "darwin",
		HomeDir:  home,
		PathEnv:  "/usr/bin:/bin",
		ExecPath: binPath,
		Stdout:   &stdout,
		Stderr:   &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			return "", nil
		},
	}

	if err := RunInstall([]string{
		"--port", "5252",
		"--https-port", "5643",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
		"--app-dir", appDir,
		"--app-name", "AirBridge.app",
		"--icon", iconPath,
		"--no-open",
	}, opts); err != nil {
		t.Fatalf("RunInstall darwin failed: %v", err)
	}

	// Stale duplicate binary must be removed.
	if _, err := os.Stat(staleEngine); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale airbridge-engine to be removed")
	}

	// App launcher must point to the single installed binPath.
	launcherBytes, err := os.ReadFile(filepath.Join(appDir, "AirBridge.app", "Contents", "MacOS", "AirBridge"))
	if err != nil {
		t.Fatalf("expected app launcher script: %v", err)
	}
	if !strings.Contains(string(launcherBytes), binPath) {
		t.Fatalf("expected launcher to reference single binPath %q, got:\n%s", binPath, string(launcherBytes))
	}

	// LaunchAgent plist must use SuccessfulExit: false and point to the same binPath.
	plistPath := filepath.Join(home, "Library", "LaunchAgents", autostart.MacLaunchAgentLabel+".plist")
	plistBytes, err := os.ReadFile(plistPath)
	if err != nil {
		t.Fatalf("expected LaunchAgent plist: %v", err)
	}
	plist := string(plistBytes)
	if !strings.Contains(plist, "<key>SuccessfulExit</key>") || !strings.Contains(plist, "<false/>") {
		t.Fatalf("expected SuccessfulExit false in plist:\n%s", plist)
	}
	if !strings.Contains(plist, binPath) {
		t.Fatalf("expected plist to reference binPath %q:\n%s", binPath, plist)
	}

	// Quarantine removal, ad-hoc signing, osacompile, and lsregister must be invoked.
	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, "osacompile -o "+filepath.Join(appDir, "AirBridge.app")) {
		t.Fatalf("expected osacompile invocation, got:\n%s", joined)
	}
	if !strings.Contains(joined, "xattr -dr com.apple.quarantine") {
		t.Fatalf("expected xattr quarantine removal, got:\n%s", joined)
	}
	if !strings.Contains(joined, "codesign --force --deep --sign -") {
		t.Fatalf("expected ad-hoc codesign, got:\n%s", joined)
	}
	if !strings.Contains(joined, macLSRegisterPath+" -f "+filepath.Join(appDir, "AirBridge.app")) {
		t.Fatalf("expected lsregister Launch Services refresh, got:\n%s", joined)
	}

	// Uninstall cleans up plist, app bundle, and binary.
	if err := RunUninstall([]string{
		"--bin-path", binPath,
		"--app-dir", appDir,
		"--app-name", "AirBridge.app",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
	}, opts); err != nil {
		t.Fatalf("RunUninstall darwin failed: %v", err)
	}
	if _, err := os.Stat(plistPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected LaunchAgent plist removed")
	}
	if _, err := os.Stat(filepath.Join(appDir, "AirBridge.app")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected AirBridge.app removed")
	}
	if _, err := os.Stat(binPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected binary removed")
	}
}

func TestRunInstallAndUninstallWindows(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	localAppData := filepath.Join(root, "LocalAppData")
	appData := filepath.Join(root, "AppData")
	dataDir := filepath.Join(localAppData, "AirBridge", "data")
	uploadsDir := filepath.Join(home, "Downloads", "AirBridge")
	binPath := filepath.Join(localAppData, "AirBridge", "AirBridge.exe")
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("exe"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Pre-create legacy Startup AirBridge.lnk to verify install cleans it up.
	startupDir := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
	if err := os.MkdirAll(startupDir, 0o755); err != nil {
		t.Fatal(err)
	}
	legacyStartupLnk := filepath.Join(startupDir, autostart.WindowsLegacyStartupShortcutName)
	if err := os.WriteFile(legacyStartupLnk, []byte("legacy"), 0o644); err != nil {
		t.Fatal(err)
	}

	var cmds []string
	var stdout bytes.Buffer
	opts := Options{
		Platform:     "win32",
		HomeDir:      home,
		LocalAppData: localAppData,
		AppData:      appData,
		ExecPath:     binPath,
		Stdout:       &stdout,
		Stderr:       &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			return "", nil
		},
		StartCmd: func(name string, args ...string) error {
			return nil
		},
	}

	if err := RunInstall([]string{
		"--port", "6060",
		"--https-port", "6443",
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--bin-path", binPath,
		"--no-open",
	}, opts); err != nil {
		t.Fatalf("RunInstall win32 failed: %v", err)
	}

	// AirBridge.vbs must exist and legacy AirBridge.lnk must be removed.
	vbsPath := filepath.Join(startupDir, autostart.WindowsStartupScriptName)
	if _, err := os.Stat(vbsPath); err != nil {
		t.Fatalf("expected AirBridge.vbs at %s: %v", vbsPath, err)
	}
	if _, err := os.Stat(legacyStartupLnk); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected legacy AirBridge.lnk to be removed during install")
	}

	// Start Menu and Desktop shortcuts should be created via powershell.
	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, "Start Menu") || !strings.Contains(joined, "Desktop") {
		t.Fatalf("expected Start Menu and Desktop shortcuts to be created, got:\n%s", joined)
	}

	// Create stub Start Menu and Desktop shortcut files to verify uninstall removes them.
	startMenuLnk, desktopLnk := windowsShortcutPaths(opts)
	for _, p := range []string{startMenuLnk, desktopLnk} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("lnk"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Uninstall with --keep-binary (used by install.ps1 -Uninstall).
	if err := RunUninstall([]string{
		"--bin-path", binPath,
		"--data-dir", dataDir,
		"--uploads-dir", uploadsDir,
		"--keep-binary",
	}, opts); err != nil {
		t.Fatalf("RunUninstall win32 failed: %v", err)
	}
	if _, err := os.Stat(vbsPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected AirBridge.vbs removed on uninstall")
	}
	if _, err := os.Stat(startMenuLnk); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Start Menu shortcut removed on uninstall")
	}
	if _, err := os.Stat(desktopLnk); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Desktop shortcut removed on uninstall")
	}
	if _, err := os.Stat(binPath); err != nil {
		t.Fatalf("expected binary kept when --keep-binary is passed: %v", err)
	}
}

func TestRunAutostartSubcommand(t *testing.T) {
	home := t.TempDir()
	var stdout bytes.Buffer
	opts := Options{
		Platform: "linux",
		HomeDir:  home,
		ExecPath: "/usr/local/bin/airbridge",
		Stdout:   &stdout,
		Stderr:   &stdout,
		RunCmd: func(name string, args ...string) (string, error) {
			return "", errors.New("no systemd")
		},
	}

	// Enable (falls back to XDG desktop entry).
	if err := RunAutostart([]string{"enable"}, opts); err != nil {
		t.Fatalf("autostart enable failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "Autostart: enabled") {
		t.Fatalf("unexpected enable output: %s", stdout.String())
	}

	// Status --json.
	stdout.Reset()
	if err := RunAutostart([]string{"status", "--json"}, opts); err != nil {
		t.Fatalf("autostart status --json failed: %v", err)
	}
	var st autostart.Status
	if err := json.Unmarshal(stdout.Bytes(), &st); err != nil {
		t.Fatalf("invalid JSON status output: %v\n%s", err, stdout.String())
	}
	if !st.Enabled {
		t.Fatalf("expected enabled=true in JSON status, got %+v", st)
	}

	// Disable.
	stdout.Reset()
	if err := RunAutostart([]string{"disable"}, opts); err != nil {
		t.Fatalf("autostart disable failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "Autostart: disabled") {
		t.Fatalf("unexpected disable output: %s", stdout.String())
	}

	// Invalid action.
	if err := RunAutostart([]string{"bogus"}, opts); err == nil {
		t.Fatalf("expected error for unknown autostart action")
	}
}

func TestRunInstallPortValidation(t *testing.T) {
	opts := Options{
		Platform: "linux",
		HomeDir:  t.TempDir(),
		ExecPath: "/tmp/airbridge",
		Stdout:   &bytes.Buffer{},
		Stderr:   &bytes.Buffer{},
	}
	if err := RunInstall([]string{"--port", "0"}, opts); err == nil {
		t.Fatalf("expected error for port 0")
	}
	if err := RunInstall([]string{"--https-port", "70000"}, opts); err == nil {
		t.Fatalf("expected error for https-port 70000")
	}
	if err := RunInstall([]string{"--port", "5050", "--https-port", "5050"}, opts); err == nil {
		t.Fatalf("expected error when port == https-port")
	}
}

func TestBuildMacAppInfoPlistDocumentTypesAndServices(t *testing.T) {
	plist := buildMacAppInfoPlist("2.1.0", true)
	for _, want := range []string{
		"<key>CFBundleExecutable</key>\n    <string>AirBridge</string>",
		"<key>CFBundleIconFile</key>\n    <string>AirBridge</string>",
		"<key>CFBundleDocumentTypes</key>",
		"<string>public.data</string>",
		"<string>public.content</string>",
		"<string>public.folder</string>",
		"<key>CFBundleTypeRole</key>",
		"<string>Viewer</string>",
		"<key>LSHandlerRank</key>",
		"<string>Alternate</string>",
		"<key>NSServices</key>",
		"<string>Send to AirBridge</string>",
		"<key>NSMessage</key>",
		"<string>sendToAirBridge</string>",
		"<string>NSStringPboardType</string>",
		"<string>public.utf8-plain-text</string>",
	} {
		if !strings.Contains(plist, want) {
			t.Errorf("buildMacAppInfoPlist missing %q:\n%s", want, plist)
		}
	}

	appletPlist := buildMacAppInfoPlistWithExecutable("2.1.0", false, "applet")
	if !strings.Contains(appletPlist, "<key>CFBundleExecutable</key>\n    <string>applet</string>") {
		t.Errorf("expected applet CFBundleExecutable, got:\n%s", appletPlist)
	}
}

func TestBuildMacAppLauncherSingleInstanceAndDropUpload(t *testing.T) {
	launcher := buildMacAppLauncher("/usr/local/bin/airbridge", "/tmp/data", "/tmp/uploads", 5050)
	if strings.Contains(launcher, "open -na") {
		t.Fatalf("launcher must not use open -na:\n%s", launcher)
	}
	for _, want := range []string{
		"osascript",
		"Google Chrome",
		"Brave Browser",
		"Microsoft Edge",
		"Safari",
		"open -a",
		"--user-data-dir=",
		"Library/Application Support/AirBridge/chrome-profile",
		"/api/upload",
		"/api/clipboard",
		"--clipboard-text",
		"-psn_*",
	} {
		if !strings.Contains(launcher, want) {
			t.Errorf("launcher missing %q", want)
		}
	}

	if runtime.GOOS != "windows" {
		if bashPath, err := exec.LookPath("bash"); err == nil {
			scriptPath := filepath.Join(t.TempDir(), "AirBridge")
			if err := os.WriteFile(scriptPath, []byte(launcher), 0o755); err != nil {
				t.Fatal(err)
			}
			if out, err := exec.Command(bashPath, "-n", scriptPath).CombinedOutput(); err != nil {
				t.Fatalf("bash -n failed on generated launcher: %v\n%s", err, string(out))
			}
		}
	}
}

func TestBuildMacAppAppleScriptHandlers(t *testing.T) {
	script := buildMacAppAppleScript()
	for _, want := range []string{
		"on run",
		"on reopen",
		"on open droppedItems",
		"on sendToAirBridge",
		"Contents/MacOS/AirBridge",
		"POSIX path of itemRef",
		"--clipboard-text",
	} {
		if !strings.Contains(script, want) {
			t.Errorf("AppleScript wrapper missing %q", want)
		}
	}
}

func TestCreateMacAppBundleUsesAppletExecutableWhenCompiled(t *testing.T) {
	root := t.TempDir()
	appDir := filepath.Join(root, "Applications")
	binPath := filepath.Join(root, "bin", "airbridge")
	dataDir := filepath.Join(root, "data")
	uploadsDir := filepath.Join(root, "uploads")

	var cmds []string
	opts := Options{
		Platform: "darwin",
		HomeDir:  root,
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			if name == "osacompile" && len(args) >= 2 && args[0] == "-o" {
				appletPath := filepath.Join(args[1], "Contents", "MacOS", "applet")
				if err := os.MkdirAll(filepath.Dir(appletPath), 0o755); err != nil {
					return "", err
				}
				if err := os.WriteFile(appletPath, []byte("compiled-applet"), 0o755); err != nil {
					return "", err
				}
			}
			return "", nil
		},
	}

	bundlePath, err := createMacAppBundle(opts, appDir, "AirBridge.app", binPath, dataDir, uploadsDir, "", 5050)
	if err != nil {
		t.Fatalf("createMacAppBundle failed: %v", err)
	}

	plistBytes, err := os.ReadFile(filepath.Join(bundlePath, "Contents", "Info.plist"))
	if err != nil {
		t.Fatalf("read Info.plist: %v", err)
	}
	plist := string(plistBytes)
	if !strings.Contains(plist, "<key>CFBundleExecutable</key>\n    <string>applet</string>") {
		t.Fatalf("expected CFBundleExecutable=applet when osacompile creates applet, got:\n%s", plist)
	}
	if !strings.Contains(plist, "<key>CFBundleDocumentTypes</key>") || !strings.Contains(plist, "<key>NSServices</key>") {
		t.Fatalf("expected CFBundleDocumentTypes and NSServices in Info.plist:\n%s", plist)
	}

	joined := strings.Join(cmds, "\n")
	if !strings.Contains(joined, macLSRegisterPath+" -f "+bundlePath) {
		t.Fatalf("expected lsregister -f call, got:\n%s", joined)
	}
}

func TestMacAppLauncherExecutesUploadClipboardAndDegradesOnDeniedAutomation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("bash launcher execution test requires unix shell")
	}
	bashPath, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not found in PATH")
	}
	if _, err := exec.LookPath("curl"); err != nil {
		t.Skip("curl not found in PATH")
	}

	var mu sync.Mutex
	uploaded := make(map[string]string)
	var clipboardTexts []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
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
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			mu.Lock()
			clipboardTexts = append(clipboardTexts, body.Text)
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"success":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	parsedURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(parsedURL.Port())
	if err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	fakeBin := filepath.Join(root, "fake-bin")
	if err := os.MkdirAll(fakeBin, 0o755); err != nil {
		t.Fatal(err)
	}
	openLog := filepath.Join(root, "open.log")

	// Stub osascript to fail (simulating denied macOS Automation permission)
	// and stub open to record the fallback launch invocation.
	if err := os.WriteFile(filepath.Join(fakeBin, "osascript"), []byte("#!/usr/bin/env bash\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	openStub := "#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> " + shellSingleQuote(openLog) + "\n"
	if err := os.WriteFile(filepath.Join(fakeBin, "open"), []byte(openStub), 0o755); err != nil {
		t.Fatal(err)
	}

	// Prepare dropped files: a standalone file and a nested folder.
	dropFile := filepath.Join(root, "hello.txt")
	if err := os.WriteFile(dropFile, []byte("single-file-body"), 0o644); err != nil {
		t.Fatal(err)
	}
	nestedDir := filepath.Join(root, "Project", "sub")
	if err := os.MkdirAll(nestedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	nestedFile := filepath.Join(nestedDir, "notes.md")
	if err := os.WriteFile(nestedFile, []byte("nested-body"), 0o644); err != nil {
		t.Fatal(err)
	}

	launcherScript := buildMacAppLauncher(filepath.Join(root, "airbridge"), filepath.Join(root, "data"), filepath.Join(root, "uploads"), port)
	launcherPath := filepath.Join(root, "AirBridge")
	if err := os.WriteFile(launcherPath, []byte(launcherScript), 0o755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(bashPath, launcherPath, "-psn_0_12345", "--clipboard-text", "Hello \"AirBridge\"\nLine 2", dropFile, filepath.Join(root, "Project"))
	cmd.Env = append(os.Environ(),
		"HOME="+root,
		"PATH="+fakeBin+string(os.PathListSeparator)+os.Getenv("PATH"),
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("launcher execution failed: %v\n%s", err, string(out))
	}

	mu.Lock()
	defer mu.Unlock()
	if uploaded["hello.txt"] != "single-file-body" {
		t.Errorf("expected hello.txt uploaded, got %+v", uploaded)
	}
	if uploaded["Project/sub/notes.md"] != "nested-body" {
		t.Errorf("expected Project/sub/notes.md uploaded, got %+v", uploaded)
	}
	if len(clipboardTexts) != 1 || clipboardTexts[0] != "Hello \"AirBridge\"\nLine 2" {
		t.Errorf("expected clipboard text posted, got %+v", clipboardTexts)
	}

	openLogBytes, err := os.ReadFile(openLog)
	if err != nil {
		t.Fatalf("expected fallback open command to run when Automation permission is denied: %v", err)
	}
	wantURL := "http://localhost:" + strconv.Itoa(port)
	if !strings.Contains(string(openLogBytes), wantURL) {
		t.Errorf("expected fallback open to receive %q, got %q", wantURL, string(openLogBytes))
	}
}

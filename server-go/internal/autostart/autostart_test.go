package autostart

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMacOSAutostartLifecycle(t *testing.T) {
	home := t.TempDir()
	var cmds []string
	opts := Options{
		Platform: "darwin",
		HomeDir:  home,
		ExecPath: "/usr/local/bin/airbridge",
		WorkDir:  "/usr/local/bin",
		RunCmd: func(name string, args ...string) (string, error) {
			cmds = append(cmds, name+" "+strings.Join(args, " "))
			return "", nil
		},
	}

	st, err := GetStatus(opts)
	if err != nil || st.Enabled || !st.Supported || st.Platform != "darwin" {
		t.Fatalf("unexpected initial darwin status: %+v, err=%v", st, err)
	}

	en, err := Enable(opts)
	if err != nil || !en.Enabled || en.Method == nil || *en.Method != "launchd" {
		t.Fatalf("unexpected enable result: %+v, err=%v", en, err)
	}
	plistBytes, err := os.ReadFile(*en.Path)
	if err != nil {
		t.Fatalf("expected plist file at %s: %v", *en.Path, err)
	}
	plist := string(plistBytes)
	if !strings.Contains(plist, "/usr/local/bin/airbridge") || !strings.Contains(plist, "--hidden") || !strings.Contains(plist, "AUTO_OPEN") {
		t.Fatalf("unexpected plist contents:\n%s", plist)
	}
	if strings.Contains(plist, "node") {
		t.Fatalf("Go plist must not reference node:\n%s", plist)
	}

	// Verify status reports enabled after write.
	st2, err := GetStatus(opts)
	if err != nil || !st2.Enabled {
		t.Fatalf("expected enabled status, got %+v, err=%v", st2, err)
	}

	dis, err := Disable(opts)
	if err != nil || dis.Enabled || dis.Removed == nil || !*dis.Removed {
		t.Fatalf("unexpected disable result: %+v, err=%v", dis, err)
	}
	if _, err := os.Stat(*en.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("expected plist file to be removed")
	}
	if len(cmds) == 0 {
		t.Fatal("expected launchctl commands to be invoked")
	}
}

func TestWindowsAutostartLifecycle(t *testing.T) {
	home := t.TempDir()
	appData := filepath.Join(home, "AppData", "Roaming")
	opts := Options{
		Platform:   "win32",
		HomeDir:    home,
		AppDataDir: appData,
		ExecPath:   `C:\Program Files\AirBridge\airbridge.exe`,
		WorkDir:    `C:\Program Files\AirBridge`,
	}

	en, err := Enable(opts)
	if err != nil || !en.Enabled || en.Method == nil || *en.Method != "windows-startup" {
		t.Fatalf("unexpected windows enable result: %+v, err=%v", en, err)
	}
	raw, err := os.ReadFile(*en.Path)
	if err != nil {
		t.Fatalf("expected VBS file at %s: %v", *en.Path, err)
	}
	vbs := string(raw)
	if !strings.Contains(vbs, `C:\Program Files\AirBridge\airbridge.exe`) || !strings.Contains(vbs, `--hidden`) {
		t.Fatalf("unexpected VBS contents:\n%s", vbs)
	}

	st, err := GetStatus(opts)
	if err != nil || !st.Enabled {
		t.Fatalf("expected windows enabled status, got %+v, err=%v", st, err)
	}

	dis, err := Disable(opts)
	if err != nil || dis.Enabled || dis.Removed == nil || !*dis.Removed {
		t.Fatalf("unexpected windows disable result: %+v, err=%v", dis, err)
	}
}

func TestWindowsLegacyStartupShortcutCleanup(t *testing.T) {
	home := t.TempDir()
	appData := filepath.Join(home, "AppData", "Roaming")
	startupDir := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
	if err := os.MkdirAll(startupDir, 0o755); err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(startupDir, WindowsLegacyStartupShortcutName)
	if err := os.WriteFile(legacyPath, []byte("legacy-lnk"), 0o644); err != nil {
		t.Fatal(err)
	}

	opts := Options{
		Platform:   "win32",
		HomeDir:    home,
		AppDataDir: appData,
		ExecPath:   `C:\Users\Test\AppData\Local\AirBridge\AirBridge.exe`,
		WorkDir:    `C:\Users\Test\AppData\Local\AirBridge`,
	}

	// GetStatus detects legacy AirBridge.lnk so the UI toggle reports On.
	st, err := GetStatus(opts)
	if err != nil || !st.Enabled {
		t.Fatalf("expected legacy shortcut to report enabled, got %+v, err=%v", st, err)
	}

	// Enable writes AirBridge.vbs and removes legacy AirBridge.lnk.
	en, err := Enable(opts)
	if err != nil || !en.Enabled {
		t.Fatalf("unexpected enable result: %+v, err=%v", en, err)
	}
	if _, err := os.Stat(legacyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected legacy AirBridge.lnk to be removed on Enable")
	}
	if _, err := os.Stat(filepath.Join(startupDir, WindowsStartupScriptName)); err != nil {
		t.Fatalf("expected AirBridge.vbs to exist after Enable: %v", err)
	}

	// Recreate legacy AirBridge.lnk and verify Disable removes both.
	if err := os.WriteFile(legacyPath, []byte("legacy-lnk"), 0o644); err != nil {
		t.Fatal(err)
	}
	dis, err := Disable(opts)
	if err != nil || dis.Enabled || dis.Removed == nil || !*dis.Removed {
		t.Fatalf("unexpected disable result: %+v, err=%v", dis, err)
	}
	if _, err := os.Stat(legacyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected legacy AirBridge.lnk to be removed on Disable")
	}
	if _, err := os.Stat(filepath.Join(startupDir, WindowsStartupScriptName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected AirBridge.vbs to be removed on Disable")
	}
}

func TestLinuxSystemdAndXDGFallback(t *testing.T) {
	home := t.TempDir()

	// Case 1: systemd available.
	optsSystemd := Options{
		Platform: "linux",
		HomeDir:  home,
		ExecPath: "/opt/airbridge/airbridge",
		WorkDir:  "/opt/airbridge",
		RunCmd: func(name string, args ...string) (string, error) {
			return "", nil
		},
	}
	en, err := Enable(optsSystemd)
	if err != nil || !en.Enabled || en.Method == nil || *en.Method != "systemd" {
		t.Fatalf("expected systemd method, got %+v, err=%v", en, err)
	}
	unitBytes, err := os.ReadFile(*en.Path)
	if err != nil {
		t.Fatalf("expected systemd unit file: %v", err)
	}
	if !strings.Contains(string(unitBytes), `ExecStart="/opt/airbridge/airbridge" --hidden`) {
		t.Fatalf("unexpected systemd unit:\n%s", string(unitBytes))
	}
	if _, err := Disable(optsSystemd); err != nil {
		t.Fatalf("disable systemd failed: %v", err)
	}

	// Case 2: systemctl fails -> clean fallback to XDG desktop entry.
	optsXDG := Options{
		Platform: "linux",
		HomeDir:  home,
		ExecPath: "/opt/airbridge/airbridge",
		WorkDir:  "/opt/airbridge",
		RunCmd: func(name string, args ...string) (string, error) {
			return "", errors.New("systemd unavailable")
		},
	}
	enXDG, err := Enable(optsXDG)
	if err != nil || !enXDG.Enabled || enXDG.Method == nil || *enXDG.Method != "xdg-autostart" {
		t.Fatalf("expected xdg-autostart fallback, got %+v, err=%v", enXDG, err)
	}
	desktopBytes, err := os.ReadFile(*enXDG.Path)
	if err != nil {
		t.Fatalf("expected desktop entry file: %v", err)
	}
	if !strings.Contains(string(desktopBytes), `Exec=env AUTO_OPEN=false "/opt/airbridge/airbridge" --hidden`) {
		t.Fatalf("unexpected desktop entry:\n%s", string(desktopBytes))
	}
	st, err := GetStatus(optsXDG)
	if err != nil || !st.Enabled || st.Details == nil || !st.Details.XDGAutostart {
		t.Fatalf("unexpected XDG status: %+v, err=%v", st, err)
	}
	dis, err := Disable(optsXDG)
	if err != nil || dis.Enabled || dis.Removed == nil || !*dis.Removed {
		t.Fatalf("unexpected XDG disable: %+v, err=%v", dis, err)
	}
}

func TestRemoveIfExistsAndWrappedErrNotExist(t *testing.T) {
	dir := t.TempDir()
	missing := filepath.Join(dir, "does-not-exist.plist")

	removed, err := removeIfExists(missing)
	if err != nil || removed {
		t.Fatalf("expected (false, nil) for missing file, got (%v, %v)", removed, err)
	}

	_, statErr := os.Stat(missing)
	wrapped := fmt.Errorf("autostart check failed: %w", statErr)
	if !errors.Is(wrapped, os.ErrNotExist) {
		t.Fatalf("expected wrapped stat error to match os.ErrNotExist: %v", wrapped)
	}

	present := filepath.Join(dir, "present.plist")
	if err := os.WriteFile(present, []byte("ok"), 0o600); err != nil {
		t.Fatalf("write temp file: %v", err)
	}
	removed, err = removeIfExists(present)
	if err != nil || !removed {
		t.Fatalf("expected (true, nil) for existing file, got (%v, %v)", removed, err)
	}
	if _, err := os.Stat(present); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected file to be removed, stat err=%v", err)
	}
}

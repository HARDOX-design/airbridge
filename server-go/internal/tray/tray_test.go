package tray

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestShouldEnable(t *testing.T) {
	emptyEnv := func(string) string { return "" }
	x11Env := func(k string) string {
		if k == "DISPLAY" {
			return ":0"
		}
		return ""
	}
	disabledEnv := func(k string) string {
		if k == "AIRBRIDGE_NO_TRAY" {
			return "1"
		}
		return ":0"
	}

	if !ShouldEnable(nil, emptyEnv, "darwin") {
		t.Fatal("expected darwin to enable tray by default")
	}
	if !ShouldEnable(nil, emptyEnv, "windows") {
		t.Fatal("expected windows to enable tray by default")
	}
	if ShouldEnable(nil, emptyEnv, "linux") {
		t.Fatal("expected headless linux to disable tray")
	}
	if !ShouldEnable(nil, x11Env, "linux") {
		t.Fatal("expected linux with DISPLAY to enable tray")
	}
	if ShouldEnable([]string{"--no-tray"}, x11Env, "darwin") {
		t.Fatal("expected --no-tray to disable tray")
	}
	if ShouldEnable(nil, disabledEnv, "darwin") {
		t.Fatal("expected AIRBRIDGE_NO_TRAY=1 to disable tray")
	}
}

func TestFindHelperPrefersExplicitAndSibling(t *testing.T) {
	dir := t.TempDir()
	explicit := filepath.Join(dir, "custom-tray")
	sibling := filepath.Join(dir, "airbridge-tray")
	if err := os.WriteFile(explicit, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sibling, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	got := FindHelper("darwin", func(k string) string {
		if k == "AIRBRIDGE_TRAY_PATH" {
			return explicit
		}
		return ""
	}, filepath.Join(dir, "airbridge"))
	if got != explicit {
		t.Fatalf("expected explicit helper %q, got %q", explicit, got)
	}

	gotSibling := FindHelper("darwin", func(string) string { return "" }, filepath.Join(dir, "airbridge"))
	if gotSibling != sibling {
		t.Fatalf("expected sibling helper %q, got %q", sibling, gotSibling)
	}
}

func TestBuildMenuIncludesClipboardCheckboxesAndRoomPIN(t *testing.T) {
	cmd := BuildMenu(Snapshot{
		LANURL:              "http://192.168.1.10:5050",
		ConnectedPeers:      2,
		OfficePINEnabled:    true,
		OfficePIN:           "4821",
		HostClipboardPaused: false,
		ExcludePasswords:    true,
		AllowClipboard:      true,
		AutostartEnabled:    true,
	})
	if cmd.Type != "update" {
		t.Fatalf("expected update command, got %q", cmd.Type)
	}

	byID := make(map[string]MenuItem, len(cmd.Items))
	for _, it := range cmd.Items {
		if it.ID != "" {
			byID[it.ID] = it
		}
	}

	if _, ok := byID["copy_room_pin"]; !ok {
		t.Fatal("expected copy_room_pin when Office PIN is enabled")
	}
	if !byID["toggle_host_clipboard_sync"].Checked {
		t.Fatal("expected toggle_host_clipboard_sync checked when not paused")
	}
	if !byID["toggle_exclude_passwords"].Checked {
		t.Fatal("expected toggle_exclude_passwords checked")
	}
	if !byID["toggle_room_clipboard"].Checked {
		t.Fatal("expected toggle_room_clipboard checked")
	}
	if !byID["toggle_autostart"].Checked {
		t.Fatal("expected toggle_autostart checked")
	}

	pausedCmd := BuildMenu(Snapshot{
		LANURL:              "http://192.168.1.10:5050",
		ConnectedPeers:      1,
		OfficePINEnabled:    false,
		HostClipboardPaused: true,
		ExcludePasswords:    false,
		AllowClipboard:      false,
	})
	if pausedCmd.Tooltip != "AirBridge (1 peer) - Clipboard paused" {
		t.Fatalf("unexpected paused tooltip: %q", pausedCmd.Tooltip)
	}
	for _, it := range pausedCmd.Items {
		if it.ID == "copy_room_pin" {
			t.Fatal("did not expect copy_room_pin when Office PIN is disabled")
		}
		if it.ID == "toggle_host_clipboard_sync" && it.Checked {
			t.Fatal("expected toggle_host_clipboard_sync unchecked when paused")
		}
		if it.ID == "toggle_exclude_passwords" && it.Checked {
			t.Fatal("expected toggle_exclude_passwords unchecked")
		}
		if it.ID == "toggle_room_clipboard" && it.Checked {
			t.Fatal("expected toggle_room_clipboard unchecked")
		}
	}
}

func TestFindHelperEnvPrecedence(t *testing.T) {
	dir := t.TempDir()
	primary := filepath.Join(dir, "helper-primary")
	legacy := filepath.Join(dir, "helper-legacy")
	sibling := filepath.Join(dir, "airbridge-tray")
	for _, p := range []string{primary, legacy, sibling} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// AIRBRIDGE_TRAY_HELPER_PATH takes precedence over AIRBRIDGE_TRAY_PATH.
	got := FindHelper("darwin", func(k string) string {
		switch k {
		case "AIRBRIDGE_TRAY_HELPER_PATH":
			return primary
		case "AIRBRIDGE_TRAY_PATH":
			return legacy
		default:
			return ""
		}
	}, filepath.Join(dir, "airbridge"))
	if got != primary {
		t.Fatalf("expected AIRBRIDGE_TRAY_HELPER_PATH %q to win, got %q", primary, got)
	}

	// Missing AIRBRIDGE_TRAY_HELPER_PATH falls back to AIRBRIDGE_TRAY_PATH.
	gotFallback := FindHelper("darwin", func(k string) string {
		switch k {
		case "AIRBRIDGE_TRAY_HELPER_PATH":
			return filepath.Join(dir, "does-not-exist")
		case "AIRBRIDGE_TRAY_PATH":
			return legacy
		default:
			return ""
		}
	}, filepath.Join(dir, "airbridge"))
	if gotFallback != legacy {
		t.Fatalf("expected fallback to AIRBRIDGE_TRAY_PATH %q, got %q", legacy, gotFallback)
	}
}

func TestBuildMenuHTTPSRestartingAndPINRedaction(t *testing.T) {
	cmd := BuildMenu(Snapshot{
		LANURL:           "http://192.168.1.10:5050",
		HTTPSURL:         "https://192.168.1.10:5443",
		ConnectedPeers:   3,
		OfficePINEnabled: true,
		OfficePIN:        "4821",
		Feedback:         "Failed to copy PIN 4821 to clipboard (4821)",
		Restarting:       false,
	})

	byID := make(map[string]MenuItem, len(cmd.Items))
	for _, it := range cmd.Items {
		if it.ID != "" {
			byID[it.ID] = it
		}
	}

	httpsItem, ok := byID["https_url_info"]
	if !ok {
		t.Fatal("expected https_url_info when HTTPSURL is non-empty")
	}
	if httpsItem.Label != "HTTPS: https://192.168.1.10:5443" || httpsItem.Enabled {
		t.Fatalf("unexpected https_url_info item: %+v", httpsItem)
	}

	restartItem, ok := byID["restart_server"]
	if !ok {
		t.Fatal("expected restart_server menu item")
	}
	if restartItem.Label != "Restart Server" || !restartItem.Enabled {
		t.Fatalf("unexpected restart_server item when not restarting: %+v", restartItem)
	}

	fbItem, ok := byID["feedback_info"]
	if !ok {
		t.Fatal("expected feedback_info item when Feedback is set")
	}
	if strings.Contains(fbItem.Label, "4821") {
		t.Fatalf("expected room PIN to be redacted from feedback_info, got %q", fbItem.Label)
	}
	if fbItem.Label != "Failed to copy PIN [redacted] to clipboard ([redacted])" {
		t.Fatalf("unexpected redacted feedback label: %q", fbItem.Label)
	}
	if strings.Contains(cmd.Tooltip, "4821") || strings.Contains(byID["status_header"].Label, "4821") {
		t.Fatalf("room PIN must never appear in tooltip or status_header")
	}

	// Restarting state disables restart_server and updates header/tooltip, omits https_url_info when empty.
	restartingCmd := BuildMenu(Snapshot{
		LANURL:     "http://192.168.1.10:5050",
		HTTPSURL:   "",
		Restarting: true,
	})
	if restartingCmd.Tooltip != "AirBridge - Restarting..." {
		t.Fatalf("unexpected restarting tooltip: %q", restartingCmd.Tooltip)
	}
	restartingByID := make(map[string]MenuItem, len(restartingCmd.Items))
	for _, it := range restartingCmd.Items {
		if it.ID != "" {
			restartingByID[it.ID] = it
		}
	}
	if _, hasHTTPS := restartingByID["https_url_info"]; hasHTTPS {
		t.Fatal("did not expect https_url_info when HTTPSURL is empty")
	}
	if restartingByID["status_header"].Label != "AirBridge Restarting..." {
		t.Fatalf("expected restarting status_header, got %q", restartingByID["status_header"].Label)
	}
	if restartingByID["restart_server"].Enabled {
		t.Fatal("expected restart_server to be disabled while Restarting is true")
	}
}

func TestManagerFeedbackSetClearAndAutoExpiry(t *testing.T) {
	pr, pw := io.Pipe()
	updates := make(chan UpdateCommand, 16)
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		scanner := bufio.NewScanner(pr)
		for scanner.Scan() {
			var cmd UpdateCommand
			if err := json.Unmarshal(scanner.Bytes(), &cmd); err == nil && cmd.Type == "update" {
				updates <- cmd
			}
		}
	}()

	m := New(Config{
		FeedbackDuration: 80 * time.Millisecond,
		Snapshot: func() Snapshot {
			return Snapshot{
				LANURL:           "http://192.168.1.10:5050",
				OfficePINEnabled: true,
				OfficePIN:        "9021",
			}
		},
	})
	m.mu.Lock()
	m.stdin = pw
	m.mu.Unlock()
	defer func() {
		m.Stop()
		_ = pr.Close()
		<-readDone
	}()

	findFeedback := func(cmd UpdateCommand) (string, bool) {
		for _, it := range cmd.Items {
			if it.ID == "feedback_info" {
				return it.Label, true
			}
		}
		return "", false
	}

	nextUpdate := func(timeout time.Duration) UpdateCommand {
		t.Helper()
		select {
		case cmd := <-updates:
			return cmd
		case <-time.After(timeout):
			t.Fatal("timed out waiting for tray update")
			return UpdateCommand{}
		}
	}

	// 1. SetFeedback pushes immediately with PIN redaction.
	m.SetFeedback("Failed to copy PIN 9021")
	cmd := nextUpdate(time.Second)
	fb, ok := findFeedback(cmd)
	if !ok || fb != "Failed to copy PIN [redacted]" {
		t.Fatalf("expected redacted feedback_info, got ok=%v label=%q", ok, fb)
	}

	// 2. Auto-expiry clears feedback and pushes update without feedback_info.
	cmd = nextUpdate(time.Second)
	if fb, ok := findFeedback(cmd); ok {
		t.Fatalf("expected feedback_info cleared after timeout, still got %q", fb)
	}
	if m.Feedback() != "" {
		t.Fatalf("expected Manager.Feedback() empty after timeout, got %q", m.Feedback())
	}

	// 3. ClearFeedback clears immediately before timeout.
	m.SetFeedback("Failed to copy LAN URL")
	cmd = nextUpdate(time.Second)
	if fb, ok := findFeedback(cmd); !ok || fb != "Failed to copy LAN URL" {
		t.Fatalf("expected feedback_info set, got ok=%v label=%q", ok, fb)
	}
	m.ClearFeedback()
	cmd = nextUpdate(time.Second)
	if fb, ok := findFeedback(cmd); ok {
		t.Fatalf("expected feedback_info cleared immediately, still got %q", fb)
	}
}

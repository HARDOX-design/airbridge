package tray

import (
	"os"
	"path/filepath"
	"testing"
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

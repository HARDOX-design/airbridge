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

func TestBuildMenuPeersListOrderingOverflowAndBounds(t *testing.T) {
	// 0 peers: header shows (0), no peer rows, Send Clipboard disabled.
	emptyCmd := BuildMenu(Snapshot{
		LANURL:         "http://192.168.1.10:5050",
		ConnectedPeers: 0,
		AllowClipboard: true,
	})
	var peersHeader MenuItem
	var sendClip MenuItem
	for _, it := range emptyCmd.Items {
		if it.ID == "peers_info" {
			peersHeader = it
		}
		if it.ID == ActionSendClipboardToPeers {
			sendClip = it
		}
	}
	if peersHeader.Label != "Connected Peers (0)" || peersHeader.Enabled {
		t.Fatalf("unexpected 0-peer header: %+v", peersHeader)
	}
	if sendClip.Label != "Send Clipboard to Peers" || sendClip.Enabled {
		t.Fatalf("expected Send Clipboard to Peers disabled with 0 peers, got %+v", sendClip)
	}

	// 1-3 peers: preserves order, mobile uses peer:ring:<id>, desktop uses open_dashboard, no overflow.
	threeCmd := BuildMenu(Snapshot{
		LANURL:         "http://192.168.1.10:5050",
		ConnectedPeers: 3,
		AllowClipboard: true,
		Peers: []Peer{
			{ID: "dev_android", Name: "Pixel 9", OS: "Android"},
			{ID: "dev_mac", Name: "Studio Mac", OS: "macOS"},
			{ID: "dev_ios", Name: "iPhone 16", OS: "iOS"},
		},
	})
	peersIdx := -1
	for i, it := range threeCmd.Items {
		if it.ID == "peers_info" {
			peersIdx = i
			break
		}
	}
	if peersIdx < 0 {
		t.Fatal("missing peers_info header")
	}
	if threeCmd.Items[peersIdx].Label != "Connected Peers (3)" {
		t.Fatalf("unexpected 3-peer header: %q", threeCmd.Items[peersIdx].Label)
	}
	gotRows := threeCmd.Items[peersIdx+1 : peersIdx+4]
	if gotRows[0].ID != "peer:ring:dev_android" || gotRows[0].Label != "Ring Pixel 9" || !gotRows[0].Enabled {
		t.Fatalf("unexpected row 0: %+v", gotRows[0])
	}
	if gotRows[1].ID != "open_dashboard" || gotRows[1].Label != "Studio Mac (Open Dashboard)" || !gotRows[1].Enabled {
		t.Fatalf("unexpected row 1: %+v", gotRows[1])
	}
	if gotRows[2].ID != "peer:ring:dev_ios" || gotRows[2].Label != "Ring iPhone 16" || !gotRows[2].Enabled {
		t.Fatalf("unexpected row 2: %+v", gotRows[2])
	}
	if threeCmd.Items[peersIdx+4].Type != "separator" {
		t.Fatalf("expected separator immediately after 3 peers (no overflow), got %+v", threeCmd.Items[peersIdx+4])
	}

	// Send Clipboard to Peers enabled when peers > 0 && AllowClipboard == true, disabled when AllowClipboard == false.
	var enabledSend MenuItem
	for _, it := range threeCmd.Items {
		if it.ID == ActionSendClipboardToPeers {
			enabledSend = it
		}
	}
	if !enabledSend.Enabled {
		t.Fatalf("expected Send Clipboard to Peers enabled when peers>0 and AllowClipboard=true")
	}
	disallowedCmd := BuildMenu(Snapshot{
		LANURL:         "http://192.168.1.10:5050",
		ConnectedPeers: 2,
		AllowClipboard: false,
		Peers:          []Peer{{ID: "dev_1", Name: "Pixel", OS: "Android"}},
	})
	for _, it := range disallowedCmd.Items {
		if it.ID == ActionSendClipboardToPeers && it.Enabled {
			t.Fatal("expected Send Clipboard to Peers disabled when AllowClipboard=false")
		}
	}

	// >3 peers (5 connected, 3 bounded in snapshot): shows top 3 + overflow item opening dashboard.
	fiveCmd := BuildMenu(Snapshot{
		LANURL:         "http://192.168.1.10:5050",
		ConnectedPeers: 5,
		AllowClipboard: true,
		Peers: []Peer{
			{ID: "dev_1", Name: "Phone One", OS: "Android"},
			{ID: "dev_2", Name: "Laptop Two", OS: "Windows"},
			{ID: "dev_3", Name: "Phone Three", OS: "iOS"},
		},
	})
	peersIdx = -1
	for i, it := range fiveCmd.Items {
		if it.ID == "peers_info" {
			peersIdx = i
			break
		}
	}
	if fiveCmd.Items[peersIdx].Label != "Connected Peers (5)" {
		t.Fatalf("unexpected 5-peer header: %q", fiveCmd.Items[peersIdx].Label)
	}
	overflow := fiveCmd.Items[peersIdx+4]
	if overflow.ID != "open_dashboard" || !overflow.Enabled || !strings.Contains(overflow.Label, "2") {
		t.Fatalf("expected clickable overflow item with remaining count 2, got %+v", overflow)
	}

	// Stress bound: 100 peers in snapshot still stays strictly below MAX_MENU_ITEMS (64).
	many := make([]Peer, 100)
	for i := range many {
		many[i] = Peer{
			ID:   strings.Repeat("x", 80) + string(rune('a'+(i%26))),
			Name: "Device",
			OS:   "Android",
		}
	}
	stressCmd := BuildMenu(Snapshot{
		LANURL:           "http://192.168.1.10:5050",
		HTTPSURL:         "https://192.168.1.10:5443",
		ConnectedPeers:   100,
		Peers:            many,
		OfficePINEnabled: true,
		OfficePIN:        "4821",
		AllowClipboard:   true,
		Feedback:         "Status message",
	})
	if len(stressCmd.Items) >= 64 {
		t.Fatalf("expected total menu items strictly < 64, got %d", len(stressCmd.Items))
	}
	for _, it := range stressCmd.Items {
		if len(it.ID) > MaxActionIDBytes {
			t.Fatalf("menu item ID %q exceeds MaxActionIDBytes (%d): len=%d", it.ID, MaxActionIDBytes, len(it.ID))
		}
	}
}

func TestPeerRingActionIDBoundsAndDeterminism(t *testing.T) {
	shortID := "dev_0123456789abcdef"
	gotShort := PeerRingActionID(shortID)
	if gotShort != "peer:ring:dev_0123456789abcdef" {
		t.Fatalf("unexpected short ring action ID: %q", gotShort)
	}
	if !IsPeerRingAction(gotShort) {
		t.Fatalf("expected IsPeerRingAction(%q) == true", gotShort)
	}

	// Two long IDs sharing the first 60 bytes must remain <= 63 bytes and produce distinct action IDs.
	prefix := strings.Repeat("a", 60)
	longA := prefix + "_alpha"
	longB := prefix + "_beta"
	idA := PeerRingActionID(longA)
	idB := PeerRingActionID(longB)
	if len(idA) > MaxActionIDBytes || len(idB) > MaxActionIDBytes {
		t.Fatalf("expected hashed action IDs <= %d bytes, got len(A)=%d len(B)=%d", MaxActionIDBytes, len(idA), len(idB))
	}
	if idA == idB {
		t.Fatalf("expected distinct action IDs for distinct long device IDs, both got %q", idA)
	}
	if idA != PeerRingActionID(longA) {
		t.Fatalf("expected deterministic PeerRingActionID")
	}
	if !IsPeerRingAction(idA) || !IsPeerRingAction(idB) {
		t.Fatalf("expected hashed IDs to satisfy IsPeerRingAction")
	}
	if PeerRingActionID("   ") != "" {
		t.Fatalf("expected empty action ID for blank device ID")
	}
	if IsPeerRingAction(PeerRingActionPrefix) {
		t.Fatalf("expected bare prefix without target not to match IsPeerRingAction")
	}
}

func TestBuildMenuWithCapabilitiesSubmenuMatchesSharedContract(t *testing.T) {
	rawSchema, err := os.ReadFile(filepath.Join("..", "..", "..", "tools", "tray-helper", "common", "tray-contract.schema.json"))
	if err != nil {
		t.Fatalf("failed to read shared tray contract schema: %v", err)
	}
	var parsed struct {
		Contract struct {
			ProtocolVersion int `json:"protocolVersion"`
			Limits          struct {
				MaxTopLevelItems       int `json:"maxTopLevelItems"`
				MaxSubmenuItems        int `json:"maxSubmenuItems"`
				MaxTotalSubmenuItems   int `json:"maxTotalSubmenuItems"`
				MaxActionIDBytes       int `json:"maxActionIdBytes"`
				MaxTextBytes           int `json:"maxTextBytes"`
				MaxVisiblePeersFlat    int `json:"maxVisiblePeersFlat"`
				MaxVisiblePeersSubmenu int `json:"maxVisiblePeersSubmenu"`
			} `json:"limits"`
			ActionIDs     map[string]string `json:"actionIds"`
			SubmenuLabels map[string]string `json:"submenuLabels"`
		} `json:"x-airbridge-contract"`
	}
	if err := json.Unmarshal(rawSchema, &parsed); err != nil {
		t.Fatalf("failed to parse shared tray contract schema: %v", err)
	}
	c := parsed.Contract
	if c.ProtocolVersion != ProtocolVersion {
		t.Fatalf("protocolVersion mismatch: schema=%d go=%d", c.ProtocolVersion, ProtocolVersion)
	}
	if c.Limits.MaxVisiblePeersFlat != MaxVisiblePeers || c.Limits.MaxVisiblePeersSubmenu != MaxVisibleSubmenuPeers {
		t.Fatalf("visible peer limits mismatch: schema=(%d,%d) go=(%d,%d)",
			c.Limits.MaxVisiblePeersFlat, c.Limits.MaxVisiblePeersSubmenu, MaxVisiblePeers, MaxVisibleSubmenuPeers)
	}
	if c.Limits.MaxActionIDBytes != MaxActionIDBytes {
		t.Fatalf("maxActionIdBytes mismatch: schema=%d go=%d", c.Limits.MaxActionIDBytes, MaxActionIDBytes)
	}

	longID := strings.Repeat("p", 70) + "_ios"
	cmd := BuildMenuWithCapabilities(Snapshot{
		LANURL:              "http://192.168.1.10:5050",
		HTTPSURL:            "https://192.168.1.10:5443",
		ConnectedPeers:      3,
		OfficePINEnabled:    true,
		OfficePIN:           "731942",
		HostClipboardPaused: false,
		ExcludePasswords:    true,
		AllowClipboard:      true,
		AutostartEnabled:    true,
		Peers: []Peer{
			{ID: "dev_android", Name: "Pixel 9 (731942)", OS: "Android"},
			{ID: "dev_mac", Name: "Studio Mac", OS: "macOS"},
			{ID: longID, Name: "iPhone 16 Pro", OS: "iOS"},
		},
	}, Capabilities{Submenu: true})

	if len(cmd.Items) > c.Limits.MaxTopLevelItems {
		t.Fatalf("top-level items %d exceed contract max %d", len(cmd.Items), c.Limits.MaxTopLevelItems)
	}
	if strings.Contains(cmd.Tooltip, "731942") {
		t.Fatalf("room PIN leaked into tooltip: %q", cmd.Tooltip)
	}

	var (
		androidSub   *MenuItem
		macSub       *MenuItem
		longPhoneSub *MenuItem
		clipSub      *MenuItem
		totalSub     int
	)
	for i := range cmd.Items {
		it := &cmd.Items[i]
		if len(it.ID) > c.Limits.MaxActionIDBytes {
			t.Fatalf("top-level ID %q exceeds max %d", it.ID, c.Limits.MaxActionIDBytes)
		}
		if strings.Contains(it.Label, "731942") {
			t.Fatalf("room PIN leaked into label %q", it.Label)
		}
		if it.Type == "submenu" {
			if len(it.Items) > c.Limits.MaxSubmenuItems {
				t.Fatalf("submenu %q child count %d exceeds max %d", it.ID, len(it.Items), c.Limits.MaxSubmenuItems)
			}
			totalSub += len(it.Items)
			for _, child := range it.Items {
				if child.Type == "submenu" {
					t.Fatalf("nested submenu forbidden under %q", it.ID)
				}
				if len(child.ID) > c.Limits.MaxActionIDBytes {
					t.Fatalf("child ID %q exceeds max %d", child.ID, c.Limits.MaxActionIDBytes)
				}
				if strings.Contains(child.Label, "731942") {
					t.Fatalf("room PIN leaked into child label %q", child.Label)
				}
			}
			switch it.ID {
			case PeerMenuActionID("dev_android"):
				androidSub = it
			case PeerMenuActionID("dev_mac"):
				macSub = it
			case PeerMenuActionID(longID):
				longPhoneSub = it
			case c.ActionIDs["clipboardSettingsSubmenu"]:
				clipSub = it
			}
		}
	}
	if totalSub > c.Limits.MaxTotalSubmenuItems {
		t.Fatalf("total submenu items %d exceed max %d", totalSub, c.Limits.MaxTotalSubmenuItems)
	}

	if androidSub == nil {
		t.Fatal("missing Android peer submenu")
	}
	if androidSub.Label != "Pixel 9 ([redacted])" {
		t.Fatalf("expected PIN-redacted Android submenu label, got %q", androidSub.Label)
	}
	if len(androidSub.Items) != 2 ||
		androidSub.Items[0].ID != PeerRingActionID("dev_android") ||
		androidSub.Items[0].Label != c.SubmenuLabels["ringDevice"] ||
		androidSub.Items[1].ID != c.ActionIDs["openDashboard"] ||
		androidSub.Items[1].Label != c.SubmenuLabels["openInAirBridge"] {
		t.Fatalf("unexpected Android submenu children: %+v", androidSub.Items)
	}

	if macSub == nil || len(macSub.Items) != 1 || macSub.Items[0].ID != c.ActionIDs["openDashboard"] {
		t.Fatalf("unexpected macOS submenu: %+v", macSub)
	}
	if longPhoneSub == nil || len(longPhoneSub.Items) != 2 || longPhoneSub.Items[0].ID != PeerRingActionID(longID) {
		t.Fatalf("unexpected long-ID iOS submenu: %+v", longPhoneSub)
	}

	if clipSub == nil || clipSub.Label != c.SubmenuLabels["clipboardSettings"] {
		t.Fatalf("missing or mislabeled Clipboard Settings submenu: %+v", clipSub)
	}
	if len(clipSub.Items) != 5 ||
		clipSub.Items[0].ID != c.ActionIDs["sendClipboardToPeers"] || !clipSub.Items[0].Enabled ||
		clipSub.Items[1].Type != "separator" ||
		clipSub.Items[2].ID != c.ActionIDs["toggleHostClipboardSync"] || !clipSub.Items[2].Checked ||
		clipSub.Items[3].ID != c.ActionIDs["toggleExcludePasswords"] || !clipSub.Items[3].Checked ||
		clipSub.Items[4].ID != c.ActionIDs["toggleRoomClipboard"] || !clipSub.Items[4].Checked {
		t.Fatalf("unexpected Clipboard Settings submenu items: %+v", clipSub.Items)
	}

	// Stress bound in submenu mode: 100 peers stay within contract limits.
	many := make([]Peer, 100)
	for i := range many {
		many[i] = Peer{
			ID:   strings.Repeat("x", 80) + string(rune('a'+(i%26))),
			Name: "Device",
			OS:   "Android",
		}
	}
	stress := BuildMenuWithCapabilities(Snapshot{
		LANURL:         "http://192.168.1.10:5050",
		ConnectedPeers: 100,
		Peers:          many,
		AllowClipboard: true,
	}, Capabilities{Submenu: true})
	if len(stress.Items) > c.Limits.MaxTopLevelItems {
		t.Fatalf("submenu stress items %d exceed max %d", len(stress.Items), c.Limits.MaxTopLevelItems)
	}
	stressChildren := 0
	for _, it := range stress.Items {
		if it.Type == "submenu" {
			stressChildren += len(it.Items)
		}
	}
	if stressChildren > c.Limits.MaxTotalSubmenuItems {
		t.Fatalf("submenu stress child items %d exceed max %d", stressChildren, c.Limits.MaxTotalSubmenuItems)
	}
}

func TestManagerCapabilityNegotiationAndLegacyFallback(t *testing.T) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	updates := make(chan UpdateCommand, 16)
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		scanner := bufio.NewScanner(inR)
		scanner.Buffer(make([]byte, 0, 4096), 64*1024)
		for scanner.Scan() {
			var cmd UpdateCommand
			if err := json.Unmarshal(scanner.Bytes(), &cmd); err == nil && cmd.Type == "update" {
				updates <- cmd
			}
		}
	}()

	m := New(Config{
		Snapshot: func() Snapshot {
			return Snapshot{
				LANURL:         "http://192.168.1.10:5050",
				ConnectedPeers: 1,
				AllowClipboard: true,
				Peers:          []Peer{{ID: "dev_1", Name: "Pixel 9", OS: "Android"}},
			}
		},
	})
	m.mu.Lock()
	m.stdin = inW
	m.mu.Unlock()

	loopDone := make(chan struct{})
	go func() {
		defer close(loopDone)
		m.readLoop(outR)
	}()

	defer func() {
		_ = outW.Close()
		<-loopDone
		m.Stop()
		_ = inR.Close()
		<-readDone
	}()

	nextUpdate := func() UpdateCommand {
		t.Helper()
		select {
		case cmd := <-updates:
			return cmd
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for tray update")
			return UpdateCommand{}
		}
	}

	hasSubmenu := func(cmd UpdateCommand) bool {
		for _, it := range cmd.Items {
			if it.Type == "submenu" {
				return true
			}
		}
		return false
	}

	// 1. Legacy ready without capabilities emits flat menu.
	_, _ = io.WriteString(outW, "{\"type\":\"ready\",\"backend\":\"appindicator\"}\n")
	legacyCmd := nextUpdate()
	if hasSubmenu(legacyCmd) {
		t.Fatal("expected flat menu for legacy ready event")
	}
	if m.Capabilities().Submenu {
		t.Fatal("expected Submenu capability to remain false for legacy ready")
	}

	// 2. v2 ready with submenu capability switches to nested submenus and leaves v3 capabilities false.
	_, _ = io.WriteString(outW, "{\"type\":\"ready\",\"backend\":\"appindicator\",\"protocolVersion\":2,\"capabilities\":{\"submenu\":true}}\n")
	v2Cmd := nextUpdate()
	if !hasSubmenu(v2Cmd) {
		t.Fatal("expected submenu items after v2 ready event")
	}
	if !m.Capabilities().Submenu || m.Capabilities().GlobalRevokeHotkey || m.Capabilities().StatusBadge {
		t.Fatalf("unexpected v2 capabilities: %+v", m.Capabilities())
	}
	if !m.IsReady() {
		t.Fatal("expected Manager.IsReady() == true after ready event")
	}

	// 3. v3 ready with globalRevokeHotkey and statusBadge capabilities.
	_, _ = io.WriteString(outW, "{\"type\":\"ready\",\"backend\":\"nsstatusbar\",\"protocolVersion\":3,\"capabilities\":{\"submenu\":true,\"globalRevokeHotkey\":true,\"statusBadge\":true}}\n")
	_ = nextUpdate()
	if !m.Capabilities().Submenu || !m.Capabilities().GlobalRevokeHotkey || !m.Capabilities().StatusBadge {
		t.Fatalf("expected all v3 capabilities true, got %+v", m.Capabilities())
	}

	// 4. Runtime fallback capabilities event disables globalRevokeHotkey without dropping tray readiness.
	_, _ = io.WriteString(outW, "{\"type\":\"capabilities\",\"protocolVersion\":3,\"capabilities\":{\"submenu\":true,\"globalRevokeHotkey\":false,\"statusBadge\":true}}\n")
	_ = nextUpdate()
	if m.Capabilities().GlobalRevokeHotkey || !m.Capabilities().StatusBadge || !m.IsReady() {
		t.Fatalf("expected runtime fallback to disable globalRevokeHotkey while staying ready, got caps=%+v ready=%v", m.Capabilities(), m.IsReady())
	}
}

func TestBuildMenuRemoteInputActiveAndRevokeAction(t *testing.T) {
	// v2 / flat helper still receives top-level Revoke Remote Control item and tooltip update.
	v2Active := BuildMenu(Snapshot{
		LANURL:           "http://192.168.1.10:5050",
		ConnectedPeers:   1,
		AllowRemoteInput: true,
	})
	if !v2Active.RemoteInputActive {
		t.Fatal("expected RemoteInputActive=true when AllowRemoteInput is enabled")
	}
	if !strings.Contains(v2Active.Tooltip, "Remote Control Active") {
		t.Fatalf("expected tooltip to indicate Remote Control Active, got %q", v2Active.Tooltip)
	}
	var foundRevoke bool
	for _, it := range v2Active.Items {
		if it.ID == ActionRevokeRemoteInput && it.Type == "item" && it.Enabled && it.Label == "Revoke Remote Control" {
			foundRevoke = true
			break
		}
	}
	if !foundRevoke {
		t.Fatalf("expected top-level Revoke Remote Control item in v2 fallback menu, got %+v", v2Active.Items)
	}

	// When AllowRemoteInput is false, RemoteInputActive is false and revoke item is omitted.
	inactive := BuildMenuWithCapabilities(Snapshot{
		LANURL:           "http://192.168.1.10:5050",
		ConnectedPeers:   1,
		AllowRemoteInput: false,
	}, Capabilities{Submenu: true, GlobalRevokeHotkey: true, StatusBadge: true})
	if inactive.RemoteInputActive {
		t.Fatal("expected RemoteInputActive=false when AllowRemoteInput is disabled")
	}
	if strings.Contains(inactive.Tooltip, "Remote Control Active") {
		t.Fatalf("did not expect Remote Control Active in tooltip when disabled, got %q", inactive.Tooltip)
	}
	for _, it := range inactive.Items {
		if it.ID == ActionRevokeRemoteInput {
			t.Fatal("did not expect revoke_remote_input item when AllowRemoteInput is disabled")
		}
	}

	// Verify Manager dispatches revoke_remote_input action events to OnAction.
	outR, outW := io.Pipe()
	gotAction := make(chan string, 1)
	m := New(Config{
		OnAction: func(actionID string) {
			gotAction <- actionID
		},
	})
	loopDone := make(chan struct{})
	go func() {
		defer close(loopDone)
		m.readLoop(outR)
	}()
	defer func() {
		_ = outW.Close()
		<-loopDone
		m.Stop()
	}()

	_, _ = io.WriteString(outW, "{\"type\":\"action\",\"id\":\"revoke_remote_input\"}\n")
	select {
	case actionID := <-gotAction:
		if actionID != ActionRevokeRemoteInput {
			t.Fatalf("expected %q, got %q", ActionRevokeRemoteInput, actionID)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for revoke_remote_input action dispatch")
	}
}

func TestManagerRefreshDoesNotEscapeHTMLCharacters(t *testing.T) {
	pr, pw := io.Pipe()
	rawLines := make(chan string, 4)
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		scanner := bufio.NewScanner(pr)
		for scanner.Scan() {
			rawLines <- scanner.Text()
		}
	}()

	m := New(Config{
		Snapshot: func() Snapshot {
			return Snapshot{
				LANURL:         "http://192.168.1.10:5050",
				ConnectedPeers: 1,
				AllowClipboard: true,
				Peers: []Peer{
					{ID: "peer_1", Name: "Alice & Bob <Studio>", OS: "Android"},
				},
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

	m.Refresh()

	select {
	case line := <-rawLines:
		if strings.Contains(line, `\u0026`) || strings.Contains(line, `\u003c`) || strings.Contains(line, `\u003e`) {
			t.Fatalf("expected unescaped HTML characters in tray JSON payload, got: %s", line)
		}
		if !strings.Contains(line, "Ring Alice & Bob <Studio>") {
			t.Fatalf("expected literal peer label in tray JSON payload, got: %s", line)
		}
		var cmd UpdateCommand
		if err := json.Unmarshal([]byte(line), &cmd); err != nil {
			t.Fatalf("expected valid JSON line, got error %v for: %s", err, line)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for tray JSON payload")
	}
}

func TestParseHelperCapabilitiesDragDropV4AndGatedDropDispatch(t *testing.T) {
	// v4 helper advertising dragDrop: true
	v4Caps := ParseHelperCapabilities(4, &Capabilities{
		Submenu:            true,
		GlobalRevokeHotkey: true,
		StatusBadge:        true,
		DragDrop:           true,
	})
	if !v4Caps.DragDrop || !v4Caps.Submenu || !v4Caps.GlobalRevokeHotkey || !v4Caps.StatusBadge {
		t.Fatalf("expected full v4 capabilities, got %+v", v4Caps)
	}

	// v4 helper without explicit dragDrop capability must default DragDrop=false
	v4NoCaps := ParseHelperCapabilities(4, nil)
	if v4NoCaps.DragDrop {
		t.Fatalf("expected DragDrop=false when capabilities object omitted, got %+v", v4NoCaps)
	}
	v3Caps := ParseHelperCapabilities(3, &Capabilities{Submenu: true, StatusBadge: true})
	if v3Caps.DragDrop {
		t.Fatalf("expected DragDrop=false for v3 helper, got %+v", v3Caps)
	}

	// Verify readLoop ignores drop events until helper negotiates dragDrop: true,
	// then dispatches structured paths, URLs, text, and oversized drop events.
	outR, outW := io.Pipe()
	gotDrops := make(chan DropEvent, 4)
	m := New(Config{
		OnDrop: func(evt DropEvent) {
			gotDrops <- evt
		},
	})
	loopDone := make(chan struct{})
	go func() {
		defer close(loopDone)
		m.readLoop(outR)
	}()
	defer func() {
		_ = outW.Close()
		<-loopDone
		m.Stop()
	}()

	// Before dragDrop capability is negotiated, drop event must be ignored.
	_, _ = io.WriteString(outW, "{\"type\":\"ready\",\"backend\":\"nsstatusbar\",\"protocolVersion\":3,\"capabilities\":{\"submenu\":true}}\n")
	_, _ = io.WriteString(outW, "{\"type\":\"drop\",\"paths\":[\"/tmp/ignored.txt\"]}\n")
	select {
	case evt := <-gotDrops:
		t.Fatalf("expected drop event to be ignored without dragDrop capability, got %+v", evt)
	case <-time.After(60 * time.Millisecond):
	}

	// Negotiate v4 dragDrop: true and emit file, URL, and oversized drops.
	_, _ = io.WriteString(outW, "{\"type\":\"ready\",\"backend\":\"nsstatusbar\",\"protocolVersion\":4,\"capabilities\":{\"submenu\":true,\"globalRevokeHotkey\":true,\"statusBadge\":true,\"dragDrop\":true}}\n")
	_, _ = io.WriteString(outW, "{\"type\":\"drop\",\"paths\":[\"/tmp/a.txt\",\"/tmp/folder\"]}\n")
	_, _ = io.WriteString(outW, "{\"type\":\"drop\",\"urls\":[\"https://example.com\"]}\n")
	_, _ = io.WriteString(outW, "{\"type\":\"drop\",\"text\":\"hello world\"}\n")
	_, _ = io.WriteString(outW, "{\"type\":\"drop\",\"oversized\":true}\n")

	wantCount := 4
	received := make([]DropEvent, 0, wantCount)
	for len(received) < wantCount {
		select {
		case evt := <-gotDrops:
			received = append(received, evt)
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for drop events, got %d/%d: %+v", len(received), wantCount, received)
		}
	}

	if !m.Capabilities().DragDrop {
		t.Fatalf("expected Manager.Capabilities().DragDrop == true")
	}
	var sawPaths, sawURLs, sawText, sawOversized bool
	for _, evt := range received {
		switch {
		case len(evt.Paths) == 2 && evt.Paths[0] == "/tmp/a.txt" && evt.Paths[1] == "/tmp/folder":
			sawPaths = true
		case len(evt.URLs) == 1 && evt.URLs[0] == "https://example.com":
			sawURLs = true
		case evt.Text == "hello world":
			sawText = true
		case evt.Oversized:
			sawOversized = true
		}
	}
	if !sawPaths || !sawURLs || !sawText || !sawOversized {
		t.Fatalf("missing expected drop events: paths=%v urls=%v text=%v oversized=%v (%+v)",
			sawPaths, sawURLs, sawText, sawOversized, received)
	}
}

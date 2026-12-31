package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestBrowserCommand(t *testing.T) {
	url := "http://localhost:5050"

	name, args := browserCommand("darwin", url)
	if name != "bash" {
		t.Fatalf("browserCommand(darwin) name = %q, want %q", name, "bash")
	}
	if len(args) != 4 || args[0] != "-c" || args[2] != "airbridge-open" || args[3] != url {
		t.Fatalf("browserCommand(darwin) args = %v, want [-c <script> airbridge-open %q]", args, url)
	}
	script := args[1]
	for _, want := range []string{
		"osascript",
		"Google Chrome",
		"Brave Browser",
		"Microsoft Edge",
		"Safari",
		"open -n -a",
		"--user-data-dir=",
		"Library/Application Support/AirBridge/chrome-profile",
	} {
		if !strings.Contains(script, want) {
			t.Errorf("darwin browser script missing %q", want)
		}
	}

	// Additional candidate origins (HTTPS, LAN) are forwarded to the darwin helper.
	_, multiArgs := browserCommand("darwin", url, "https://localhost:5443", "http://192.168.1.42:5050")
	if len(multiArgs) != 6 || multiArgs[3] != url || multiArgs[4] != "https://localhost:5443" || multiArgs[5] != "http://192.168.1.42:5050" {
		t.Fatalf("browserCommand(darwin, multi-origin) args = %v", multiArgs)
	}

	tests := []struct {
		goos     string
		wantName string
		wantArgs []string
	}{
		{
			goos:     "windows",
			wantName: "rundll32",
			wantArgs: []string{"url.dll,FileProtocolHandler", url},
		},
		{
			goos:     "linux",
			wantName: "xdg-open",
			wantArgs: []string{url},
		},
	}

	for _, tc := range tests {
		name, args := browserCommand(tc.goos, url)
		if name != tc.wantName || !reflect.DeepEqual(args, tc.wantArgs) {
			t.Errorf("browserCommand(%q, %q) = (%q, %v), want (%q, %v)",
				tc.goos, url, name, args, tc.wantName, tc.wantArgs)
		}
	}
}

func TestOpenBrowserMissingBinaryReturnsError(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	if err := openBrowserForOS("linux", "http://localhost:5050"); err == nil {
		t.Fatalf("expected error when xdg-open is not in PATH")
	}
	if err := openBrowserForOS("darwin", "http://localhost:5050"); err == nil {
		t.Fatalf("expected error when bash is not in PATH")
	}
}

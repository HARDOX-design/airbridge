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
		"open -a",
		"--user-data-dir=",
		"Library/Application Support/AirBridge/chrome-profile",
	} {
		if !strings.Contains(script, want) {
			t.Errorf("darwin browser script missing %q", want)
		}
	}
	if strings.Contains(script, "open -na") {
		t.Errorf("darwin browser script must not use open -na")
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

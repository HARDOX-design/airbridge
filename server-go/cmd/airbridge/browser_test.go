package main

import (
	"reflect"
	"testing"
)

func TestBrowserCommand(t *testing.T) {
	url := "http://localhost:5050"
	tests := []struct {
		goos     string
		wantName string
		wantArgs []string
	}{
		{
			goos:     "darwin",
			wantName: "open",
			wantArgs: []string{url},
		},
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
}

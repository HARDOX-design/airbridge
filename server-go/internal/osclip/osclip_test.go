package osclip

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestParseMacClipboardImageInfo(t *testing.T) {
	// Real macOS `clipboard info` output with PNGf + JPEG picture + TIFF picture.
	realMac := `«class PNGf», 192172, «class AVIF», 47842, JPEG picture, 158958, TIFF picture, 12044054`
	desc, ok := ParseMacClipboardImageInfo(realMac)
	if !ok || desc.AppleClass != "PNGf" || desc.Size != 192172 || desc.Signature != "PNGf:192172" {
		t.Fatalf("unexpected PNGf parse: ok=%v desc=%+v", ok, desc)
	}

	jpegOnly := `«class utf8», 12, JPEG picture, 4096`
	desc, ok = ParseMacClipboardImageInfo(jpegOnly)
	if !ok || desc.AppleClass != "JPEG" || desc.Size != 4096 || desc.Ext != "jpg" {
		t.Fatalf("unexpected JPEG picture parse: ok=%v desc=%+v", ok, desc)
	}

	tiffOnly := `TIFF picture, 88888`
	desc, ok = ParseMacClipboardImageInfo(tiffOnly)
	if !ok || desc.AppleClass != "TIFF" || desc.Size != 88888 {
		t.Fatalf("unexpected TIFF picture parse: ok=%v desc=%+v", ok, desc)
	}

	if _, ok := ParseMacClipboardImageInfo(`«class utf8», 42, string, 42`); ok {
		t.Fatalf("expected text-only clipboard info to return false")
	}
}

func TestWatcherPrefersImageAndSuppressesEcho(t *testing.T) {
	var gotText []string
	var gotImg [][]byte
	curText := "caption.png"
	curSig := "PNGf:100"
	curImg := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3}

	w := New(Config{
		Platform: "darwin",
		OnText:   func(t string) { gotText = append(gotText, t) },
		OnImage:  func(d []byte, _ string) { gotImg = append(gotImg, d) },
		readText: func() string { return curText },
		readImageSig: func() string {
			return curSig
		},
		readImageData: func(_ string) ([]byte, string, bool) {
			return curImg, "shot.png", true
		},
	})

	// Even when text is also on the pasteboard, a new screenshot triggers OnImage only.
	w.CheckOnce()
	if len(gotImg) != 1 || len(gotText) != 0 {
		t.Fatalf("expected 1 image and 0 text, got img=%d text=%d", len(gotImg), len(gotText))
	}

	// Same image signature again produces zero duplicate events.
	w.CheckOnce()
	if len(gotImg) != 1 {
		t.Fatalf("expected duplicate screenshot suppressed, got %d", len(gotImg))
	}

	// Changing signature with same image bytes suppresses echo via SHA-256.
	curSig = "PNGf:200"
	w.CheckOnce()
	if len(gotImg) != 1 {
		t.Fatalf("expected echo suppressed by sha256, got %d", len(gotImg))
	}

	// New text with no new image syncs text.
	curSig = ""
	curText = "hello phone"
	w.CheckOnce()
	if len(gotText) != 1 || gotText[0] != "hello phone" {
		t.Fatalf("expected text sync, got %v", gotText)
	}

	// Echo suppression via SetLastText.
	w.SetLastText("from phone")
	curText = "from phone"
	w.CheckOnce()
	if len(gotText) != 1 {
		t.Fatalf("expected SetLastText echo suppression, got %v", gotText)
	}
}

func TestStartSeedsClipboardWhenCanSyncIsFalse(t *testing.T) {
	var canSync atomic.Bool
	var gotText []string
	var gotImg [][]byte

	curText := "pre-existing secret"
	curSig := "PNGf:128"
	curImg := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 9, 8, 7}

	w := New(Config{
		Platform:    "darwin",
		SeedOnStart: true,
		CanSync:     func() bool { return canSync.Load() },
		OnText:      func(text string) { gotText = append(gotText, text) },
		OnImage:     func(data []byte, _ string) { gotImg = append(gotImg, data) },
		readText:    func() string { return curText },
		readImageSig: func() string {
			return curSig
		},
		readImageData: func(_ string) ([]byte, string, bool) {
			return curImg, "boot.png", true
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w.Start(ctx)
	defer w.Stop()

	deadline := time.Now().Add(2 * time.Second)
	for {
		w.mu.Lock()
		done := w.seedDone
		w.mu.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for startup seed to complete")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Simulate first peer connecting later.
	canSync.Store(true)

	// Pre-existing image must be suppressed as stale.
	w.CheckOnce()
	if len(gotImg) != 0 || len(gotText) != 0 {
		t.Fatalf("expected stale boot image suppressed, got img=%d text=%d", len(gotImg), len(gotText))
	}

	// Even if image signature changes to same bytes, hash must still suppress it.
	curSig = "PNGf:999"
	w.CheckOnce()
	if len(gotImg) != 0 {
		t.Fatalf("expected stale boot image suppressed by seeded hash, got img=%d", len(gotImg))
	}

	// Clearing image reveals pre-existing text, which must also be suppressed by seeded lastText.
	curSig = ""
	w.CheckOnce()
	if len(gotText) != 0 {
		t.Fatalf("expected stale boot text suppressed by seeded lastText, got %v", gotText)
	}

	// Brand-new text copied after boot must sync normally.
	curText = "fresh text after peer joined"
	w.CheckOnce()
	if len(gotText) != 1 || gotText[0] != curText {
		t.Fatalf("expected fresh text to sync, got %v", gotText)
	}
}

func TestLinuxCapabilityProbe(t *testing.T) {
	notFound := func(name string) (string, error) {
		return "", errors.New("not found: " + name)
	}
	mapEnv := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}
	mapLook := func(m map[string]string) func(string) (string, error) {
		return func(name string) (string, error) {
			if p, ok := m[name]; ok {
				return p, nil
			}
			return "", errors.New("not found: " + name)
		}
	}

	cases := []struct {
		name      string
		env       map[string]string
		bins      map[string]string
		supported bool
		wantTool  string
	}{
		{
			name:      "headless without display",
			env:       map[string]string{},
			bins:      map[string]string{"wl-copy": "/usr/bin/wl-copy", "xclip": "/usr/bin/xclip"},
			supported: false,
			wantTool:  "",
		},
		{
			name:      "wayland with wl-copy",
			env:       map[string]string{"WAYLAND_DISPLAY": "wayland-0"},
			bins:      map[string]string{"wl-copy": "/usr/bin/wl-copy"},
			supported: true,
			wantTool:  "wl-copy",
		},
		{
			name:      "wayland missing wl-copy falls back to x11 xclip",
			env:       map[string]string{"WAYLAND_DISPLAY": "wayland-0", "DISPLAY": ":0"},
			bins:      map[string]string{"xclip": "/usr/bin/xclip"},
			supported: true,
			wantTool:  "xclip",
		},
		{
			name:      "x11 with xclip",
			env:       map[string]string{"DISPLAY": ":0"},
			bins:      map[string]string{"xclip": "/usr/bin/xclip"},
			supported: true,
			wantTool:  "xclip",
		},
		{
			name:      "x11 without xclip",
			env:       map[string]string{"DISPLAY": ":0"},
			bins:      map[string]string{},
			supported: false,
			wantTool:  "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			lp := notFound
			if len(tc.bins) > 0 {
				lp = mapLook(tc.bins)
			}
			w := New(Config{
				Platform: "linux",
				getenv:   mapEnv(tc.env),
				lookPath: lp,
			})
			if w.Supported() != tc.supported {
				t.Fatalf("Supported()=%v want %v", w.Supported(), tc.supported)
			}
			if w.linuxCopyTool != tc.wantTool {
				t.Fatalf("linuxCopyTool=%q want %q", w.linuxCopyTool, tc.wantTool)
			}
		})
	}
}

func TestLinuxWriteImageFile(t *testing.T) {
	imgBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x42, 0x43}
	tmpDir := t.TempDir()
	imgPath := filepath.Join(tmpDir, "clip.png")
	if err := os.WriteFile(imgPath, imgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	// Headless Linux must be a clean no-op.
	headless := New(Config{
		Platform: "linux",
		getenv:   func(string) string { return "" },
		lookPath: func(string) (string, error) { return "/usr/bin/wl-copy", nil },
	})
	if err := headless.WriteImageFile(imgPath, "image/png", "abc123"); err != nil {
		t.Fatalf("expected headless WriteImageFile no-op, got err: %v", err)
	}

	if runtime.GOOS == "windows" {
		t.Skip("shell stub verification requires POSIX sh")
	}

	makeStub := func(t *testing.T, name string) (stubPath, argsOut, stdinOut string) {
		t.Helper()
		stubPath = filepath.Join(tmpDir, name)
		argsOut = filepath.Join(tmpDir, name+".args")
		stdinOut = filepath.Join(tmpDir, name+".stdin")
		script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + argsOut + "\"\ncat > \"" + stdinOut + "\"\n"
		if err := os.WriteFile(stubPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		return stubPath, argsOut, stdinOut
	}

	// Wayland + wl-copy
	wlStub, wlArgsFile, wlStdinFile := makeStub(t, "wl-copy")
	wlWatcher := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "WAYLAND_DISPLAY" {
				return "wayland-0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "wl-copy" {
				return wlStub, nil
			}
			return "", errors.New("not found")
		},
	})
	if err := wlWatcher.WriteImageFile(imgPath, "image/png", "deadbeef"); err != nil {
		t.Fatalf("wl-copy WriteImageFile failed: %v", err)
	}
	wlArgs, err := os.ReadFile(wlArgsFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(wlArgs)); got != "--type\nimage/png" {
		t.Fatalf("unexpected wl-copy args: %q", got)
	}
	wlStdin, err := os.ReadFile(wlStdinFile)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(wlStdin, imgBytes) {
		t.Fatalf("wl-copy stdin mismatch: got %x want %x", wlStdin, imgBytes)
	}

	// X11 + xclip
	xcStub, xcArgsFile, xcStdinFile := makeStub(t, "xclip")
	xcWatcher := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "xclip" {
				return xcStub, nil
			}
			return "", errors.New("not found")
		},
	})
	if err := xcWatcher.WriteImageFile(imgPath, "image/jpeg", "cafebabe"); err != nil {
		t.Fatalf("xclip WriteImageFile failed: %v", err)
	}
	xcArgs, err := os.ReadFile(xcArgsFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(xcArgs)); got != "-selection\nclipboard\n-t\nimage/jpeg\n-i" {
		t.Fatalf("unexpected xclip args: %q", got)
	}
	xcStdin, err := os.ReadFile(xcStdinFile)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(xcStdin, imgBytes) {
		t.Fatalf("xclip stdin mismatch: got %x want %x", xcStdin, imgBytes)
	}
}

func TestWatcherScriptsIncludeSecretMarkerFiltering(t *testing.T) {
	macScript := FormatMacWatcherScript(500 * time.Millisecond)
	for _, marker := range []string{
		"org.nspasteboard.ConcealedType",
		"org.nspasteboard.TransientType",
		"org.nspasteboard.AutoGeneratedType",
		"const excludePasswords = true;",
	} {
		if !strings.Contains(macScript, marker) {
			t.Fatalf("expected macOS watcher script to contain %q", marker)
		}
	}
	macOff := FormatMacWatcherScriptWithOptions(500*time.Millisecond, false)
	if !strings.Contains(macOff, "const excludePasswords = false;") {
		t.Fatalf("expected macOS watcher script with excludePasswords=false to disable check")
	}

	winScript := FormatWinWatcherScript(500 * time.Millisecond)
	for _, token := range []string{
		"RegisterClipboardFormat",
		"IsClipboardFormatAvailable",
		"ExcludeClipboardContentFromMonitorProcessing",
		"CanIncludeInClipboardHistory",
		"$excludePasswords = $true",
	} {
		if !strings.Contains(winScript, token) {
			t.Fatalf("expected Windows watcher script to contain %q", token)
		}
	}
	winOff := FormatWinWatcherScriptWithOptions(500*time.Millisecond, false)
	if !strings.Contains(winOff, "$excludePasswords = $false") {
		t.Fatalf("expected Windows watcher script with excludePasswords=false to disable check")
	}
}

func TestDefaultReadTextSecretMarkerFiltering(t *testing.T) {
	// macOS concealed / transient / auto-generated markers skip pbpaste
	for _, markerOut := range []string{
		"CONCEALED\n",
		"org.nspasteboard.ConcealedType\n",
		"org.nspasteboard.TransientType\n",
		"org.nspasteboard.AutoGeneratedType\n",
	} {
		var cmds []string
		w := New(Config{
			Platform: "darwin",
			runCmd: func(_ context.Context, name string, _ []string, _ []string) ([]byte, error) {
				cmds = append(cmds, name)
				if name == "osascript" {
					return []byte(markerOut), nil
				}
				return []byte("top-secret-password"), nil
			},
		})
		if got := w.defaultReadText(); got != "" {
			t.Fatalf("expected empty text for concealed marker %q, got %q", markerOut, got)
		}
		if len(cmds) != 1 || cmds[0] != "osascript" {
			t.Fatalf("expected only osascript to run for concealed marker, got %v", cmds)
		}
	}

	// macOS fail closed when osascript marker check errors
	var errCmds []string
	wErr := New(Config{
		Platform: "darwin",
		runCmd: func(_ context.Context, name string, _ []string, _ []string) ([]byte, error) {
			errCmds = append(errCmds, name)
			if name == "osascript" {
				return nil, errors.New("osascript error")
			}
			return []byte("top-secret-password"), nil
		},
	})
	if got := wErr.defaultReadText(); got != "" {
		t.Fatalf("expected fail-closed empty text on marker check error, got %q", got)
	}
	if len(errCmds) != 1 || errCmds[0] != "osascript" {
		t.Fatalf("expected pbpaste not to run on marker check error, got %v", errCmds)
	}

	// macOS normal pasteboard reads pbpaste
	var okCmds []string
	wOk := New(Config{
		Platform: "darwin",
		runCmd: func(_ context.Context, name string, _ []string, _ []string) ([]byte, error) {
			okCmds = append(okCmds, name)
			if name == "osascript" {
				return []byte("OK\n"), nil
			}
			return []byte("hello world"), nil
		},
	})
	if got := wOk.defaultReadText(); got != "hello world" {
		t.Fatalf("expected normal text, got %q", got)
	}
	if len(okCmds) != 2 || okCmds[0] != "osascript" || okCmds[1] != "pbpaste" {
		t.Fatalf("expected osascript then pbpaste, got %v", okCmds)
	}

	// Windows read-time check includes monitor-exclusion formats
	var winArgs []string
	wWin := New(Config{
		Platform: "windows",
		runCmd: func(_ context.Context, _ string, args []string, _ []string) ([]byte, error) {
			winArgs = append([]string(nil), args...)
			return []byte(""), nil
		},
	})
	if got := wWin.defaultReadText(); got != "" {
		t.Fatalf("expected empty text for excluded Windows clipboard, got %q", got)
	}
	joined := strings.Join(winArgs, " ")
	if !strings.Contains(joined, "ExcludeClipboardContentFromMonitorProcessing") ||
		!strings.Contains(joined, "CanIncludeInClipboardHistory") ||
		!strings.Contains(joined, "IsClipboardFormatAvailable") {
		t.Fatalf("expected Windows read command to check exclusion formats, got %q", joined)
	}
}

func TestReseedOnResumeSuppressesPausedCopies(t *testing.T) {
	var paused atomic.Bool
	var gotText []string
	var gotImg [][]byte

	curText := "initial"
	curSig := ""
	curImg := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3}

	w := New(Config{
		Platform: "darwin",
		CanSync:  func() bool { return !paused.Load() },
		OnText:   func(txt string) { gotText = append(gotText, txt) },
		OnImage:  func(data []byte, _ string) { gotImg = append(gotImg, data) },
		readText: func() string { return curText },
		readImageSig: func() string {
			return curSig
		},
		readImageData: func(_ string) ([]byte, string, bool) {
			return curImg, "paused.png", true
		},
	})

	// Pause and copy private text + image
	paused.Store(true)
	curText = "copied while paused"
	curSig = "PNGf:321"
	w.CheckOnce()
	if len(gotText) != 0 || len(gotImg) != 0 {
		t.Fatalf("expected no broadcasts while paused, got text=%d img=%d", len(gotText), len(gotImg))
	}

	// Resume: reseed first, then allow sync
	w.Reseed()
	paused.Store(false)
	w.CheckOnce()
	if len(gotText) != 0 || len(gotImg) != 0 {
		t.Fatalf("expected paused clipboard items suppressed after Reseed, got text=%d img=%d", len(gotText), len(gotImg))
	}

	// Clearing image reveals paused text, which must also be suppressed
	curSig = ""
	w.CheckOnce()
	if len(gotText) != 0 {
		t.Fatalf("expected paused text suppressed after Reseed, got %v", gotText)
	}

	// Subsequent new copy after resume broadcasts normally
	curText = "fresh after resume"
	w.CheckOnce()
	if len(gotText) != 1 || gotText[0] != "fresh after resume" {
		t.Fatalf("expected fresh text to broadcast after resume, got %v", gotText)
	}
}

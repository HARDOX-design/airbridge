package osclip

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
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
	macScript := FormatMacWatcherScriptWithOptions(500*time.Millisecond, true)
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

	winScript := FormatWinWatcherScriptWithOptions(500*time.Millisecond, true)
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

func TestLinuxCapabilityProbeReadAndWatchTools(t *testing.T) {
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
		name           string
		env            map[string]string
		bins           map[string]string
		wantCopyTool   string
		wantReadTool   string
		wantSupported  bool
		wantWatch      bool
		wantPersistent bool
	}{
		{
			name:           "wayland full",
			env:            map[string]string{"WAYLAND_DISPLAY": "wayland-0"},
			bins:           map[string]string{"wl-copy": "/usr/bin/wl-copy", "wl-paste": "/usr/bin/wl-paste"},
			wantCopyTool:   "wl-copy",
			wantReadTool:   "wl-paste",
			wantSupported:  true,
			wantWatch:      true,
			wantPersistent: true,
		},
		{
			name:           "x11 xclip",
			env:            map[string]string{"DISPLAY": ":0"},
			bins:           map[string]string{"xclip": "/usr/bin/xclip"},
			wantCopyTool:   "xclip",
			wantReadTool:   "xclip",
			wantSupported:  true,
			wantWatch:      true,
			wantPersistent: false,
		},
		{
			name:           "x11 xsel fallback",
			env:            map[string]string{"DISPLAY": ":0"},
			bins:           map[string]string{"xsel": "/usr/bin/xsel"},
			wantCopyTool:   "xsel",
			wantReadTool:   "xsel",
			wantSupported:  true,
			wantWatch:      true,
			wantPersistent: false,
		},
		{
			name:           "headless linux",
			env:            map[string]string{},
			bins:           map[string]string{"wl-copy": "/usr/bin/wl-copy", "wl-paste": "/usr/bin/wl-paste", "xclip": "/usr/bin/xclip"},
			wantCopyTool:   "",
			wantReadTool:   "",
			wantSupported:  false,
			wantWatch:      false,
			wantPersistent: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := New(Config{
				Platform: "linux",
				getenv:   mapEnv(tc.env),
				lookPath: mapLook(tc.bins),
			})
			if w.linuxCopyTool != tc.wantCopyTool {
				t.Fatalf("linuxCopyTool=%q want %q", w.linuxCopyTool, tc.wantCopyTool)
			}
			if w.linuxReadTool != tc.wantReadTool {
				t.Fatalf("linuxReadTool=%q want %q", w.linuxReadTool, tc.wantReadTool)
			}
			if w.Supported() != tc.wantSupported {
				t.Fatalf("Supported()=%v want %v", w.Supported(), tc.wantSupported)
			}
			if w.watchSupported() != tc.wantWatch {
				t.Fatalf("watchSupported()=%v want %v", w.watchSupported(), tc.wantWatch)
			}
			if w.hasPersistentWatcher() != tc.wantPersistent {
				t.Fatalf("hasPersistentWatcher()=%v want %v", w.hasPersistentWatcher(), tc.wantPersistent)
			}
		})
	}
}

func TestLinuxTextReadAndWriteBackends(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub verification requires POSIX sh")
	}
	tmpDir := t.TempDir()

	writeStub := func(name, body string) string {
		p := filepath.Join(tmpDir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body), 0o700); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// Test wl-paste / wl-copy
	wlReadArgs := filepath.Join(tmpDir, "wl-paste.args")
	wlWriteArgs := filepath.Join(tmpDir, "wl-copy.args")
	wlWriteIn := filepath.Join(tmpDir, "wl-copy.in")
	wlPasteStub := writeStub("wl-paste", `printf '%s\n' "$@" > "`+wlReadArgs+`"; printf 'hello-wayland'`)
	wlCopyStub := writeStub("wl-copy", `printf '%s\n' "$@" > "`+wlWriteArgs+`"; cat > "`+wlWriteIn+`"`)

	wl := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "WAYLAND_DISPLAY" {
				return "wayland-0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			switch bin {
			case "wl-paste":
				return wlPasteStub, nil
			case "wl-copy":
				return wlCopyStub, nil
			default:
				return "", errors.New("not found")
			}
		},
	})
	if got := wl.defaultReadText(); got != "hello-wayland" {
		t.Fatalf("wl-paste read=%q want %q", got, "hello-wayland")
	}
	if args, _ := os.ReadFile(wlReadArgs); strings.TrimSpace(string(args)) != "--no-newline" {
		t.Fatalf("wl-paste args=%q want --no-newline", string(args))
	}
	if err := wl.WriteText("copied-wayland"); err != nil {
		t.Fatalf("wl-copy WriteText failed: %v", err)
	}
	if got, _ := os.ReadFile(wlWriteIn); string(got) != "copied-wayland" {
		t.Fatalf("wl-copy stdin=%q want copied-wayland", string(got))
	}

	// Test xsel read and write
	xselArgs := filepath.Join(tmpDir, "xsel.args")
	xselIn := filepath.Join(tmpDir, "xsel.in")
	xselStub := writeStub("xsel", `printf '%s\n' "$@" > "`+xselArgs+`"
if [ "$2" = "--output" ]; then
  printf 'hello-xsel'
else
  cat > "`+xselIn+`"
fi
`)
	xs := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "xsel" {
				return xselStub, nil
			}
			return "", errors.New("not found")
		},
	})
	if got := xs.defaultReadText(); got != "hello-xsel" {
		t.Fatalf("xsel read=%q want hello-xsel", got)
	}
	if args, _ := os.ReadFile(xselArgs); strings.TrimSpace(string(args)) != "--clipboard\n--output" {
		t.Fatalf("xsel read args=%q", string(args))
	}
	if err := xs.WriteText("copied-xsel"); err != nil {
		t.Fatalf("xsel WriteText failed: %v", err)
	}
	if args, _ := os.ReadFile(xselArgs); strings.TrimSpace(string(args)) != "--clipboard\n--input" {
		t.Fatalf("xsel write args=%q", string(args))
	}
	if got, _ := os.ReadFile(xselIn); string(got) != "copied-xsel" {
		t.Fatalf("xsel stdin=%q want copied-xsel", string(got))
	}
}

func TestLinuxImageReadTwoConsecutivePNGsAndEchoSuppression(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub verification requires POSIX sh")
	}
	tmpDir := t.TempDir()
	png1 := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x01, 0x11}
	png2 := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x01, 0x22}
	png3Echo := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x01, 0x33}
	activeImgFile := filepath.Join(tmpDir, "active.png")
	if err := os.WriteFile(activeImgFile, png1, 0o600); err != nil {
		t.Fatal(err)
	}

	xclipStub := filepath.Join(tmpDir, "xclip")
	script := `#!/bin/sh
if [ "$5" = "TARGETS" ]; then
  printf 'TARGETS\nimage/png\n'
elif [ "$5" = "image/png" ]; then
  cat "` + activeImgFile + `"
fi
`
	if err := os.WriteFile(xclipStub, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	var gotImages [][]byte
	w := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "xclip" {
				return xclipStub, nil
			}
			return "", errors.New("not found")
		},
		OnImage: func(data []byte, _ string) {
			cp := make([]byte, len(data))
			copy(cp, data)
			gotImages = append(gotImages, cp)
		},
	})

	// First PNG syncs
	w.CheckOnce()
	if len(gotImages) != 1 || !bytes.Equal(gotImages[0], png1) {
		t.Fatalf("expected first PNG synced, got %d", len(gotImages))
	}

	// Same PNG again is suppressed
	w.CheckOnce()
	if len(gotImages) != 1 {
		t.Fatalf("expected duplicate PNG suppressed, got %d", len(gotImages))
	}

	// Second distinct PNG ALSO syncs (not dropped by static MIME signature)
	if err := os.WriteFile(activeImgFile, png2, 0o600); err != nil {
		t.Fatal(err)
	}
	w.CheckOnce()
	if len(gotImages) != 2 || !bytes.Equal(gotImages[1], png2) {
		t.Fatalf("expected second distinct PNG synced, got %d", len(gotImages))
	}

	// Incoming peer image sets lastImageHash -> echo is suppressed
	w.SetLastImageHash(sha256Hex(png3Echo))
	if err := os.WriteFile(activeImgFile, png3Echo, 0o600); err != nil {
		t.Fatal(err)
	}
	w.CheckOnce()
	if len(gotImages) != 2 {
		t.Fatalf("expected echo PNG suppressed via SHA-256, got %d", len(gotImages))
	}
}

func TestLinuxWaylandWatchEmitsMonotonicTokensAndStopsCleanly(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub verification requires POSIX sh")
	}
	tmpDir := t.TempDir()
	wlPasteStub := filepath.Join(tmpDir, "wl-paste")
	// Emit two identical lines when called with --watch, then sleep until terminated.
	script := `#!/bin/sh
if [ "$1" = "--watch" ]; then
  printf 'changed\n'
  printf 'changed\n'
  sleep 30
  exit 0
fi
exit 1
`
	if err := os.WriteFile(wlPasteStub, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	var checkCount atomic.Int32
	var canSync atomic.Bool
	canSync.Store(true)

	w := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "WAYLAND_DISPLAY" {
				return "wayland-0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "wl-paste" {
				return wlPasteStub, nil
			}
			return "", errors.New("not found")
		},
		CanSync: func() bool { return canSync.Load() },
		readImageSig: func() string {
			return ""
		},
		readText: func() string {
			n := checkCount.Add(1)
			return "clip-" + string(rune('0'+n))
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w.Start(ctx)
	defer w.Stop()

	deadline := time.Now().Add(3 * time.Second)
	for checkCount.Load() < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for 2 Wayland watch events, got %d", checkCount.Load())
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Disconnecting last client (CanSync -> false) stops watcher immediately
	canSync.Store(false)
	w.NotifyStateChanged()
	w.mu.Lock()
	running := w.watcherRunning
	w.mu.Unlock()
	if running {
		t.Fatalf("expected watcher to stop when CanSync becomes false")
	}
}

func TestHeadlessLinuxStartSpawnsZeroSubprocesses(t *testing.T) {
	var readCalls atomic.Int32
	w := New(Config{
		Platform:    "linux",
		SeedOnStart: true,
		getenv:      func(string) string { return "" },
		lookPath:    func(string) (string, error) { return "/usr/bin/wl-paste", nil },
		CanSync:     func() bool { return true },
		readText: func() string {
			readCalls.Add(1)
			return "should-not-run"
		},
		readImageSig: func() string {
			readCalls.Add(1)
			return ""
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w.Start(ctx)
	w.NotifyStateChanged()
	time.Sleep(50 * time.Millisecond)
	w.Stop()

	if readCalls.Load() != 0 {
		t.Fatalf("expected 0 read calls on headless Linux, got %d", readCalls.Load())
	}
	w.mu.Lock()
	running := w.watcherRunning
	w.mu.Unlock()
	if running {
		t.Fatalf("expected watcherRunning=false on headless Linux")
	}
}

func TestCapabilitiesAndXselImageRejection(t *testing.T) {
	makeLook := func(bins map[string]string) func(string) (string, error) {
		return func(name string) (string, error) {
			if p, ok := bins[name]; ok {
				return p, nil
			}
			return "", errors.New("not found")
		}
	}

	// Wayland ready
	wl := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "WAYLAND_DISPLAY" {
				return "wayland-0"
			}
			return ""
		},
		lookPath: makeLook(map[string]string{
			"wl-paste": "/usr/bin/wl-paste",
			"wl-copy":  "/usr/bin/wl-copy",
		}),
	})
	wlCaps := wl.Capabilities()
	if wlCaps.DisplayServer != "wayland" || wlCaps.Status != "ready" || wlCaps.Hint != "" || !wl.ImageWriteSupported() {
		t.Fatalf("unexpected Wayland ready capabilities: %+v", wlCaps)
	}

	// X11 xsel-only: partial, ImageWriteSupported=false, WriteImageFile returns ErrImageClipboardUnsupported
	xsel := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: makeLook(map[string]string{
			"xsel": "/usr/bin/xsel",
		}),
	})
	xselCaps := xsel.Capabilities()
	if xselCaps.DisplayServer != "x11" || xselCaps.Status != "partial" || !xselCaps.CanRead || !xselCaps.CanWrite || xselCaps.CanReadImage || xselCaps.CanWriteImage {
		t.Fatalf("unexpected xsel capabilities: %+v", xselCaps)
	}
	if !strings.Contains(xselCaps.Hint, "xclip") {
		t.Fatalf("expected xclip install hint for xsel-only host, got %q", xselCaps.Hint)
	}
	if xsel.ImageWriteSupported() {
		t.Fatalf("expected ImageWriteSupported=false for xsel-only host")
	}
	imgFile := filepath.Join(t.TempDir(), "test.png")
	if err := os.WriteFile(imgFile, []byte{0x89, 0x50, 0x4E, 0x47}, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := xsel.WriteImageFile(imgFile, "image/png", ""); !errors.Is(err, ErrImageClipboardUnsupported) {
		t.Fatalf("expected ErrImageClipboardUnsupported for xsel WriteImageFile, got %v", err)
	}

	// Wayland missing tools
	wlMissing := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "WAYLAND_DISPLAY" {
				return "wayland-0"
			}
			return ""
		},
		lookPath: makeLook(map[string]string{}),
	})
	wlMissingCaps := wlMissing.Capabilities()
	if wlMissingCaps.DisplayServer != "wayland" || wlMissingCaps.Status != "unavailable" || !strings.Contains(wlMissingCaps.Hint, "wl-clipboard") {
		t.Fatalf("unexpected Wayland missing capabilities: %+v", wlMissingCaps)
	}
	if err := wlMissing.WriteImageFile(imgFile, "image/png", ""); !errors.Is(err, ErrImageClipboardUnsupported) {
		t.Fatalf("expected ErrImageClipboardUnsupported for missing tools, got %v", err)
	}

	// Headless Linux: displayServer=none, empty hint
	headless := New(Config{
		Platform: "linux",
		getenv:   func(string) string { return "" },
		lookPath: makeLook(map[string]string{"wl-paste": "/usr/bin/wl-paste"}),
	})
	headlessCaps := headless.Capabilities()
	if headlessCaps.DisplayServer != "none" || headlessCaps.Status != "unavailable" || headlessCaps.Hint != "" {
		t.Fatalf("unexpected headless Linux capabilities: %+v", headlessCaps)
	}

	// macOS & Windows remain native/ready
	macCaps := New(Config{Platform: "darwin"}).Capabilities()
	if macCaps.DisplayServer != "native" || macCaps.Status != "ready" || macCaps.Platform != "darwin" {
		t.Fatalf("unexpected darwin capabilities: %+v", macCaps)
	}
	winCaps := New(Config{Platform: "windows"}).Capabilities()
	if winCaps.DisplayServer != "native" || winCaps.Status != "ready" || winCaps.Platform != "win32" {
		t.Fatalf("unexpected windows capabilities: %+v", winCaps)
	}
}

func TestCheckOnceUnchangedTextSkipsImageProbe(t *testing.T) {
	var textReads atomic.Int32
	var imgSigReads atomic.Int32
	var gotText []string
	var gotImg [][]byte

	curText := "hello steady clipboard"
	curSig := ""
	curImg := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4}

	w := New(Config{
		Platform: "linux",
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "xclip" {
				return "/usr/bin/xclip", nil
			}
			return "", errors.New("not found")
		},
		OnText:  func(s string) { gotText = append(gotText, s) },
		OnImage: func(d []byte, _ string) { gotImg = append(gotImg, d) },
		readText: func() string {
			textReads.Add(1)
			return curText
		},
		readImageSig: func() string {
			imgSigReads.Add(1)
			return curSig
		},
		readImageData: func(_ string) ([]byte, string, bool) {
			return curImg, "shot.png", true
		},
	})

	// Initial check discovers text (probes image first because no baseline exists yet).
	w.CheckOnce()
	if len(gotText) != 1 || gotText[0] != curText {
		t.Fatalf("expected initial text sync, got %v", gotText)
	}
	textReads.Store(0)
	imgSigReads.Store(0)

	// Five consecutive unchanged ticks must only invoke readText once per tick and 0 image probes.
	for i := 0; i < 5; i++ {
		w.CheckOnce()
	}
	if got := textReads.Load(); got != 5 {
		t.Fatalf("expected 5 readText calls for 5 unchanged ticks, got %d", got)
	}
	if got := imgSigReads.Load(); got != 0 {
		t.Fatalf("expected 0 readImageSig calls for unchanged text, got %d", got)
	}

	// Changing to new text checks image sig once (to preserve image priority) without re-reading text.
	textReads.Store(0)
	imgSigReads.Store(0)
	curText = "updated text"
	w.CheckOnce()
	if len(gotText) != 2 || gotText[1] != "updated text" {
		t.Fatalf("expected updated text sync, got %v", gotText)
	}
	if textReads.Load() != 1 || imgSigReads.Load() != 1 {
		t.Fatalf("expected 1 readText and 1 readImageSig on text change, got text=%d imgSig=%d", textReads.Load(), imgSigReads.Load())
	}

	// Replacing text with a screenshot (text becomes empty, image sig present) must still emit OnImage.
	curText = ""
	curSig = "LINUX:image/png:abc123"
	w.CheckOnce()
	if len(gotImg) != 1 {
		t.Fatalf("expected screenshot to sync after text, got %d images", len(gotImg))
	}
}

func TestFallbackPollingAdaptiveBackoffAndSnapBack(t *testing.T) {
	var mu sync.Mutex
	curText := "stable-text"
	var intervals []time.Duration
	intervalCh := make(chan time.Duration, 64)

	w := New(Config{
		Platform:     "linux",
		PollEvery:    10 * time.Millisecond,
		maxPollEvery: 40 * time.Millisecond,
		getenv: func(k string) string {
			if k == "DISPLAY" {
				return ":0"
			}
			return ""
		},
		lookPath: func(bin string) (string, error) {
			if bin == "xclip" {
				return "/usr/bin/xclip", nil
			}
			return "", errors.New("not found")
		},
		CanSync: func() bool { return true },
		readText: func() string {
			mu.Lock()
			defer mu.Unlock()
			return curText
		},
		readImageSig: func() string { return "" },
		onPollInterval: func(d time.Duration) {
			mu.Lock()
			intervals = append(intervals, d)
			mu.Unlock()
			select {
			case intervalCh <- d:
			default:
			}
		},
	})
	w.SetLastText("stable-text")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w.Start(ctx)
	defer w.Stop()

	waitForInterval := func(want time.Duration, timeout time.Duration) {
		t.Helper()
		deadline := time.After(timeout)
		for {
			select {
			case got := <-intervalCh:
				if got == want {
					return
				}
			case <-deadline:
				mu.Lock()
				seen := append([]time.Duration(nil), intervals...)
				mu.Unlock()
				t.Fatalf("timed out waiting for poll interval %v; observed=%v", want, seen)
			}
		}
	}

	// Unchanged clipboard should back off: 10ms -> 20ms -> 40ms.
	waitForInterval(20*time.Millisecond, 2*time.Second)
	waitForInterval(40*time.Millisecond, 2*time.Second)

	// Clipboard change must snap poll interval immediately back to base (10ms).
	mu.Lock()
	curText = "fresh-copy"
	mu.Unlock()
	waitForInterval(10*time.Millisecond, 2*time.Second)

	// Let it back off to 40ms again, then verify activity signal (Reseed) snaps back to 10ms.
	waitForInterval(40*time.Millisecond, 2*time.Second)
	w.Reseed()
	waitForInterval(10*time.Millisecond, 2*time.Second)
}

func TestPersistentWatcherRecoversAfterTransientFailures(t *testing.T) {
	var attempts atomic.Int32
	var pollTicks atomic.Int32
	recoveredCh := make(chan struct{}, 1)
	allowHealthyExit := make(chan struct{})

	w := New(Config{
		Platform:               "darwin",
		PollEvery:              8 * time.Millisecond,
		maxPollEvery:           32 * time.Millisecond,
		recoveryCooldown:       45 * time.Millisecond,
		maxRecoveryCooldown:    180 * time.Millisecond,
		persistentHealthyAfter: 40 * time.Millisecond,
		restartDelayBase:       5 * time.Millisecond,
		CanSync:                func() bool { return true },
		readText: func() string {
			pollTicks.Add(1)
			return "steady"
		},
		readImageSig: func() string { return "" },
		execWatcher: func(ctx context.Context, _ bool) error {
			n := attempts.Add(1)
			if n <= 3 {
				// First 3 attempts fail immediately to trigger fallback cooldown.
				return errors.New("transient watcher exit")
			}
			if n == 4 {
				// 4th attempt recovers after cooldown and stays healthy.
				select {
				case recoveredCh <- struct{}{}:
				default:
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-allowHealthyExit:
					return nil
				}
			}
			<-ctx.Done()
			return ctx.Err()
		},
	})
	w.SetLastText("steady")

	// Verify exponential cooldown calculation is bounded.
	if got := w.recoveryCooldownForCycle(0); got != 45*time.Millisecond {
		t.Fatalf("cycle 0 cooldown=%v want 45ms", got)
	}
	if got := w.recoveryCooldownForCycle(1); got != 90*time.Millisecond {
		t.Fatalf("cycle 1 cooldown=%v want 90ms", got)
	}
	if got := w.recoveryCooldownForCycle(2); got != 180*time.Millisecond {
		t.Fatalf("cycle 2 cooldown=%v want 180ms", got)
	}
	if got := w.recoveryCooldownForCycle(10); got != 180*time.Millisecond {
		t.Fatalf("cycle 10 cooldown=%v want capped 180ms", got)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w.Start(ctx)
	defer w.Stop()

	// Wait until persistent watcher recovers on attempt 4 after cooldown.
	select {
	case <-recoveredCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for persistent watcher recovery (attempts=%d pollTicks=%d)", attempts.Load(), pollTicks.Load())
	}

	if pollTicks.Load() == 0 {
		t.Fatalf("expected fallback polling to run during cooldown before recovery")
	}

	w.mu.Lock()
	inFallback := w.inFallback
	w.mu.Unlock()
	if inFallback {
		t.Fatalf("expected inFallback=false after persistent watcher recovered")
	}

	// Keep attempt 4 alive past persistentHealthyAfter, then let it exit cleanly and confirm recovery state resets.
	time.Sleep(55 * time.Millisecond)
	close(allowHealthyExit)

	deadline := time.Now().Add(2 * time.Second)
	for {
		w.mu.Lock()
		cycles := w.fallbackCycles
		w.mu.Unlock()
		if cycles == 0 && attempts.Load() >= 5 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected fallbackCycles reset to 0 after healthy watcher run; cycles=%d attempts=%d", cycles, attempts.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestPersistentWatcherRecoveryResetsOnClientReconnect(t *testing.T) {
	var canSync atomic.Bool
	canSync.Store(true)

	var attempts atomic.Int32
	var shouldSucceed atomic.Bool
	recoveredCh := make(chan int32, 4)

	w := New(Config{
		Platform:            "darwin",
		PollEvery:           10 * time.Millisecond,
		maxPollEvery:        40 * time.Millisecond,
		recoveryCooldown:    10 * time.Second, // Long cooldown so recovery must come from reconnect, not timer.
		maxRecoveryCooldown: 30 * time.Second,
		restartDelayBase:    5 * time.Millisecond,
		CanSync:             func() bool { return canSync.Load() },
		readText:            func() string { return "steady" },
		readImageSig:        func() string { return "" },
		execWatcher: func(ctx context.Context, _ bool) error {
			n := attempts.Add(1)
			if !shouldSucceed.Load() {
				return errors.New("transient failure")
			}
			select {
			case recoveredCh <- n:
			default:
			}
			<-ctx.Done()
			return ctx.Err()
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	w.Start(ctx)
	defer w.Stop()

	// Wait until watcher enters fallback polling after 3 rapid failures.
	waitInFallback := func() {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for {
			w.mu.Lock()
			fb := w.inFallback
			w.mu.Unlock()
			if fb {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting to enter fallback polling (attempts=%d)", attempts.Load())
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	waitInFallback()

	// Case 1: Client disconnects (CanSync -> false) and reconnects (CanSync -> true).
	// Recovery state must reset and immediately launch persistent watcher without waiting 10s.
	shouldSucceed.Store(true)
	canSync.Store(false)
	w.NotifyStateChanged()
	canSync.Store(true)
	w.NotifyStateChanged()

	select {
	case <-recoveredCh:
	case <-time.After(1500 * time.Millisecond):
		t.Fatalf("expected immediate persistent watcher recovery on client reconnect (attempts=%d)", attempts.Load())
	}

	// Case 2: Re-enter fallback, then trigger NotifyStateChanged while still connected (e.g. second client joins).
	shouldSucceed.Store(false)
	canSync.Store(false)
	w.NotifyStateChanged()
	canSync.Store(true)
	w.NotifyStateChanged()
	waitInFallback()

	shouldSucceed.Store(true)
	w.NotifyStateChanged()

	select {
	case <-recoveredCh:
	case <-time.After(1500 * time.Millisecond):
		t.Fatalf("expected NotifyStateChanged during fallback to nudge persistent watcher recovery (attempts=%d)", attempts.Load())
	}
}

func TestFallbackPollingAndRecoveryCleanShutdown(t *testing.T) {
	// Shutdown via Stop() during active fallback polling.
	w1 := New(Config{
		Platform:            "darwin",
		PollEvery:           10 * time.Millisecond,
		maxPollEvery:        40 * time.Millisecond,
		recoveryCooldown:    5 * time.Second,
		maxRecoveryCooldown: 10 * time.Second,
		restartDelayBase:    5 * time.Millisecond,
		CanSync:             func() bool { return true },
		readText:            func() string { return "text" },
		readImageSig:        func() string { return "" },
		execWatcher: func(context.Context, bool) error {
			return errors.New("fail")
		},
	})
	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	w1.Start(ctx1)
	deadline := time.Now().Add(2 * time.Second)
	for {
		w1.mu.Lock()
		fb := w1.inFallback
		w1.mu.Unlock()
		if fb {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for w1 to enter fallback")
		}
		time.Sleep(10 * time.Millisecond)
	}
	w1.Stop()
	w1.mu.Lock()
	if w1.watcherRunning || w1.inFallback || !w1.stopped {
		w1.mu.Unlock()
		t.Fatalf("expected clean stopped state on w1")
	}
	w1.mu.Unlock()

	// Shutdown via parent context cancellation during restart backoff.
	w2 := New(Config{
		Platform:         "darwin",
		restartDelayBase: 5 * time.Second,
		CanSync:          func() bool { return true },
		readText:         func() string { return "text" },
		readImageSig:     func() string { return "" },
		execWatcher: func(context.Context, bool) error {
			return errors.New("fail once")
		},
	})
	ctx2, cancel2 := context.WithCancel(context.Background())
	w2.Start(ctx2)
	time.Sleep(40 * time.Millisecond)
	cancel2()
	w2.Stop()
}

func TestWatcherReadTextHonorsPasswordExclusionAndUnavailable(t *testing.T) {
	// Custom readText override succeeds.
	wCustom := New(Config{
		Platform: "linux",
		readText: func() string { return "copied text" },
	})
	got, err := wCustom.ReadText()
	if err != nil || got != "copied text" {
		t.Fatalf("expected custom ReadText to return 'copied text', got %q err=%v", got, err)
	}

	// Headless Linux without tools returns ErrClipboardUnavailable.
	wHeadless := New(Config{
		Platform: "linux",
		getenv:   func(string) string { return "" },
		lookPath: func(string) (string, error) { return "", errors.New("not found") },
	})
	if _, err := wHeadless.ReadText(); !errors.Is(err, ErrClipboardUnavailable) {
		t.Fatalf("expected ErrClipboardUnavailable on headless Linux, got %v", err)
	}

	// macOS concealed clipboard returns ErrClipboardExcluded when ExcludePasswords is true.
	wMacExcluded := New(Config{
		Platform:         "darwin",
		ExcludePasswords: func() bool { return true },
		runCmd: func(_ context.Context, name string, _ []string, _ []string) ([]byte, error) {
			if name == "osascript" {
				return []byte("CONCEALED\n"), nil
			}
			return []byte("should-not-be-read"), nil
		},
	})
	if txt, err := wMacExcluded.ReadText(); !errors.Is(err, ErrClipboardExcluded) || txt != "" {
		t.Fatalf("expected ErrClipboardExcluded on concealed macOS clipboard, got txt=%q err=%v", txt, err)
	}

	// macOS non-concealed clipboard returns text from pbpaste.
	wMacOK := New(Config{
		Platform:         "darwin",
		ExcludePasswords: func() bool { return true },
		runCmd: func(_ context.Context, name string, _ []string, _ []string) ([]byte, error) {
			if name == "osascript" {
				return []byte("OK\n"), nil
			}
			if name == "pbpaste" {
				return []byte("hello peers"), nil
			}
			return nil, errors.New("unexpected command")
		},
	})
	if txt, err := wMacOK.ReadText(); err != nil || txt != "hello peers" {
		t.Fatalf("expected 'hello peers' from macOS ReadText, got txt=%q err=%v", txt, err)
	}
}

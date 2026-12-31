package osmedia

import (
	"context"
	"encoding/base64"
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

func TestClampVolumeAndActions(t *testing.T) {
	cases := []struct {
		in   float64
		want int
		ok   bool
	}{
		{0, 0, true},
		{100, 100, true},
		{42.6, 43, true},
		{-25, 0, true},
		{150, 100, true},
		{math.NaN(), 0, false},
		{math.Inf(1), 0, false},
	}
	for _, tc := range cases {
		got, ok := ClampVolume(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("ClampVolume(%v) = (%d, %v), want (%d, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}

	for _, valid := range []string{"play", " PAUSE ", "play_pause", "next", "previous"} {
		if _, ok := NormalizeMediaAction(valid); !ok {
			t.Fatalf("expected action %q to be valid", valid)
		}
	}
	for _, invalid := range []string{"", "stop", "play; rm -rf /"} {
		if _, ok := NormalizeMediaAction(invalid); ok {
			t.Fatalf("expected action %q to be invalid", invalid)
		}
	}
}

func TestProbeCapabilitiesLinuxPartial(t *testing.T) {
	onlyVol := ProbeCapabilities("linux", func(bin string) (string, error) {
		if bin == "pactl" {
			return "/usr/bin/pactl", nil
		}
		return "", errors.New("not found")
	})
	if onlyVol.Media || !onlyVol.Volume || onlyVol.Platform != "linux" {
		t.Fatalf("unexpected onlyVol capabilities: %+v", onlyVol)
	}

	none := ProbeCapabilities("linux", func(string) (string, error) {
		return "", errors.New("not found")
	})
	if none.Media || none.Volume {
		t.Fatalf("expected both false when missing binaries: %+v", none)
	}
}

func TestBuildArgsCrossPlatform(t *testing.T) {
	macPlay, ok := BuildMediaCommandArgs("darwin", "play_pause")
	if !ok || macPlay.File != "osascript" || !strings.Contains(macPlay.Args[1], "playpause") {
		t.Fatalf("unexpected macOS play_pause spec: %+v", macPlay)
	}
	macVol, ok := BuildVolumeSetArgs("darwin", 120)
	if !ok || macVol.File != "osascript" || macVol.Args[1] != "set volume output volume 100" {
		t.Fatalf("unexpected macOS volume spec: %+v", macVol)
	}

	linPlay, ok := BuildMediaCommandArgs("linux", "play_pause")
	if !ok || linPlay.File != "playerctl" || linPlay.Args[0] != "play-pause" {
		t.Fatalf("unexpected Linux play_pause spec: %+v", linPlay)
	}
	linVol, ok := BuildVolumeSetArgs("linux", -5)
	if !ok || linVol.File != "pactl" || linVol.Args[2] != "0%" {
		t.Fatalf("unexpected Linux volume spec: %+v", linVol)
	}
	linToggle, ok := BuildVolumeMuteArgs("linux", nil)
	if !ok || linToggle.File != "pactl" || linToggle.Args[2] != "toggle" {
		t.Fatalf("unexpected Linux toggle mute spec: %+v", linToggle)
	}

	winNext, ok := BuildMediaCommandArgs("windows", "next")
	if !ok || winNext.File != "powershell.exe" || !strings.Contains(winNext.Args[5], "TrySkipNextAsync") {
		t.Fatalf("unexpected Windows next spec: %+v", winNext)
	}
	winVol, ok := BuildVolumeSetArgs("windows", 73)
	if !ok || winVol.File != "powershell.exe" || !strings.Contains(winVol.Args[5], "SetVol(73)") {
		t.Fatalf("unexpected Windows volume spec: %+v", winVol)
	}
	mutedTrue := true
	winMute, ok := BuildVolumeMuteArgs("windows", &mutedTrue)
	if !ok || winMute.File != "powershell.exe" || !strings.Contains(winMute.Args[5], "SetMute($true)") {
		t.Fatalf("unexpected Windows mute spec: %+v", winMute)
	}
}

func TestParsersAndControllerDegradation(t *testing.T) {
	st, title, artist := ParseMediaStateOutput("Playing\tBohemian Rhapsody\tQueen\n")
	if st != "playing" || title != "Bohemian Rhapsody" || artist != "Queen" {
		t.Fatalf("unexpected parsed media: %q %q %q", st, title, artist)
	}
	if v := ParsePactlVolumeOutput("Volume: front-left: 42598 /  65% / -11.23 dB"); v == nil || *v != 65 {
		t.Fatalf("unexpected pactl volume: %v", v)
	}
	if m := ParsePactlMuteOutput("Mute: yes\n"); m == nil || !*m {
		t.Fatalf("unexpected pactl mute: %v", m)
	}

	ctrl := New(Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			if bin == "pactl" {
				return "/usr/bin/pactl", nil
			}
			return "", errors.New("missing")
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			if file == "pactl" && args[0] == "get-sink-volume" {
				return "Volume: front-left: 32768 /  50% / -18 dB\n", nil
			}
			if file == "pactl" && args[0] == "get-sink-mute" {
				return "Mute: no\n", nil
			}
			return "", nil
		},
	})

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play"); cmdErr == nil || cmdErr.Code != "CAPABILITY_UNAVAILABLE" {
		t.Fatalf("expected CAPABILITY_UNAVAILABLE for missing playerctl, got %+v", cmdErr)
	}
	res, cmdErr := ctrl.SetVolume(context.Background(), 50)
	if cmdErr != nil {
		t.Fatalf("unexpected SetVolume error: %+v", cmdErr)
	}
	if res.Volume == nil || *res.Volume != 50 || res.Muted == nil || *res.Muted {
		t.Fatalf("unexpected volume state: %+v", res)
	}
}

func TestPollerEnforcesMinInterval(t *testing.T) {
	poller := NewPoller(PollerConfig{
		PollInterval: 200 * time.Millisecond,
	})
	if poller.EffectiveInterval() != MinPollInterval {
		t.Fatalf("expected clamped poll interval %v, got %v", MinPollInterval, poller.EffectiveInterval())
	}
}

func TestArtworkValidationSizeCapAndSSRFGuard(t *testing.T) {
	png := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D}
	jpeg := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01}
	webp := []byte{'R', 'I', 'F', 'F', 0x24, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P'}
	gif := []byte("GIF89a\x01\x00\x01\x00\x00\x00")
	svg := []byte("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")

	if mt, ok := DetectArtworkMimeType(png); !ok || mt != "image/png" {
		t.Fatalf("expected image/png, got %q %v", mt, ok)
	}
	if mt, ok := DetectArtworkMimeType(jpeg); !ok || mt != "image/jpeg" {
		t.Fatalf("expected image/jpeg, got %q %v", mt, ok)
	}
	if mt, ok := DetectArtworkMimeType(webp); !ok || mt != "image/webp" {
		t.Fatalf("expected image/webp, got %q %v", mt, ok)
	}
	if _, ok := DetectArtworkMimeType(gif); ok {
		t.Fatal("expected GIF to be rejected")
	}
	if _, ok := DetectArtworkMimeType(svg); ok {
		t.Fatal("expected SVG to be rejected")
	}

	readCalls := 0
	cache := NewArtworkCache(MaxArtworkBytes, MaxArtworkCacheEntries, func(string, int) ([]byte, bool) {
		readCalls++
		return png, true
	})

	oversized := make([]byte, MaxArtworkBytes+1)
	copy(oversized, png)
	if h := cache.Store(oversized); h != "" {
		t.Fatalf("expected oversized artwork to be rejected, got %q", h)
	}

	if h := cache.StoreLocalFileURL("https://example.com/art.png"); h != "" {
		t.Fatalf("expected https URL to be rejected, got %q", h)
	}
	if readCalls != 0 {
		t.Fatalf("expected zero file reads for https URL, got %d", readCalls)
	}

	hash := cache.StoreLocalFileURL("file:///tmp/cover.png")
	if !IsValidArtworkHash(hash) {
		t.Fatalf("expected valid SHA-256 hash, got %q", hash)
	}
	if readCalls != 1 {
		t.Fatalf("expected 1 file read, got %d", readCalls)
	}
	entry, ok := cache.Get(hash)
	if !ok || entry.MimeType != "image/png" || len(entry.Data) != len(png) {
		t.Fatalf("unexpected cached artwork entry: %+v %v", entry, ok)
	}

	if h := cache.StoreBase64(base64.StdEncoding.EncodeToString(svg)); h != "" {
		t.Fatalf("expected SVG base64 to be rejected, got %q", h)
	}
	webpHash := cache.StoreBase64(base64.StdEncoding.EncodeToString(webp))
	if !IsValidArtworkHash(webpHash) {
		t.Fatalf("expected valid WebP hash, got %q", webpHash)
	}
}

func TestMacNowPlayingAndWinSMTCParsing(t *testing.T) {
	png := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D}
	pngB64 := base64.StdEncoding.EncodeToString(png)

	caps := ProbeCapabilities("darwin", func(bin string) (string, error) {
		if bin == "media-control" || bin == "osascript" {
			return "/usr/local/bin/" + bin, nil
		}
		return "", errors.New("not found")
	})
	if !caps.Media || !caps.Volume || !caps.NowPlaying {
		t.Fatalf("expected darwin NowPlaying capabilities, got %+v", caps)
	}

	var calledSeek bool
	ctrl := New(Config{
		GOOS: "darwin",
		LookPath: func(bin string) (string, error) {
			if bin == "media-control" || bin == "osascript" {
				return "/usr/local/bin/" + bin, nil
			}
			return "", errors.New("not found")
		},
		Runner: func(_ context.Context, file string, args ...string) (string, error) {
			if file == "media-control" && len(args) > 0 && args[0] == "get" {
				return `{"playing":true,"title":"YouTube Video","artist":"Channel","elapsedTime":42.5,"duration":200,"bundleIdentifier":"com.google.Chrome","artworkData":"` + pngB64 + `"}`, nil
			}
			if file == "media-control" && len(args) == 2 && args[0] == "seek" && args[1] == "90.000" {
				calledSeek = true
				return "", nil
			}
			if file == "osascript" {
				return "65\tfalse\n", nil
			}
			return "", nil
		},
	})

	st := ctrl.ReadState(context.Background(), true)
	if st.Status != "playing" || st.Title != "YouTube Video" || st.ActivePlayer != "com.google.Chrome" {
		t.Fatalf("unexpected macOS Now Playing state: %+v", st)
	}
	if st.PositionMs == nil || *st.PositionMs != 42500 || st.DurationMs == nil || *st.DurationMs != 200000 || !st.CanSeek {
		t.Fatalf("unexpected macOS timeline: pos=%v dur=%v canSeek=%v", st.PositionMs, st.DurationMs, st.CanSeek)
	}
	if st.ArtworkHash == nil || !IsValidArtworkHash(*st.ArtworkHash) {
		t.Fatalf("expected valid artworkHash, got %v", st.ArtworkHash)
	}

	if _, cmdErr := ctrl.Seek(context.Background(), 90000); cmdErr != nil {
		t.Fatalf("unexpected seek error: %+v", cmdErr)
	}
	if !calledSeek {
		t.Fatal("expected media-control seek 90.000 to be invoked")
	}

	winSeek, ok := BuildMediaSeekArgs("windows", 12000, CommandOptions{})
	if !ok || winSeek.File != "powershell.exe" || !strings.Contains(winSeek.Args[5], "TryChangePlaybackPositionAsync([int64]120000000)") {
		t.Fatalf("unexpected Windows seek spec: %+v", winSeek)
	}
}

func TestControllerMutationCapabilityUnavailableAndValidation(t *testing.T) {
	ctrl := New(Config{
		GOOS: "linux",
		LookPath: func(string) (string, error) {
			return "", errors.New("missing")
		},
	})

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "invalid"); cmdErr == nil ||
		cmdErr.Code != "INVALID_ARGUMENT" ||
		cmdErr.Reason != "invalid_action" ||
		cmdErr.Message != "Unsupported media command action" {
		t.Fatalf("expected INVALID_ARGUMENT before capability check for media command, got %+v", cmdErr)
	}
	if _, cmdErr := ctrl.SetVolume(context.Background(), math.NaN()); cmdErr == nil ||
		cmdErr.Code != "INVALID_ARGUMENT" ||
		cmdErr.Reason != "invalid_volume" ||
		cmdErr.Message != "Volume must be a number between 0 and 100" {
		t.Fatalf("expected INVALID_ARGUMENT before capability check for volume, got %+v", cmdErr)
	}

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play"); cmdErr == nil ||
		cmdErr.Code != "CAPABILITY_UNAVAILABLE" ||
		cmdErr.Reason != "capability_unavailable" ||
		cmdErr.Message != "Media playback control is unavailable on this host" {
		t.Fatalf("unexpected ExecuteMediaCommand unavailable error: %+v", cmdErr)
	}
	if _, cmdErr := ctrl.SetVolume(context.Background(), 40); cmdErr == nil ||
		cmdErr.Code != "CAPABILITY_UNAVAILABLE" ||
		cmdErr.Reason != "capability_unavailable" ||
		cmdErr.Message != "Volume control is unavailable on this host" {
		t.Fatalf("unexpected SetVolume unavailable error: %+v", cmdErr)
	}
	if _, cmdErr := ctrl.SetMute(context.Background(), nil); cmdErr == nil ||
		cmdErr.Code != "CAPABILITY_UNAVAILABLE" ||
		cmdErr.Reason != "capability_unavailable" ||
		cmdErr.Message != "Volume mute control is unavailable on this host" {
		t.Fatalf("unexpected SetMute unavailable error: %+v", cmdErr)
	}
}

func TestControllerMutationExecutionFailed(t *testing.T) {
	calls := 0
	ctrl := New(Config{
		GOOS: "linux",
		LookPath: func(bin string) (string, error) {
			return "/usr/bin/" + bin, nil
		},
		Timeout: 2 * time.Second,
		Runner: func(ctx context.Context, _ string, _ ...string) (string, error) {
			calls++
			if _, ok := ctx.Deadline(); !ok {
				t.Errorf("expected runner context to have timeout deadline")
			}
			return "", errors.New("runner failed")
		},
	})

	if _, cmdErr := ctrl.ExecuteMediaCommand(context.Background(), "play"); cmdErr == nil ||
		cmdErr.Code != "EXECUTION_FAILED" ||
		cmdErr.Reason != "execution_failed" ||
		cmdErr.Message != "Failed to execute host media command" {
		t.Fatalf("unexpected ExecuteMediaCommand execution error: %+v", cmdErr)
	}
	if _, cmdErr := ctrl.SetVolume(context.Background(), 40); cmdErr == nil ||
		cmdErr.Code != "EXECUTION_FAILED" ||
		cmdErr.Reason != "execution_failed" ||
		cmdErr.Message != "Failed to update host volume" {
		t.Fatalf("unexpected SetVolume execution error: %+v", cmdErr)
	}
	muted := true
	if _, cmdErr := ctrl.SetMute(context.Background(), &muted); cmdErr == nil ||
		cmdErr.Code != "EXECUTION_FAILED" ||
		cmdErr.Reason != "execution_failed" ||
		cmdErr.Message != "Failed to toggle host mute" {
		t.Fatalf("unexpected SetMute execution error: %+v", cmdErr)
	}
	if calls != 3 {
		t.Fatalf("expected 3 runner invocations, got %d", calls)
	}
}

func TestBuildWindowsStateSpecs(t *testing.T) {
	wantFlags := []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"}

	assertPowerShellSpec := func(t *testing.T, spec CmdSpec) {
		t.Helper()
		if spec.File != "powershell.exe" {
			t.Fatalf("expected powershell.exe, got %q", spec.File)
		}
		if len(spec.Args) != len(wantFlags)+1 {
			t.Fatalf("expected %d args, got %d: %+v", len(wantFlags)+1, len(spec.Args), spec.Args)
		}
		for i, flag := range wantFlags {
			if spec.Args[i] != flag {
				t.Fatalf("arg[%d] = %q, want %q", i, spec.Args[i], flag)
			}
		}
	}

	mediaSpec, ok := BuildMediaStateArgs("windows")
	if !ok {
		t.Fatalf("expected BuildMediaStateArgs(windows) to succeed")
	}
	assertPowerShellSpec(t, mediaSpec)
	if mediaSpec.Args[5] != buildWinMediaStateScript("") {
		t.Fatalf("unexpected Windows media state script: %q", mediaSpec.Args[5])
	}

	volSpecs := BuildVolumeStateArgs("windows")
	if len(volSpecs) != 1 {
		t.Fatalf("expected 1 Windows volume state spec, got %d", len(volSpecs))
	}
	assertPowerShellSpec(t, volSpecs[0])
	if !strings.Contains(volSpecs[0].Args[5], "Write-Output ([AbAudio]::Get())") {
		t.Fatalf("unexpected Windows volume state script: %q", volSpecs[0].Args[5])
	}
}

func TestBuildMacMediaStateScript(t *testing.T) {
	spec, ok := BuildMediaStateArgs("darwin")
	if !ok || spec.File != "osascript" || len(spec.Args) != 2 || spec.Args[0] != "-e" {
		t.Fatalf("unexpected macOS media state spec: %+v", spec)
	}

	want := buildMacMediaStateScript("")
	if spec.Args[1] != want {
		t.Fatalf("macOS media state script mismatch:\ngot:\n%s\nwant:\n%s", spec.Args[1], want)
	}
}

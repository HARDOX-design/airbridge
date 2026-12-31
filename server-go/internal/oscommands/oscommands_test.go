package oscommands

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

func fakeLookPath(available ...string) LookPathFunc {
	set := make(map[string]bool, len(available))
	for _, bin := range available {
		set[bin] = true
	}
	return func(file string) (string, error) {
		if set[file] {
			return "/usr/bin/" + file, nil
		}
		return "", errors.New("not found")
	}
}

func TestNormalizePreset(t *testing.T) {
	if got, ok := NormalizePreset(" lock "); !ok || got != PresetLock {
		t.Fatalf("expected lock, got %q (%v)", got, ok)
	}
	if got, ok := NormalizePreset("SLEEP"); !ok || got != PresetSleep {
		t.Fatalf("expected sleep, got %q (%v)", got, ok)
	}
	if got, ok := NormalizePreset("display_off"); !ok || got != PresetDisplayOff {
		t.Fatalf("expected display_off, got %q (%v)", got, ok)
	}
	for _, bad := range []string{"", "shutdown", "lock; whoami", "reboot"} {
		if _, ok := NormalizePreset(bad); ok {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}

func TestSupportedPresetsAndSpecs(t *testing.T) {
	mac := &Executor{
		GOOS:     "darwin",
		LookPath: fakeLookPath("osascript", "pmset"),
	}
	if got := mac.SupportedPresets(); !reflect.DeepEqual(got, []string{"lock", "sleep", "display_off"}) {
		t.Fatalf("unexpected mac supported presets: %#v", got)
	}
	spec, ok := mac.ResolveCommandSpec("sleep")
	if !ok || spec.File != "/usr/bin/pmset" || !reflect.DeepEqual(spec.Args, []string{"sleepnow"}) {
		t.Fatalf("unexpected mac sleep spec: %#v (%v)", spec, ok)
	}

	win := &Executor{
		GOOS:     "windows",
		LookPath: fakeLookPath("rundll32.exe", "powershell.exe"),
	}
	if got := win.SupportedPresets(); !reflect.DeepEqual(got, []string{"lock", "sleep", "display_off"}) {
		t.Fatalf("unexpected windows supported presets: %#v", got)
	}

	linux := &Executor{
		GOOS:     "linux",
		LookPath: fakeLookPath("loginctl", "systemctl"),
	}
	if got := linux.SupportedPresets(); !reflect.DeepEqual(got, []string{"lock", "sleep"}) {
		t.Fatalf("unexpected linux supported presets: %#v", got)
	}
	if _, ok := linux.ResolveCommandSpec("display_off"); ok {
		t.Fatal("expected display_off to be unsupported when xset/hyprctl/swaymsg are absent")
	}
}

func TestExecutePresetDispatchesDirectBinary(t *testing.T) {
	var ranFile string
	var ranArgs []string
	ex := &Executor{
		GOOS:     "darwin",
		LookPath: fakeLookPath("pmset"),
		Runner: func(_ context.Context, file string, args ...string) error {
			ranFile = file
			ranArgs = append([]string(nil), args...)
			return nil
		},
	}

	if err := ex.ExecutePreset(context.Background(), "display_off"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if ranFile != "/usr/bin/pmset" || !reflect.DeepEqual(ranArgs, []string{"displaysleepnow"}) {
		t.Fatalf("unexpected command execution: %q %#v", ranFile, ranArgs)
	}

	if err := ex.ExecutePreset(context.Background(), "invalid"); !errors.Is(err, ErrInvalidPreset) {
		t.Fatalf("expected ErrInvalidPreset, got %v", err)
	}
	if err := ex.ExecutePreset(context.Background(), "lock"); !errors.Is(err, ErrPresetUnsupported) {
		t.Fatalf("expected ErrPresetUnsupported, got %v", err)
	}
}

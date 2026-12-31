package oscommands

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	PresetLock       = "lock"
	PresetSleep      = "sleep"
	PresetDisplayOff = "display_off"

	DefaultCommandTimeout = 5 * time.Second
)

var (
	ErrInvalidPreset     = errors.New("invalid host command preset")
	ErrPresetUnsupported = errors.New("host command preset is not supported on this OS")
	ErrExecutionFailed   = errors.New("failed to execute host command preset")
)

var validPresets = []string{PresetLock, PresetSleep, PresetDisplayOff}

const (
	macCGSessionPath = "/System/Library/CoreServices/Menu Extras/User.menu/Contents/Resources/CGSession"
	macLockScript    = `tell application "System Events" to keystroke "q" using {control down, command down}`
	winDisplayOffPS  = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class AirBridgeDisplay { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }'; [AirBridgeDisplay]::SendMessage([IntPtr](-1), 0x0112, [IntPtr]0xF170, [IntPtr]2) | Out-Null`
)

// CmdSpec represents a fixed allowlisted executable invocation without shell interpolation.
type CmdSpec struct {
	File string
	Args []string
}

// LookPathFunc resolves an executable path on PATH (or an absolute executable path).
type LookPathFunc func(file string) (string, error)

// Runner executes a hardcoded binary with arguments and context timeout.
type Runner func(ctx context.Context, file string, args ...string) error

// Executor probes and runs built-in host command presets.
type Executor struct {
	GOOS     string
	LookPath LookPathFunc
	Runner   Runner
	Timeout  time.Duration
}

// New creates a default Executor for the current host OS.
func New() *Executor {
	return &Executor{
		GOOS:     runtime.GOOS,
		LookPath: defaultLookPath,
		Runner:   defaultRunner,
		Timeout:  DefaultCommandTimeout,
	}
}

func defaultLookPath(file string) (string, error) {
	if filepath.IsAbs(file) {
		info, err := os.Stat(file)
		if err != nil {
			return "", err
		}
		if info.IsDir() {
			return "", errors.New("path is directory")
		}
		if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
			return "", errors.New("file is not executable")
		}
		return file, nil
	}
	return exec.LookPath(file)
}

func defaultRunner(ctx context.Context, file string, args ...string) error {
	cmd := exec.CommandContext(ctx, file, args...)
	return cmd.Run()
}

// NormalizePreset validates fixed allowlisted preset identifiers.
func NormalizePreset(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case PresetLock:
		return PresetLock, true
	case PresetSleep:
		return PresetSleep, true
	case PresetDisplayOff:
		return PresetDisplayOff, true
	default:
		return "", false
	}
}

// ValidPresets returns a copy of all valid preset identifiers.
func ValidPresets() []string {
	out := make([]string, len(validPresets))
	copy(out, validPresets)
	return out
}

func (e *Executor) goos() string {
	if e != nil && strings.TrimSpace(e.GOOS) != "" {
		return e.GOOS
	}
	return runtime.GOOS
}

func (e *Executor) findBin(name string) (string, bool) {
	look := defaultLookPath
	if e != nil && e.LookPath != nil {
		look = e.LookPath
	}
	resolved, err := look(name)
	if err != nil || strings.TrimSpace(resolved) == "" {
		return "", false
	}
	return resolved, true
}

// ResolveCommandSpec returns the hardcoded OS-native binary and args for a preset.
func (e *Executor) ResolveCommandSpec(preset string) (CmdSpec, bool) {
	normalized, ok := NormalizePreset(preset)
	if !ok {
		return CmdSpec{}, false
	}

	switch e.goos() {
	case "darwin":
		switch normalized {
		case PresetLock:
			if p, ok := e.findBin(macCGSessionPath); ok {
				return CmdSpec{File: p, Args: []string{"-suspend"}}, true
			}
			if p, ok := e.findBin("osascript"); ok {
				return CmdSpec{File: p, Args: []string{"-e", macLockScript}}, true
			}
		case PresetSleep:
			if p, ok := e.findBin("pmset"); ok {
				return CmdSpec{File: p, Args: []string{"sleepnow"}}, true
			}
		case PresetDisplayOff:
			if p, ok := e.findBin("pmset"); ok {
				return CmdSpec{File: p, Args: []string{"displaysleepnow"}}, true
			}
		}
	case "windows":
		switch normalized {
		case PresetLock:
			if p, ok := e.findBin("rundll32.exe"); ok {
				return CmdSpec{File: p, Args: []string{"user32.dll,LockWorkStation"}}, true
			}
			if p, ok := e.findBin("rundll32"); ok {
				return CmdSpec{File: p, Args: []string{"user32.dll,LockWorkStation"}}, true
			}
		case PresetSleep:
			if p, ok := e.findBin("rundll32.exe"); ok {
				return CmdSpec{File: p, Args: []string{"powrprof.dll,SetSuspendState", "0,1,0"}}, true
			}
			if p, ok := e.findBin("rundll32"); ok {
				return CmdSpec{File: p, Args: []string{"powrprof.dll,SetSuspendState", "0,1,0"}}, true
			}
		case PresetDisplayOff:
			if p, ok := e.findBin("powershell.exe"); ok {
				return CmdSpec{
					File: p,
					Args: []string{"-NoProfile", "-NonInteractive", "-Command", winDisplayOffPS},
				}, true
			}
			if p, ok := e.findBin("powershell"); ok {
				return CmdSpec{
					File: p,
					Args: []string{"-NoProfile", "-NonInteractive", "-Command", winDisplayOffPS},
				}, true
			}
		}
	case "linux":
		switch normalized {
		case PresetLock:
			if p, ok := e.findBin("loginctl"); ok {
				return CmdSpec{File: p, Args: []string{"lock-session"}}, true
			}
			if p, ok := e.findBin("xdg-screensaver"); ok {
				return CmdSpec{File: p, Args: []string{"lock"}}, true
			}
			if p, ok := e.findBin("gnome-screensaver-command"); ok {
				return CmdSpec{File: p, Args: []string{"-l"}}, true
			}
			if p, ok := e.findBin("dm-tool"); ok {
				return CmdSpec{File: p, Args: []string{"lock"}}, true
			}
		case PresetSleep:
			if p, ok := e.findBin("systemctl"); ok {
				return CmdSpec{File: p, Args: []string{"suspend"}}, true
			}
			if p, ok := e.findBin("loginctl"); ok {
				return CmdSpec{File: p, Args: []string{"suspend"}}, true
			}
		case PresetDisplayOff:
			if p, ok := e.findBin("xset"); ok {
				return CmdSpec{File: p, Args: []string{"dpms", "force", "off"}}, true
			}
			if p, ok := e.findBin("hyprctl"); ok {
				return CmdSpec{File: p, Args: []string{"dispatch", "dpms", "off"}}, true
			}
			if p, ok := e.findBin("swaymsg"); ok {
				return CmdSpec{File: p, Args: []string{"output", "*", "dpms", "off"}}, true
			}
		}
	}

	return CmdSpec{}, false
}

// SupportedPresets returns the allowlisted presets supported on the host OS.
func (e *Executor) SupportedPresets() []string {
	supported := make([]string, 0, len(validPresets))
	for _, preset := range validPresets {
		if _, ok := e.ResolveCommandSpec(preset); ok {
			supported = append(supported, preset)
		}
	}
	return supported
}

// ExecutePreset runs the hardcoded OS command for the given preset without a shell.
func (e *Executor) ExecutePreset(ctx context.Context, rawPreset string) error {
	preset, ok := NormalizePreset(rawPreset)
	if !ok {
		return ErrInvalidPreset
	}
	spec, ok := e.ResolveCommandSpec(preset)
	if !ok {
		return ErrPresetUnsupported
	}
	timeout := DefaultCommandTimeout
	if e != nil && e.Timeout > 0 {
		timeout = e.Timeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	runner := defaultRunner
	if e != nil && e.Runner != nil {
		runner = e.Runner
	}
	if err := runner(runCtx, spec.File, spec.Args...); err != nil {
		return ErrExecutionFailed
	}
	return nil
}

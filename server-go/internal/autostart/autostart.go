package autostart

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	MacLaunchAgentLabel              = "com.airbridge.server"
	LinuxSystemdUnitName             = "airbridge.service"
	LinuxDesktopEntryName            = "airbridge.desktop"
	WindowsStartupScriptName         = "AirBridge.vbs"
	WindowsLegacyStartupShortcutName = "AirBridge.lnk"
)

var reLegacyMacKeepAlive = regexp.MustCompile(`([ \t]*)<key>KeepAlive</key>\s*<true\s*/>`)

type RunCmdFunc func(name string, args ...string) (string, error)

type Options struct {
	Platform      string // "darwin", "win32", "linux" (defaults to normalized runtime.GOOS)
	HomeDir       string
	AppDataDir    string
	XDGConfigHome string
	ExecPath      string
	WorkDir       string
	LinuxMethod   string // optional override: "systemd" or "xdg-autostart"
	RunCmd        RunCmdFunc
}

type Status struct {
	Enabled        bool          `json:"enabled"`
	Removed        *bool         `json:"removed,omitempty"`
	Supported      bool          `json:"supported"`
	Platform       string        `json:"platform"`
	Method         *string       `json:"method"`
	Path           *string       `json:"path"`
	Paths          []string      `json:"paths,omitempty"`
	Label          string        `json:"label,omitempty"`
	SystemdEnabled *bool         `json:"systemdEnabled,omitempty"`
	Details        *LinuxDetails `json:"details,omitempty"`
}

type LinuxDetails struct {
	Systemd      bool `json:"systemd"`
	XDGAutostart bool `json:"xdgAutostart"`
}

type target struct {
	platform         string
	method           string
	targetDir        string
	targetPath       string
	logDir           string
	logPath          string
	systemdUserDir   string
	systemdUnitPath  string
	autostartDir     string
	desktopEntryPath string
	execPath         string
	workDir          string
}

func currentPlatform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

func normalizePlatform(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "windows", "win32":
		return "win32"
	case "darwin", "macos":
		return "darwin"
	case "linux":
		return "linux"
	default:
		return strings.ToLower(strings.TrimSpace(p))
	}
}

func isSupportedPlatform(p string) bool {
	return p == "darwin" || p == "win32" || p == "linux"
}

func defaultRunCmd(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	return string(out), err
}

func resolveExecutable() (string, string) {
	exe, err := os.Executable()
	if err != nil || strings.TrimSpace(exe) == "" {
		exe = "airbridge"
	} else if resolved, symErr := filepath.EvalSymlinks(exe); symErr == nil && resolved != "" {
		exe = resolved
	}
	workDir := filepath.Dir(exe)
	if workDir == "" || workDir == "." {
		if wd, wdErr := os.Getwd(); wdErr == nil {
			workDir = wd
		}
	}
	return exe, workDir
}

func resolveTarget(opts Options) (target, error) {
	platform := normalizePlatform(opts.Platform)
	if platform == "" {
		platform = currentPlatform()
	}
	if !isSupportedPlatform(platform) {
		return target{}, fmt.Errorf("Unsupported platform %q. Supported platforms: darwin, win32, linux.", platform)
	}

	homeDir := strings.TrimSpace(opts.HomeDir)
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}

	execPath := strings.TrimSpace(opts.ExecPath)
	workDir := strings.TrimSpace(opts.WorkDir)
	if execPath == "" {
		defExe, defDir := resolveExecutable()
		execPath = defExe
		if workDir == "" {
			workDir = defDir
		}
	} else if workDir == "" {
		workDir = filepath.Dir(execPath)
	}

	switch platform {
	case "darwin":
		launchAgentsDir := filepath.Join(homeDir, "Library", "LaunchAgents")
		plistPath := filepath.Join(launchAgentsDir, MacLaunchAgentLabel+".plist")
		logDir := filepath.Join(homeDir, "Library", "Logs", "AirBridge")
		logPath := filepath.Join(logDir, "airbridge.log")
		return target{
			platform:   platform,
			method:     "launchd",
			targetDir:  launchAgentsDir,
			targetPath: plistPath,
			logDir:     logDir,
			logPath:    logPath,
			execPath:   execPath,
			workDir:    workDir,
		}, nil

	case "win32":
		appData := strings.TrimSpace(opts.AppDataDir)
		if appData == "" {
			appData = strings.TrimSpace(os.Getenv("APPDATA"))
		}
		if appData == "" {
			appData = filepath.Join(homeDir, "AppData", "Roaming")
		}
		startupDir := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
		vbsPath := filepath.Join(startupDir, WindowsStartupScriptName)
		return target{
			platform:   platform,
			method:     "windows-startup",
			targetDir:  startupDir,
			targetPath: vbsPath,
			execPath:   execPath,
			workDir:    workDir,
		}, nil

	default:
		xdgConfig := strings.TrimSpace(opts.XDGConfigHome)
		if xdgConfig == "" {
			if strings.TrimSpace(opts.HomeDir) != "" {
				xdgConfig = filepath.Join(homeDir, ".config")
			} else if envXDG := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); envXDG != "" {
				xdgConfig = envXDG
			} else {
				xdgConfig = filepath.Join(homeDir, ".config")
			}
		}
		systemdUserDir := filepath.Join(xdgConfig, "systemd", "user")
		systemdUnitPath := filepath.Join(systemdUserDir, LinuxSystemdUnitName)
		autostartDir := filepath.Join(xdgConfig, "autostart")
		desktopEntryPath := filepath.Join(autostartDir, LinuxDesktopEntryName)
		return target{
			platform:         platform,
			method:           "systemd",
			targetDir:        systemdUserDir,
			targetPath:       systemdUnitPath,
			systemdUserDir:   systemdUserDir,
			systemdUnitPath:  systemdUnitPath,
			autostartDir:     autostartDir,
			desktopEntryPath: desktopEntryPath,
			execPath:         execPath,
			workDir:          workDir,
		}, nil
	}
}

func EscapeXML(s string) string {
	r := strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&apos;",
	)
	return r.Replace(s)
}

func EscapeVBS(s string) string {
	return strings.ReplaceAll(s, `"`, `""`)
}

func EscapeDesktopExecArg(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '\\', '"', '`', '$':
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	b.WriteByte('"')
	return b.String()
}

func EscapeSystemdArg(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		if r == '\\' || r == '"' {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	b.WriteByte('"')
	return b.String()
}

func buildMacPlist(t target) string {
	return strings.Join([]string{
		`<?xml version="1.0" encoding="UTF-8"?>`,
		`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
		`<plist version="1.0">`,
		`<dict>`,
		`  <key>Label</key>`,
		`  <string>` + EscapeXML(MacLaunchAgentLabel) + `</string>`,
		`  <key>ProgramArguments</key>`,
		`  <array>`,
		`    <string>` + EscapeXML(t.execPath) + `</string>`,
		`    <string>--hidden</string>`,
		`  </array>`,
		`  <key>WorkingDirectory</key>`,
		`  <string>` + EscapeXML(t.workDir) + `</string>`,
		`  <key>EnvironmentVariables</key>`,
		`  <dict>`,
		`    <key>AUTO_OPEN</key>`,
		`    <string>false</string>`,
		`    <key>PATH</key>`,
		`    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>`,
		`  </dict>`,
		`  <key>RunAtLoad</key>`,
		`  <true/>`,
		`  <key>KeepAlive</key>`,
		`  <dict>`,
		`    <key>SuccessfulExit</key>`,
		`    <false/>`,
		`  </dict>`,
		`  <key>StandardOutPath</key>`,
		`  <string>` + EscapeXML(t.logPath) + `</string>`,
		`  <key>StandardErrorPath</key>`,
		`  <string>` + EscapeXML(t.logPath) + `</string>`,
		`</dict>`,
		`</plist>`,
		``,
	}, "\n")
}

func buildWindowsVBS(t target) string {
	return strings.Join([]string{
		`Option Explicit`,
		`Dim WshShell, procEnv, cmd`,
		`Set WshShell = CreateObject("WScript.Shell")`,
		`WshShell.CurrentDirectory = "` + EscapeVBS(t.workDir) + `"`,
		`Set procEnv = WshShell.Environment("Process")`,
		`procEnv("AUTO_OPEN") = "false"`,
		`cmd = """` + EscapeVBS(t.execPath) + `"" --hidden"`,
		`WshShell.Run cmd, 0, False`,
		``,
	}, "\r\n")
}

func buildLinuxSystemdUnit(t target) string {
	execStart := EscapeSystemdArg(t.execPath) + " --hidden"
	return strings.Join([]string{
		`[Unit]`,
		`Description=AirBridge Local Network File Transfer Server`,
		`After=network-online.target`,
		``,
		`[Service]`,
		`Type=simple`,
		`WorkingDirectory=` + t.workDir,
		`Environment=AUTO_OPEN=false`,
		`ExecStart=` + execStart,
		`Restart=on-failure`,
		`RestartSec=3`,
		``,
		`[Install]`,
		`WantedBy=default.target`,
		``,
	}, "\n")
}

func buildLinuxDesktopEntry(t target) string {
	execLine := "env AUTO_OPEN=false " + EscapeDesktopExecArg(t.execPath) + " --hidden"
	return strings.Join([]string{
		`[Desktop Entry]`,
		`Type=Application`,
		`Version=1.0`,
		`Name=AirBridge`,
		`Comment=Start AirBridge silently in the background on login`,
		`Exec=` + execLine,
		`Path=` + t.workDir,
		`Terminal=false`,
		`Hidden=false`,
		`X-GNOME-Autostart-enabled=true`,
		`Categories=Network;FileTransfer;`,
		``,
	}, "\n")
}

func pathExists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

func removeIfExists(p string) (bool, error) {
	if _, err := os.Lstat(p); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if err := os.Remove(p); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }

func shouldRunOSCommands(t target, opts Options) bool {
	return t.platform == currentPlatform() || opts.RunCmd != nil
}

func getRunCmd(opts Options) RunCmdFunc {
	if opts.RunCmd != nil {
		return opts.RunCmd
	}
	return defaultRunCmd
}

func migrateLegacyMacPlist(t target, opts Options) {
	raw, err := os.ReadFile(t.targetPath)
	if err != nil {
		return
	}
	content := string(raw)
	if !reLegacyMacKeepAlive.MatchString(content) {
		return
	}
	updated := reLegacyMacKeepAlive.ReplaceAllStringFunc(content, func(m string) string {
		sub := reLegacyMacKeepAlive.FindStringSubmatch(m)
		pad := "  "
		if len(sub) > 1 && sub[1] != "" {
			pad = sub[1]
		}
		return strings.Join([]string{
			pad + "<key>KeepAlive</key>",
			pad + "<dict>",
			pad + "  <key>SuccessfulExit</key>",
			pad + "  <false/>",
			pad + "</dict>",
		}, "\n")
	})
	if err := os.WriteFile(t.targetPath, []byte(updated), 0o644); err != nil {
		return
	}
	if shouldRunOSCommands(t, opts) {
		run := getRunCmd(opts)
		_, _ = run("launchctl", "unload", t.targetPath)
		_, _ = run("launchctl", "load", t.targetPath)
	}
}

func GetStatus(opts Options) (Status, error) {
	platform := normalizePlatform(opts.Platform)
	if platform == "" {
		platform = currentPlatform()
	}
	if !isSupportedPlatform(platform) {
		return Status{
			Enabled:   false,
			Supported: false,
			Platform:  platform,
			Method:    nil,
			Path:      nil,
		}, nil
	}

	t, err := resolveTarget(opts)
	if err != nil {
		return Status{}, err
	}

	if t.platform == "darwin" {
		enabled := pathExists(t.targetPath)
		if enabled {
			migrateLegacyMacPlist(t, opts)
		}
		return Status{
			Enabled:   enabled,
			Supported: true,
			Platform:  t.platform,
			Method:    strPtr(t.method),
			Path:      strPtr(t.targetPath),
		}, nil
	}

	if t.platform == "win32" {
		legacyPath := filepath.Join(t.targetDir, WindowsLegacyStartupShortcutName)
		hasVBS := pathExists(t.targetPath)
		hasLegacy := pathExists(legacyPath)
		activePath := t.targetPath
		if !hasVBS && hasLegacy {
			activePath = legacyPath
		}
		return Status{
			Enabled:   hasVBS || hasLegacy,
			Supported: true,
			Platform:  t.platform,
			Method:    strPtr(t.method),
			Path:      strPtr(activePath),
		}, nil
	}

	hasSystemd := pathExists(t.systemdUnitPath)
	hasDesktop := pathExists(t.desktopEntryPath)
	method := "systemd"
	activePath := t.systemdUnitPath
	if !hasSystemd && hasDesktop {
		method = "xdg-autostart"
		activePath = t.desktopEntryPath
	}
	return Status{
		Enabled:   hasSystemd || hasDesktop,
		Supported: true,
		Platform:  t.platform,
		Method:    strPtr(method),
		Path:      strPtr(activePath),
		Paths:     []string{t.systemdUnitPath, t.desktopEntryPath},
		Details: &LinuxDetails{
			Systemd:      hasSystemd,
			XDGAutostart: hasDesktop,
		},
	}, nil
}

func Enable(opts Options) (Status, error) {
	t, err := resolveTarget(opts)
	if err != nil {
		return Status{}, err
	}
	run := getRunCmd(opts)
	runOS := shouldRunOSCommands(t, opts)

	switch t.platform {
	case "darwin":
		if err := os.MkdirAll(t.targetDir, 0o755); err != nil {
			return Status{}, err
		}
		if err := os.MkdirAll(t.logDir, 0o700); err != nil {
			return Status{}, err
		}
		_ = os.Chmod(t.logDir, 0o700)
		if err := os.WriteFile(t.targetPath, []byte(buildMacPlist(t)), 0o644); err != nil {
			return Status{}, err
		}
		if runOS {
			_, _ = run("launchctl", "unload", t.targetPath)
			_, _ = run("launchctl", "load", t.targetPath)
		}
		return Status{
			Enabled:   true,
			Supported: true,
			Platform:  t.platform,
			Method:    strPtr(t.method),
			Path:      strPtr(t.targetPath),
			Label:     "macOS LaunchAgent",
		}, nil

	case "win32":
		if err := os.MkdirAll(t.targetDir, 0o755); err != nil {
			return Status{}, err
		}
		if err := os.WriteFile(t.targetPath, []byte(buildWindowsVBS(t)), 0o644); err != nil {
			return Status{}, err
		}
		// Clean up any legacy AirBridge.lnk startup shortcut created by older installers.
		_, _ = removeIfExists(filepath.Join(t.targetDir, WindowsLegacyStartupShortcutName))
		return Status{
			Enabled:   true,
			Supported: true,
			Platform:  t.platform,
			Method:    strPtr(t.method),
			Path:      strPtr(t.targetPath),
			Label:     "Windows Startup folder launcher",
		}, nil

	default:
		useSystemd := false
		switch strings.ToLower(strings.TrimSpace(opts.LinuxMethod)) {
		case "systemd":
			useSystemd = true
		case "xdg-autostart":
			useSystemd = false
		default:
			if runOS {
				if _, err := run("systemctl", "--user", "daemon-reload"); err == nil {
					useSystemd = true
				}
			}
		}

		if useSystemd {
			if err := os.MkdirAll(t.systemdUserDir, 0o755); err != nil {
				return Status{}, err
			}
			if err := os.WriteFile(t.systemdUnitPath, []byte(buildLinuxSystemdUnit(t)), 0o644); err != nil {
				return Status{}, err
			}
			_, _ = removeIfExists(t.desktopEntryPath)

			systemdEnabled := false
			if runOS {
				if _, err1 := run("systemctl", "--user", "daemon-reload"); err1 == nil {
					if _, err2 := run("systemctl", "--user", "enable", LinuxSystemdUnitName); err2 == nil {
						systemdEnabled = true
					}
				}
				if !systemdEnabled {
					_, _ = removeIfExists(t.systemdUnitPath)
					useSystemd = false
				}
			}

			if useSystemd {
				return Status{
					Enabled:        true,
					Supported:      true,
					Platform:       t.platform,
					Method:         strPtr("systemd"),
					Path:           strPtr(t.systemdUnitPath),
					SystemdEnabled: boolPtr(systemdEnabled),
					Label:          "Linux systemd user service",
				}, nil
			}
		}

		if err := os.MkdirAll(t.autostartDir, 0o755); err != nil {
			return Status{}, err
		}
		if err := os.WriteFile(t.desktopEntryPath, []byte(buildLinuxDesktopEntry(t)), 0o644); err != nil {
			return Status{}, err
		}
		return Status{
			Enabled:   true,
			Supported: true,
			Platform:  t.platform,
			Method:    strPtr("xdg-autostart"),
			Path:      strPtr(t.desktopEntryPath),
			Label:     "Linux XDG autostart desktop entry",
		}, nil
	}
}

func Disable(opts Options) (Status, error) {
	t, err := resolveTarget(opts)
	if err != nil {
		return Status{}, err
	}
	run := getRunCmd(opts)
	runOS := shouldRunOSCommands(t, opts)

	switch t.platform {
	case "darwin":
		if runOS {
			if uid := os.Getuid(); uid >= 0 {
				_, _ = run("launchctl", "bootout", "gui/"+strconv.Itoa(uid)+"/"+MacLaunchAgentLabel)
			}
			_, _ = run("launchctl", "unload", t.targetPath)
		}
		removed, err := removeIfExists(t.targetPath)
		if err != nil {
			return Status{}, err
		}
		return Status{
			Enabled:   false,
			Removed:   boolPtr(removed),
			Supported: true,
			Platform:  t.platform,
			Method:    strPtr(t.method),
			Path:      strPtr(t.targetPath),
		}, nil

	case "win32":
		removedVBS, err := removeIfExists(t.targetPath)
		if err != nil {
			return Status{}, err
		}
		removedLegacy, err := removeIfExists(filepath.Join(t.targetDir, WindowsLegacyStartupShortcutName))
		if err != nil {
			return Status{}, err
		}
		return Status{
			Enabled:   false,
			Removed:   boolPtr(removedVBS || removedLegacy),
			Supported: true,
			Platform:  t.platform,
			Method:    strPtr(t.method),
			Path:      strPtr(t.targetPath),
		}, nil

	default:
		hadSystemd := pathExists(t.systemdUnitPath)
		if hadSystemd && runOS {
			_, _ = run("systemctl", "--user", "disable", LinuxSystemdUnitName)
		}
		removedSystemd, err := removeIfExists(t.systemdUnitPath)
		if err != nil {
			return Status{}, err
		}
		if removedSystemd && runOS {
			_, _ = run("systemctl", "--user", "daemon-reload")
		}
		removedDesktop, err := removeIfExists(t.desktopEntryPath)
		if err != nil {
			return Status{}, err
		}
		method := "xdg-autostart"
		activePath := t.desktopEntryPath
		if removedSystemd {
			method = "systemd"
			activePath = t.systemdUnitPath
		}
		return Status{
			Enabled:   false,
			Removed:   boolPtr(removedSystemd || removedDesktop),
			Supported: true,
			Platform:  t.platform,
			Method:    strPtr(method),
			Path:      strPtr(activePath),
			Paths:     []string{t.systemdUnitPath, t.desktopEntryPath},
		}, nil
	}
}

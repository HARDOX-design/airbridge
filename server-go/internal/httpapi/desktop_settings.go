package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/autostart"
	"github.com/ursishant/airbridge/server-go/internal/lifecycle"
	"github.com/ursishant/airbridge/server-go/internal/netinfo"
	"github.com/ursishant/airbridge/server-go/internal/state"
	"github.com/ursishant/airbridge/server-go/internal/vault"
)

// LifecycleController abstracts server port rebinding and graceful shutdown for httpapi.
type LifecycleController interface {
	ActiveRuntime() netinfo.RuntimePorts
	IsRebinding() bool
	IsStopping() bool
	CanStageRebind(target netinfo.NetworkSettings) bool
	CheckPortsAvailable(target netinfo.NetworkSettings) (code, protocol string, port int, errMsg string, ok bool)
	Rebind(target netinfo.NetworkSettings, deferTeardown bool) lifecycle.RebindResult
	Stop() error
}

func (s *Server) registerDesktopSettingsRoutes() {
	s.mux.HandleFunc("POST /api/office/room-settings", s.handleOfficeRoomSettings)
	s.mux.HandleFunc("POST /api/vault/destination", s.handleVaultDestination)
	s.mux.HandleFunc("POST /api/vault/pick-folder", s.handleVaultPickFolder)
	s.mux.HandleFunc("POST /api/open-in-finder", s.handleOpenInFinder)
	s.mux.HandleFunc("POST /api/open-url", s.handleOpenURL)

	s.mux.HandleFunc("GET /api/network-settings", s.handleGetNetworkSettings)
	s.mux.HandleFunc("POST /api/network-settings", s.handlePostNetworkSettings)
	s.mux.HandleFunc("POST /api/network-settings/restart", s.handleNetworkSettingsRestart)
	s.mux.HandleFunc("POST /api/network-settings/stop", s.handleNetworkSettingsStop)
	s.mux.HandleFunc("POST /api/update/apply-restart", s.handleUpdateApplyRestart)

	s.mux.HandleFunc("GET /api/network-settings/autostart", s.handleGetAutostart)
	s.mux.HandleFunc("POST /api/network-settings/autostart", s.handlePostAutostart)

	s.mux.HandleFunc("POST /api/host/stage", s.handleHostStage)
	s.mux.HandleFunc("GET /api/battery", s.handleBattery)
	s.mux.HandleFunc("GET /api/diagnostics", s.handleDiagnostics)
	s.mux.HandleFunc("POST /api/diagnostics/open-firewall", s.handleOpenFirewall)
	s.mux.HandleFunc("POST /api/diagnostics/apply-firewall-rule", s.handleApplyFirewallRule)
}

// isVerifiedHostRequest enforces strict host-only authorization: loopback origin,
// non-simulated peer, and constant-time verified boot host token via header only.
func (s *Server) isVerifiedHostRequest(r *http.Request) bool {
	if !isLoopbackRequest(r) {
		return false
	}
	if r.URL.Query().Get("simulatePeer") == "1" {
		return false
	}
	token := strings.TrimSpace(r.Header.Get("x-airbridge-host-token"))
	return s.sec.VerifyHostToken(token)
}

// isVerifiedHostSSERequest enforces host-only authorization for SSE endpoints
// (EventSource cannot set custom headers, so ?hostToken= is permitted here only).
func (s *Server) isVerifiedHostSSERequest(r *http.Request) bool {
	if !isLoopbackRequest(r) {
		return false
	}
	if r.URL.Query().Get("simulatePeer") == "1" {
		return false
	}
	token := strings.TrimSpace(r.Header.Get("x-airbridge-host-token"))
	if token == "" {
		token = strings.TrimSpace(r.URL.Query().Get("hostToken"))
	}
	return s.sec.VerifyHostToken(token)
}

func (s *Server) handleOfficeRoomSettings(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can customize room settings",
		})
		return
	}

	var raw map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&raw); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	cur := s.state.RoomSettings()

	if v, ok := raw["roomName"]; ok && string(v) != "null" {
		var name string
		if err := json.Unmarshal(v, &name); err == nil {
			clean := strings.TrimSpace(name)
			runes := []rune(clean)
			if len(runes) > 40 {
				clean = string(runes[:40])
			}
			if clean != "" {
				cur.RoomName = clean
			}
		}
	}

	if v, ok := raw["maxParticipants"]; ok && string(v) != "null" {
		parsed, okInt := parseJSONInt(v)
		if !okInt || parsed < 0 || parsed > 100 {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "maxParticipants must be between 0 (unlimited) and 100",
			})
			return
		}
		cur.MaxParticipants = parsed
	}

	if v, ok := raw["allowUploads"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			cur.AllowUploads = b
		}
	}
	if v, ok := raw["allowChat"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			cur.AllowChat = b
		}
	}
	if v, ok := raw["allowClipboard"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			cur.AllowClipboard = b
		}
	}
	if v, ok := raw["requireReceiveReview"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			cur.RequireReceiveReview = b
		}
	}
	if v, ok := raw["allowRemoteMediaControl"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			cur.AllowRemoteMediaControl = b
		}
	}
	if v, ok := raw["allowRemoteHostCommands"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			cur.AllowRemoteHostCommands = b
		}
	}
	if v, ok := raw["remoteHostCommandPresets"]; ok && string(v) != "null" {
		var presetRaw map[string]json.RawMessage
		if err := json.Unmarshal(v, &presetRaw); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "remoteHostCommandPresets must be an object of boolean flags",
			})
			return
		}
		if pv, ok := presetRaw["lock"]; ok {
			var b bool
			if err := json.Unmarshal(pv, &b); err == nil {
				cur.RemoteHostCommandPresets.Lock = b
			}
		}
		if pv, ok := presetRaw["sleep"]; ok {
			var b bool
			if err := json.Unmarshal(pv, &b); err == nil {
				cur.RemoteHostCommandPresets.Sleep = b
			}
		}
		if pv, ok := presetRaw["displayOff"]; ok {
			var b bool
			if err := json.Unmarshal(pv, &b); err == nil {
				cur.RemoteHostCommandPresets.DisplayOff = b
			}
		}
	}
	if v, ok := raw["allowRemoteInput"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err == nil {
			cur.AllowRemoteInput = b
		}
	}

	if v, ok := raw["collisionPolicy"]; ok {
		var cp string
		if err := json.Unmarshal(v, &cp); err != nil || !state.IsValidCollisionPolicy(cp) {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "collisionPolicy must be auto_suffix, overwrite, or skip",
			})
			return
		}
		cur.CollisionPolicy = state.NormalizeCollisionPolicy(cp)
	}

	updated := s.state.SetRoomSettings(cur)
	s.saveConfigState()
	s.hub.NotifyMediaSettingsChanged()
	s.hub.NotifyInputSettingsChanged(updated.AllowRemoteInput)

	s.hub.Broadcast(map[string]any{
		"type":         "room_settings_updated",
		"roomSettings": updated,
	})
	s.notifyTrayRefresh()

	writeJSON(w, http.StatusOK, map[string]any{
		"success":      true,
		"roomSettings": updated,
	})
}

func (s *Server) handleVaultDestination(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can change the save folder",
		})
		return
	}

	var body struct {
		Destination string `json:"destination"`
		Path        string `json:"path"`
		Directory   string `json:"directory"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	rawDest := body.Destination
	if strings.TrimSpace(rawDest) == "" {
		rawDest = body.Path
	}
	if strings.TrimSpace(rawDest) == "" {
		rawDest = body.Directory
	}

	canonicalDir, statusCode, errMsg := vault.ValidateWritableDestination(rawDest, s.activeStoreDir(), s.cfg.UploadsDir)
	if errMsg != "" {
		writeJSON(w, statusCode, map[string]string{"error": errMsg})
		return
	}

	nextStore, err := vault.Open(canonicalDir)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Selected folder is not accessible"})
		return
	}

	_, activeInPrev := s.swapStore(nextStore)
	s.state.SetVaultDestination(canonicalDir)
	s.saveConfigState()

	displayDir := vault.SanitizeDisplayPath(canonicalDir)
	s.hub.Broadcast(map[string]any{
		"type":            "vault_changed",
		"affectedFolders": []string{},
		"fullRefresh":     true,
		"downloadsDir":    displayDir,
	})
	s.hub.Broadcast(map[string]any{
		"type":         "room_settings_updated",
		"roomSettings": s.state.RoomSettings(),
		"downloadsDir": displayDir,
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"success":                      true,
		"downloadsDir":                 displayDir,
		"activeTransfersInOriginalDir": activeInPrev,
	})
}

// ErrFolderPickerUnavailable indicates that no native desktop folder picker
// dialog is available on the current host (for example, headless Linux).
var ErrFolderPickerUnavailable = errors.New("native folder picker is unavailable on this host")

const folderPickerTimeout = 120 * time.Second

func (s *Server) handleVaultPickFolder(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can pick a save folder",
		})
		return
	}

	var body struct {
		InitialPath string `json:"initialPath"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	if !s.pickFolderBusy.CompareAndSwap(false, true) {
		writeJSON(w, http.StatusConflict, map[string]string{
			"error": "A folder picker dialog is already open",
		})
		return
	}
	defer s.pickFolderBusy.Store(false)

	initialDir := vault.ResolveExistingDestinationDir(body.InitialPath, s.activeStoreDir(), s.cfg.UploadsDir)
	if initialDir == "" {
		initialDir = vault.ResolveExistingDestinationDir(s.activeStoreDir(), s.cfg.UploadsDir)
	}

	runner := s.pickFolder
	if runner == nil {
		runner = defaultPickFolder
	}

	ctx, cancel := context.WithTimeout(r.Context(), folderPickerTimeout)
	defer cancel()

	selectedPath, cancelled, err := runner(ctx, initialDir)
	if err != nil {
		if errors.Is(err, ErrFolderPickerUnavailable) {
			writeJSON(w, http.StatusNotImplemented, map[string]string{
				"error": "Native folder picker is unavailable on this host",
				"code":  "FEATURE_UNAVAILABLE",
			})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{
			"error": "Failed to open native folder picker",
		})
		return
	}

	if cancelled || strings.TrimSpace(selectedPath) == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"success":   true,
			"cancelled": true,
		})
		return
	}

	cleaned := strings.TrimSpace(selectedPath)
	if len(cleaned) > 1 {
		cleaned = strings.TrimRight(cleaned, "/\\")
		if runtime.GOOS == "windows" && len(cleaned) == 2 && cleaned[1] == ':' {
			cleaned += `\`
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":   true,
		"cancelled": false,
		"path":      vault.SanitizeDisplayPath(cleaned),
	})
}

func defaultPickFolder(ctx context.Context, initialPath string) (string, bool, error) {
	switch runtime.GOOS {
	case "darwin":
		script := `on run argv
	if (count of argv) > 0 and item 1 of argv is not "" then
		POSIX path of (choose folder with prompt "Select AirBridge Save Folder" default location (POSIX file (item 1 of argv)))
	else
		POSIX path of (choose folder with prompt "Select AirBridge Save Folder")
	end if
end run`
		args := []string{"-e", script}
		if initialPath != "" {
			args = append(args, "--", initialPath)
		}
		cmd := exec.CommandContext(ctx, "osascript", args...)
		out, err := cmd.Output()
		if err != nil {
			if errors.Is(err, exec.ErrNotFound) {
				return "", false, ErrFolderPickerUnavailable
			}
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				stderrText := string(exitErr.Stderr)
				if strings.Contains(stderrText, "(-128)") || strings.Contains(strings.ToLower(stderrText), "user canceled") {
					return "", true, nil
				}
			}
			return "", false, err
		}
		picked := strings.TrimSpace(string(out))
		if picked == "" {
			return "", true, nil
		}
		return picked, false, nil

	case "windows":
		psScript := `Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Select AirBridge Save Folder'
$dialog.ShowNewFolderButton = $true
$init = $env:AIRBRIDGE_PICKER_INITIAL_PATH
if ($init -and (Test-Path -LiteralPath $init -PathType Container)) {
	$dialog.SelectedPath = $init
}
$result = $dialog.ShowDialog()
if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
	Write-Output $dialog.SelectedPath
}`
		cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command", psScript)
		cmd.Env = append(os.Environ(), "AIRBRIDGE_PICKER_INITIAL_PATH="+initialPath)
		out, err := cmd.Output()
		if err != nil {
			if errors.Is(err, exec.ErrNotFound) {
				return "", false, ErrFolderPickerUnavailable
			}
			return "", false, err
		}
		picked := strings.TrimSpace(string(out))
		if picked == "" {
			return "", true, nil
		}
		return picked, false, nil

	default:
		if strings.TrimSpace(os.Getenv("DISPLAY")) == "" && strings.TrimSpace(os.Getenv("WAYLAND_DISPLAY")) == "" {
			return "", false, ErrFolderPickerUnavailable
		}
		if zenityPath, lookErr := exec.LookPath("zenity"); lookErr == nil {
			args := []string{"--file-selection", "--directory", "--title=Select AirBridge Save Folder"}
			if initialPath != "" {
				args = append(args, "--filename="+strings.TrimRight(initialPath, "/")+"/")
			}
			out, err := exec.CommandContext(ctx, zenityPath, args...).Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && (exitErr.ExitCode() == 1 || exitErr.ExitCode() == 5) {
					return "", true, nil
				}
				return "", false, err
			}
			picked := strings.TrimSpace(string(out))
			if picked == "" {
				return "", true, nil
			}
			return picked, false, nil
		}
		if kdialogPath, lookErr := exec.LookPath("kdialog"); lookErr == nil {
			startDir := initialPath
			if startDir == "" {
				startDir = "."
			}
			out, err := exec.CommandContext(ctx, kdialogPath, "--getexistingdirectory", startDir, "--title", "Select AirBridge Save Folder").Output()
			if err != nil {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					return "", true, nil
				}
				return "", false, err
			}
			picked := strings.TrimSpace(string(out))
			if picked == "" {
				return "", true, nil
			}
			return picked, false, nil
		}
		return "", false, ErrFolderPickerUnavailable
	}
}

func (s *Server) handleOpenInFinder(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can reveal files in local file manager",
		})
		return
	}

	var body struct {
		Filename string `json:"filename"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	store, release := s.acquireStore()
	defer release()

	rawFilename := strings.TrimSpace(body.Filename)
	var targetPath string
	var isDir bool
	if rawFilename == "" {
		targetPath = store.Dir()
		isDir = true
	} else {
		var err error
		targetPath, isDir, err = store.StatForReveal(rawFilename)
		if err != nil {
			if errors.Is(err, vault.ErrNotFound) {
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "Target path does not exist"})
				return
			}
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Access denied: Invalid path"})
			return
		}
	}

	runner := s.openFileManager
	if runner == nil {
		runner = defaultOpenInFileManager
	}
	platform, err := runner(targetPath, isDir)
	if err != nil {
		msg := "Failed to reveal file"
		switch platform {
		case "windows":
			msg = "Failed to reveal in File Explorer"
		case "macos":
			msg = "Failed to reveal in Finder"
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": msg})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"opened":   filepath.Base(targetPath),
		"platform": platform,
	})
}

func defaultOpenInFileManager(targetPath string, isDir bool) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	switch runtime.GOOS {
	case "windows":
		args := []string{targetPath}
		if !isDir {
			args = []string{"/select," + targetPath}
		}
		err := exec.CommandContext(ctx, "explorer.exe", args...).Run()
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
				return "windows", nil
			}
			return "windows", err
		}
		return "windows", nil

	case "darwin":
		args := []string{targetPath}
		if !isDir {
			args = []string{"-R", targetPath}
		}
		err := exec.CommandContext(ctx, "open", args...).Run()
		return "macos", err

	default:
		dirToOpen := targetPath
		if !isDir {
			dirToOpen = filepath.Dir(targetPath)
		}
		err := exec.CommandContext(ctx, "xdg-open", dirToOpen).Run()
		return "linux", err
	}
}

func (s *Server) handleOpenURL(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can open URLs in the host browser",
		})
		return
	}

	var body struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}

	rawURL := strings.TrimSpace(body.URL)
	if rawURL == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "No URL provided"})
		return
	}

	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid URL format"})
		return
	}

	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Only HTTP and HTTPS URLs are permitted"})
		return
	}
	if strings.TrimSpace(parsed.Host) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid URL format"})
		return
	}

	targetURL := parsed.String()
	runner := s.openBrowserURL
	if runner == nil {
		runner = defaultOpenBrowserURL
	}
	platform, err := runner(targetURL)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "Failed to open URL"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":  true,
		"opened":   targetURL,
		"platform": platform,
	})
}

func browserURLCommand(goos, targetURL string) (platform, name string, args []string) {
	switch goos {
	case "darwin":
		return "macos", "open", []string{"--", targetURL}
	case "windows":
		return "windows", "rundll32.exe", []string{"url.dll,FileProtocolHandler", targetURL}
	default:
		return "linux", "xdg-open", []string{targetURL}
	}
}

func defaultOpenBrowserURL(targetURL string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	platform, name, args := browserURLCommand(runtime.GOOS, targetURL)
	err := exec.CommandContext(ctx, name, args...).Run()
	return platform, err
}

func (s *Server) activeRuntimePorts() netinfo.RuntimePorts {
	if s.lifecycle != nil {
		rt := s.lifecycle.ActiveRuntime()
		if rt.HTTPPort > 0 {
			return rt
		}
	}
	httpPort, httpsPort := s.activePorts()
	var httpsPtr *int
	if httpsPort > 0 {
		p := httpsPort
		httpsPtr = &p
	}
	return netinfo.RuntimePorts{
		HTTPPort:     httpPort,
		HTTPSPort:    httpsPtr,
		HTTPSEnabled: httpsPort > 0,
	}
}

func (s *Server) buildNetworkSettingsPayload(settings netinfo.NetworkSettings, info netinfo.Info) map[string]any {
	activeRuntime := s.activeRuntimePorts()
	restartRequired := netinfo.IsRestartRequired(settings, activeRuntime)
	interfaces := info.Interfaces
	if interfaces == nil {
		interfaces = []netinfo.InterfaceEntry{}
	}
	return map[string]any{
		"networkSettings": settings,
		"activeRuntime":   activeRuntime,
		"restartRequired": restartRequired,
		"preview": map[string]any{
			"primaryIp":  info.PrimaryIP,
			"allIps":     interfaces,
			"allIgnored": info.AllIgnored,
		},
	}
}

func (s *Server) handleGetNetworkSettings(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can view network settings",
		})
		return
	}
	settings := s.state.NetworkSettings()
	info := s.currentNetInfo()
	writeJSON(w, http.StatusOK, s.buildNetworkSettingsPayload(settings, info))
}

func (s *Server) handlePostNetworkSettings(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can modify network settings",
		})
		return
	}

	var raw map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&raw); err != nil || raw == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid network settings payload"})
		return
	}

	var patch netinfo.NetworkSettingsPatch

	if v, ok := raw["httpPort"]; ok {
		p, okInt := parseStrictJSONInt(v)
		if !okInt {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": fmt.Sprintf("HTTP port must be an integer between %d and %d", netinfo.MinPort, netinfo.MaxPort),
			})
			return
		}
		patch.HTTPPort = &p
	}
	if v, ok := raw["httpsEnabled"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "httpsEnabled must be a boolean"})
			return
		}
		patch.HTTPSEnabled = &b
	}
	if v, ok := raw["httpsPort"]; ok {
		p, okInt := parseStrictJSONInt(v)
		if !okInt {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": fmt.Sprintf("HTTPS port must be an integer between %d and %d", netinfo.MinPort, netinfo.MaxPort),
			})
			return
		}
		patch.HTTPSPort = &p
	}
	if v, ok := raw["interfaceFilterMode"]; ok {
		var m string
		if err := json.Unmarshal(v, &m); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "interfaceFilterMode must be none, allowlist, or blocklist",
			})
			return
		}
		patch.InterfaceFilterMode = &m
	}
	if v, ok := raw["interfacePatterns"]; ok {
		var arr []string
		if err := json.Unmarshal(v, &arr); err != nil || arr == nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "interfacePatterns must be an array of strings",
			})
			return
		}
		patch.InterfacePatterns = &arr
	}
	if v, ok := raw["transferRateLimitBytesPerSec"]; ok {
		rate, okInt := parseStrictJSONInt64(v)
		if !okInt {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": "Transfer speed limit must be 0 (unlimited) or a positive integer in bytes per second",
			})
			return
		}
		patch.TransferRateLimitBytesPerSec = &rate
	}

	next, err := netinfo.ValidateNetworkSettingsPatch(patch, s.state.NetworkSettings())
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	saved := s.state.SetNetworkSettings(next)
	s.saveConfigState()

	if s.rateLimiter != nil {
		s.rateLimiter.SetRate(saved.TransferRateLimitBytesPerSec)
	}

	info := s.currentNetInfo()
	activeRuntime := s.activeRuntimePorts()

	rateDetail := "unlimited"
	if saved.TransferRateLimitBytesPerSec > 0 {
		rateDetail = fmt.Sprintf("%d B/s", saved.TransferRateLimitBytesPerSec)
	}
	httpsDetail := "disabled"
	if saved.HTTPSEnabled {
		httpsDetail = strconv.Itoa(saved.HTTPSPort)
	}
	s.sec.LogAudit(
		"network_settings_updated",
		clientIP(r),
		fmt.Sprintf("HTTP %d, HTTPS %s, filter %s, speed %s", saved.HTTPPort, httpsDetail, saved.InterfaceFilterMode, rateDetail),
	)

	wsEvent := map[string]any{
		"type":      "network_settings_updated",
		"primaryIp": info.PrimaryIP,
		"allIps":    info.Interfaces,
		"url":       fmt.Sprintf("http://%s:%d", info.PrimaryIP, activeRuntime.HTTPPort),
	}
	if activeRuntime.HTTPSPort != nil && *activeRuntime.HTTPSPort > 0 {
		wsEvent["httpsUrl"] = fmt.Sprintf("https://%s:%d", info.PrimaryIP, *activeRuntime.HTTPSPort)
	}
	s.hub.Broadcast(wsEvent)

	resp := s.buildNetworkSettingsPayload(saved, info)
	resp["success"] = true
	writeJSON(w, http.StatusOK, resp)
}

const delayedLifecycleActionDelay = 25 * time.Millisecond

type restartEndpoints struct {
	redirectURL      string
	primaryURL       string
	httpsRedirectURL any
	httpsLog         string
}

func formatRestartEndpoints(primaryIP string, rt netinfo.RuntimePorts) restartEndpoints {
	ep := restartEndpoints{
		redirectURL: fmt.Sprintf("http://localhost:%d", rt.HTTPPort),
		primaryURL:  fmt.Sprintf("http://%s:%d", primaryIP, rt.HTTPPort),
		httpsLog:    " (HTTPS off)",
	}
	if rt.HTTPSEnabled && rt.HTTPSPort != nil && *rt.HTTPSPort > 0 {
		ep.httpsRedirectURL = fmt.Sprintf("https://localhost:%d", *rt.HTTPSPort)
		ep.httpsLog = fmt.Sprintf(" / HTTPS %d", *rt.HTTPSPort)
	}
	return ep
}

func flushAndRunAfterDelay(w http.ResponseWriter, fn func()) {
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
	if fn == nil {
		return
	}
	go func() {
		time.Sleep(delayedLifecycleActionDelay)
		fn()
	}()
}

func (s *Server) preflightLifecycleAction(w http.ResponseWriter, r *http.Request, forbiddenMsg string) (netinfo.RuntimePorts, bool) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": forbiddenMsg,
		})
		return netinfo.RuntimePorts{}, false
	}
	lc := s.activeLifecycle()
	if lc == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"error": "Server lifecycle manager is unavailable",
		})
		return netinfo.RuntimePorts{}, false
	}
	activeRuntime := s.activeRuntimePorts()
	if lc.IsRebinding() || lc.IsStopping() {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":         "Server is already restarting or stopping",
			"activeRuntime": activeRuntime,
		})
		return netinfo.RuntimePorts{}, false
	}
	return activeRuntime, true
}

func (s *Server) writeRestartError(
	w http.ResponseWriter,
	remoteIP string,
	statusCode int,
	code string,
	errMsg string,
	auditDetail string,
	rolledBack bool,
	activeRuntime netinfo.RuntimePorts,
) {
	if code == "" {
		code = "BIND_FAILED"
	}
	if errMsg == "" {
		errMsg = "Failed to restart server on updated ports"
	}
	if statusCode == 0 {
		if code == "EADDRINUSE" {
			statusCode = http.StatusConflict
		} else {
			statusCode = http.StatusInternalServerError
		}
	}
	if auditDetail == "" {
		auditDetail = fmt.Sprintf("%s: %s", code, errMsg)
	}
	s.sec.LogAudit("server_restart_failed", remoteIP, auditDetail)
	writeJSON(w, statusCode, map[string]any{
		"error":         errMsg,
		"code":          code,
		"rolledBack":    rolledBack,
		"activeRuntime": activeRuntime,
	})
}

func (s *Server) writeRestartSuccess(
	w http.ResponseWriter,
	remoteIP string,
	primaryIP string,
	prevHTTPPort int,
	staged bool,
	responseActive netinfo.RuntimePorts,
	targetRuntime netinfo.RuntimePorts,
	afterDelay func(),
) {
	endpoints := formatRestartEndpoints(primaryIP, targetRuntime)
	actionVerb := "Rebinding"
	if staged {
		actionVerb = "Rebound"
	}
	s.sec.LogAudit(
		"server_restarted",
		remoteIP,
		fmt.Sprintf("%s from HTTP %d to HTTP %d%s", actionVerb, prevHTTPPort, targetRuntime.HTTPPort, endpoints.httpsLog),
	)

	writeJSON(w, http.StatusOK, map[string]any{
		"success":          true,
		"restarting":       true,
		"staged":           staged,
		"bound":            staged,
		"activeRuntime":    responseActive,
		"targetRuntime":    targetRuntime,
		"redirectUrl":      endpoints.redirectURL,
		"primaryUrl":       endpoints.primaryURL,
		"httpsRedirectUrl": endpoints.httpsRedirectURL,
	})
	flushAndRunAfterDelay(w, afterDelay)
}

func (s *Server) handleNetworkSettingsRestart(w http.ResponseWriter, r *http.Request) {
	activeRuntime, ok := s.preflightLifecycleAction(w, r, "Only the host machine can restart the server")
	if !ok {
		return
	}

	settings := s.state.NetworkSettings()
	info := s.currentNetInfo()
	remoteIP := clientIP(r)

	if s.lifecycle.CanStageRebind(settings) {
		res := s.lifecycle.Rebind(settings, true)
		if !res.OK {
			s.writeRestartError(w, remoteIP, res.StatusCode, res.Code, res.Error, "", res.RolledBack, res.ActiveRuntime)
			return
		}

		confirmed := res.ActiveRuntime
		s.writeRestartSuccess(w, remoteIP, info.PrimaryIP, activeRuntime.HTTPPort, true, confirmed, confirmed, res.Teardown)
		return
	}

	if code, proto, port, errMsg, ok := s.lifecycle.CheckPortsAvailable(settings); !ok {
		s.writeRestartError(
			w,
			remoteIP,
			0,
			code,
			errMsg,
			fmt.Sprintf("%s on %s port %d: %s", code, proto, port, errMsg),
			true,
			activeRuntime,
		)
		return
	}

	var targetHTTPSPtr *int
	if settings.HTTPSEnabled {
		p := settings.HTTPSPort
		targetHTTPSPtr = &p
	}
	targetRuntime := netinfo.RuntimePorts{
		HTTPPort:     settings.HTTPPort,
		HTTPSPort:    targetHTTPSPtr,
		HTTPSEnabled: settings.HTTPSEnabled,
	}
	s.writeRestartSuccess(w, remoteIP, info.PrimaryIP, activeRuntime.HTTPPort, false, activeRuntime, targetRuntime, func() {
		_ = s.lifecycle.Rebind(settings, false)
	})
}

func (s *Server) handleNetworkSettingsStop(w http.ResponseWriter, r *http.Request) {
	activeRuntime, ok := s.preflightLifecycleAction(w, r, "Only the host machine can stop the server")
	if !ok {
		return
	}

	s.sec.LogAudit(
		"server_stopped",
		clientIP(r),
		fmt.Sprintf("Host requested server stop on HTTP %d", activeRuntime.HTTPPort),
	)

	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"stopping":      true,
		"activeRuntime": activeRuntime,
	})
	flushAndRunAfterDelay(w, func() {
		_ = s.lifecycle.Stop()
	})
}

func (s *Server) handleUpdateApplyRestart(w http.ResponseWriter, r *http.Request) {
	activeRuntime, ok := s.preflightLifecycleAction(w, r, "Only the host machine can restart AirBridge to apply updates")
	if !ok {
		return
	}

	if s.updateRestartScheduled.Load() {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":         "Server is already restarting or stopping",
			"activeRuntime": activeRuntime,
		})
		return
	}

	updateStatus := s.currentUpdateStatus()
	if !updateStatus.IsStandalone {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "In-app update restart is only available for standalone AirBridge builds",
		})
		return
	}
	if updateStatus.Status != "ready" {
		writeJSON(w, http.StatusConflict, map[string]string{
			"error": "No downloaded update is ready to apply",
		})
		return
	}

	if !s.updateRestartScheduled.CompareAndSwap(false, true) {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":         "Server is already restarting or stopping",
			"activeRuntime": activeRuntime,
		})
		return
	}

	lc := s.activeLifecycle()
	s.sec.LogAudit(
		"update_apply_restart",
		clientIP(r),
		fmt.Sprintf("Host requested update apply-restart on HTTP %d", activeRuntime.HTTPPort),
	)

	writeJSON(w, http.StatusOK, map[string]any{
		"success":    true,
		"restarting": true,
	})

	s.relaunchWG.Add(1)
	flushAndRunAfterDelay(w, func() {
		defer s.relaunchWG.Done()
		if lc == nil {
			s.updateRestartScheduled.Store(false)
			return
		}
		if err := lc.Stop(); err != nil {
			s.updateRestartScheduled.Store(false)
			log.Printf("warning: failed to stop server for update restart: %v", err)
			return
		}
		if err := s.relaunchUpdatedBinary(); err != nil {
			s.updateRestartScheduled.Store(false)
			log.Printf("warning: failed to relaunch updated AirBridge binary: %v", err)
		}
	})
}

func (s *Server) relaunchUpdatedBinary() error {
	execPath := ""
	if s.upd != nil {
		execPath = strings.TrimSpace(s.upd.ExecPath())
	}
	if execPath == "" {
		if exe, err := os.Executable(); err == nil {
			execPath = strings.TrimSpace(exe)
		}
	}
	if runtime.GOOS == "linux" {
		execPath = strings.TrimSuffix(execPath, " (deleted)")
	}
	if execPath == "" {
		return errors.New("unable to resolve executable path for update restart")
	}

	args := append([]string(nil), os.Args[1:]...)
	env := buildRelaunchEnv(os.Environ())

	if s.relaunchFn != nil {
		return s.relaunchFn(execPath, args, env)
	}
	return defaultRelaunchProcess(execPath, args, env)
}

func buildRelaunchEnv(base []string) []string {
	out := make([]string, 0, len(base)+2)
	for _, entry := range base {
		key, _, found := strings.Cut(entry, "=")
		if found && (strings.EqualFold(key, "AUTO_OPEN") || strings.EqualFold(key, "AIRBRIDGE_NO_AUTO_OPEN")) {
			continue
		}
		out = append(out, entry)
	}
	out = append(out, "AUTO_OPEN=false", "AIRBRIDGE_NO_AUTO_OPEN=1")
	return out
}

func defaultRelaunchProcess(execPath string, args []string, env []string) error {
	cmd := exec.Command(execPath, args...)
	cmd.Env = env
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	configureDetachedProcess(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	if cmd.Process != nil {
		_ = cmd.Process.Release()
	}
	return nil
}

func (s *Server) autostartOptions() autostart.Options {
	if s.autostartOpts != nil {
		return *s.autostartOpts
	}
	return autostart.Options{}
}

func (s *Server) handleGetAutostart(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can view auto-start settings",
		})
		return
	}
	status, err := autostart.GetStatus(s.autostartOptions())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handlePostAutostart(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can modify auto-start settings",
		})
		return
	}
	var raw map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&raw); err != nil || raw == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": `Request body must include a boolean "enabled" field`,
		})
		return
	}
	enabledRaw, ok := raw["enabled"]
	if !ok {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": `Request body must include a boolean "enabled" field`,
		})
		return
	}
	var enable bool
	if err := json.Unmarshal(enabledRaw, &enable); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": `Request body must include a boolean "enabled" field`,
		})
		return
	}

	var (
		res autostart.Status
		err error
	)
	if enable {
		res, err = autostart.Enable(s.autostartOptions())
	} else {
		res, err = autostart.Disable(s.autostartOptions())
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	methodStr := ""
	if res.Method != nil {
		methodStr = *res.Method
	}
	actionWord := "Disabled"
	if enable {
		actionWord = "Enabled"
	}
	s.sec.LogAudit(
		"autostart_updated",
		clientIP(r),
		fmt.Sprintf("%s launch at startup (%s/%s)", actionWord, res.Platform, methodStr),
	)
	if s.onAutostartChange != nil {
		s.onAutostartChange(res.Enabled)
	}

	out := map[string]any{
		"success":   true,
		"enabled":   res.Enabled,
		"supported": res.Supported,
		"platform":  res.Platform,
		"method":    res.Method,
		"path":      res.Path,
	}
	if res.Removed != nil {
		out["removed"] = *res.Removed
	}
	if len(res.Paths) > 0 {
		out["paths"] = res.Paths
	}
	if res.Label != "" {
		out["label"] = res.Label
	}
	if res.SystemdEnabled != nil {
		out["systemdEnabled"] = *res.SystemdEnabled
	}
	if res.Details != nil {
		out["details"] = res.Details
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleDiagnostics(w http.ResponseWriter, r *http.Request) {
	info := s.currentNetInfo()
	isHost := isLoopbackRequest(r) && r.URL.Query().Get("simulatePeer") != "1"
	off := s.sec.OfficeStatus()
	rs := s.state.RoomSettings()
	rt := s.activeRuntimePorts()

	s.runtimeMu.RLock()
	fp := s.tlsFingerprint
	validTo := s.tlsValidTo
	tlsStatus := s.tlsStatus
	tlsErrMsg := s.tlsErrMsg
	s.runtimeMu.RUnlock()

	if tlsStatus == "" {
		if rt.HTTPSEnabled {
			tlsStatus = "ready"
		} else {
			tlsStatus = "disabled"
		}
	}

	var fpOut any = nil
	if fp != "" && rt.HTTPSEnabled {
		fpOut = fp
	}
	var validToOut any = nil
	if validTo != "" && rt.HTTPSEnabled {
		validToOut = validTo
	}
	var genOut any = nil
	if rt.HTTPSEnabled {
		genOut = "go-ecdsa-p256"
	}
	var errMsgOut any = nil
	if tlsErrMsg != "" {
		errMsgOut = tlsErrMsg
	}

	hostOS := "linux"
	if info.IsWindows {
		hostOS = "windows"
	} else if info.IsMac {
		hostOS = "macos"
	}

	interfaces := info.Interfaces
	if interfaces == nil {
		interfaces = []netinfo.InterfaceEntry{}
	}

	httpsPortInt := 0
	if rt.HTTPSPort != nil {
		httpsPortInt = *rt.HTTPSPort
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"timestamp": time.Now().UnixMilli(),
		"hostname":  info.Hostname,
		"platform":  runtimePlatform(),
		"os":        info.OSDisplay,
		"isHost":    isHost,
		"ports": map[string]any{
			"http":  rt.HTTPPort,
			"https": rt.HTTPSPort,
		},
		"tls": map[string]any{
			"enabled":        rt.HTTPSEnabled,
			"status":         tlsStatus,
			"generator":      genOut,
			"fallbackReason": nil,
			"errorCode":      nil,
			"errorMessage":   errMsgOut,
			"fingerprint256": fpOut,
			"validTo":        validToOut,
		},
		"primaryIp":  info.PrimaryIP,
		"interfaces": interfaces,
		"websocket": map[string]any{
			"activeClients": s.hub.ActiveClientCount(),
			"uniqueDevices": s.hub.ConnectedCount(),
			"maxClients":    100,
		},
		"officeSecurity": map[string]any{
			"enabled":         off.Enabled,
			"requireApproval": off.Enabled && off.RequireApproval,
		},
		"roomSettings": map[string]any{
			"maxParticipants": rs.MaxParticipants,
		},
		"firewall": map[string]any{
			"hostOs":   hostOS,
			"commands": buildFirewallCommands(rt.HTTPPort, httpsPortInt, isHost),
		},
		"hostClipboard": s.hostClipboardCapabilities(),
	})
}

func (s *Server) handleOpenFirewall(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can open firewall settings",
		})
		return
	}

	runner := s.openFirewall
	if runner == nil {
		runner = defaultOpenFirewall
	}
	supported, platform, err := runner()
	if err != nil {
		errMsg := "Failed to open firewall settings"
		if platform == "macos" {
			errMsg = "Failed to open macOS Firewall settings"
		} else if platform == "windows" {
			errMsg = "Failed to open Windows Defender Firewall"
		}
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":        false,
			"supported": supported,
			"platform":  platform,
			"error":     errMsg,
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"supported": supported,
		"platform":  platform,
	})
}

func defaultOpenFirewall() (supported bool, platform string, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	switch runtime.GOOS {
	case "darwin":
		err = exec.CommandContext(ctx, "open", "x-apple.systempreferences:com.apple.preference.security?Firewall").Run()
		return true, "macos", err
	case "windows":
		err = exec.CommandContext(ctx, "mmc.exe", "wf.msc").Run()
		return true, "windows", err
	case "linux":
		return false, "linux", nil
	default:
		return false, runtimePlatform(), nil
	}
}

type FirewallRuleStatus struct {
	Key      string `json:"key"`
	Name     string `json:"name"`
	Protocol string `json:"protocol"`
	Port     int    `json:"port"`
	Verified bool   `json:"verified"`
}

type ApplyFirewallResult struct {
	Supported bool                 `json:"supported"`
	Platform  string               `json:"platform"`
	Applied   bool                 `json:"applied"`
	Verified  bool                 `json:"verified"`
	Canceled  bool                 `json:"canceled,omitempty"`
	Code      string               `json:"code,omitempty"`
	Rules     []FirewallRuleStatus `json:"rules"`
}

func buildWindowsFirewallRules(httpPort, httpsPort int) []FirewallRuleStatus {
	safeHTTP := httpPort
	if safeHTTP <= 0 || safeHTTP > 65535 {
		safeHTTP = netinfo.DefaultHTTPPort
	}
	rules := []FirewallRuleStatus{
		{
			Key:      "http",
			Name:     fmt.Sprintf("AirBridge HTTP (%d)", safeHTTP),
			Protocol: "TCP",
			Port:     safeHTTP,
			Verified: false,
		},
	}
	if httpsPort > 0 && httpsPort <= 65535 {
		rules = append(rules, FirewallRuleStatus{
			Key:      "https",
			Name:     fmt.Sprintf("AirBridge HTTPS (%d)", httpsPort),
			Protocol: "TCP",
			Port:     httpsPort,
			Verified: false,
		})
	}
	rules = append(rules, FirewallRuleStatus{
		Key:      "mdns",
		Name:     "AirBridge mDNS (5353)",
		Protocol: "UDP",
		Port:     5353,
		Verified: false,
	})
	return rules
}

func buildWindowsElevatedNetshArgs(rules []FirewallRuleStatus) []string {
	parts := make([]string, 0, len(rules))
	for _, rule := range rules {
		parts = append(parts, fmt.Sprintf(
			`(netsh advfirewall firewall delete rule name="%s" >nul 2>&1 || ver >nul) && netsh advfirewall firewall add rule name="%s" dir=in action=allow protocol=%s localport=%d`,
			rule.Name, rule.Name, rule.Protocol, rule.Port,
		))
	}
	joined := strings.Join(parts, " && ")
	psCmd := fmt.Sprintf("$p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', '%s' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode", joined)
	return []string{"-NoProfile", "-NonInteractive", "-Command", psCmd}
}

func isWindowsUACCancelError(err error, output string) bool {
	combined := strings.ToLower(output)
	if err != nil {
		combined += " " + strings.ToLower(err.Error())
	}
	return strings.Contains(combined, "canceled by the user") ||
		strings.Contains(combined, "cancelled by the user") ||
		strings.Contains(combined, "1223") ||
		strings.Contains(combined, "error_cancelled")
}

func (s *Server) handleApplyFirewallRule(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Only the host machine can apply firewall rules",
		})
		return
	}

	rt := s.activeRuntimePorts()
	httpPort := rt.HTTPPort
	if httpPort <= 0 || httpPort > 65535 {
		httpPort = netinfo.DefaultHTTPPort
	}
	httpsPort := 0
	if rt.HTTPSPort != nil && *rt.HTTPSPort > 0 && *rt.HTTPSPort <= 65535 {
		httpsPort = *rt.HTTPSPort
	}

	runner := s.applyFirewallRule
	if runner == nil {
		runner = defaultApplyFirewallRule
	}

	res, err := runner(r.Context(), httpPort, httpsPort)
	if res.Rules == nil {
		res.Rules = []FirewallRuleStatus{}
	}

	if res.Canceled {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"ok":        false,
			"supported": res.Supported,
			"platform":  res.Platform,
			"applied":   false,
			"verified":  false,
			"canceled":  true,
			"code":      "UAC_CANCELED",
			"error":     "Administrator permission was canceled. You can retry or run the commands below manually.",
			"rules":     res.Rules,
		})
		return
	}

	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || res.Code == "TIMEOUT" {
			writeJSON(w, http.StatusGatewayTimeout, map[string]any{
				"ok":        false,
				"supported": res.Supported,
				"platform":  res.Platform,
				"applied":   false,
				"verified":  false,
				"code":      "TIMEOUT",
				"error":     "Timed out waiting for Windows Firewall rule update. You can retry or run the commands below manually.",
				"rules":     res.Rules,
			})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":        false,
			"supported": res.Supported,
			"platform":  res.Platform,
			"applied":   false,
			"verified":  false,
			"code":      "APPLY_FAILED",
			"error":     "Failed to apply Windows Defender Firewall rules",
			"rules":     res.Rules,
		})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"supported": res.Supported,
		"platform":  res.Platform,
		"applied":   res.Applied,
		"verified":  res.Verified,
		"rules":     res.Rules,
	})
}

func defaultApplyFirewallRule(parentCtx context.Context, httpPort, httpsPort int) (ApplyFirewallResult, error) {
	switch runtime.GOOS {
	case "darwin":
		return ApplyFirewallResult{
			Supported: false,
			Platform:  "macos",
			Applied:   false,
			Verified:  false,
			Rules:     []FirewallRuleStatus{},
		}, nil
	case "linux":
		return ApplyFirewallResult{
			Supported: false,
			Platform:  "linux",
			Applied:   false,
			Verified:  false,
			Rules:     []FirewallRuleStatus{},
		}, nil
	case "windows":
		rules := buildWindowsFirewallRules(httpPort, httpsPort)
		applyCtx, cancelApply := context.WithTimeout(parentCtx, 60*time.Second)
		defer cancelApply()

		applyCmd := exec.CommandContext(applyCtx, "powershell.exe", buildWindowsElevatedNetshArgs(rules)...)
		out, err := applyCmd.CombinedOutput()
		if err != nil {
			if isWindowsUACCancelError(err, string(out)) {
				return ApplyFirewallResult{
					Supported: true,
					Platform:  "windows",
					Applied:   false,
					Verified:  false,
					Canceled:  true,
					Code:      "UAC_CANCELED",
					Rules:     rules,
				}, err
			}
			if errors.Is(applyCtx.Err(), context.DeadlineExceeded) {
				return ApplyFirewallResult{
					Supported: true,
					Platform:  "windows",
					Applied:   false,
					Verified:  false,
					Code:      "TIMEOUT",
					Rules:     rules,
				}, context.DeadlineExceeded
			}
			return ApplyFirewallResult{
				Supported: true,
				Platform:  "windows",
				Applied:   false,
				Verified:  false,
				Code:      "APPLY_FAILED",
				Rules:     rules,
			}, err
		}

		allVerified := len(rules) > 0
		for i := range rules {
			verifyCtx, cancelVerify := context.WithTimeout(parentCtx, 10*time.Second)
			verifyCmd := exec.CommandContext(verifyCtx, "netsh", "advfirewall", "firewall", "show", "rule", "name="+rules[i].Name)
			vOut, vErr := verifyCmd.CombinedOutput()
			cancelVerify()
			vText := string(vOut)
			if vErr == nil && strings.Contains(vText, rules[i].Name) && !strings.Contains(strings.ToLower(vText), "no rules match") {
				rules[i].Verified = true
			} else {
				rules[i].Verified = false
				allVerified = false
			}
		}

		return ApplyFirewallResult{
			Supported: true,
			Platform:  "windows",
			Applied:   true,
			Verified:  allVerified,
			Rules:     rules,
		}, nil
	default:
		return ApplyFirewallResult{
			Supported: false,
			Platform:  runtimePlatform(),
			Applied:   false,
			Verified:  false,
			Rules:     []FirewallRuleStatus{},
		}, nil
	}
}

func buildFirewallCommands(httpPort, httpsPort int, includeHostPaths bool) map[string][]map[string]string {
	safeHTTP := httpPort
	if safeHTTP <= 0 || safeHTTP > 65535 {
		safeHTTP = netinfo.DefaultHTTPPort
	}
	safeHTTPS := 0
	if httpsPort > 0 && httpsPort <= 65535 {
		safeHTTPS = httpsPort
	}

	exePath := "$(which airbridge)"
	if includeHostPaths {
		if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
			if resolved, symErr := filepath.EvalSymlinks(exe); symErr == nil && resolved != "" {
				exePath = resolved
			} else {
				exePath = exe
			}
		}
	}

	lsofCmd := fmt.Sprintf("lsof -nP -iTCP:%d -sTCP:LISTEN", safeHTTP)
	if safeHTTPS > 0 {
		lsofCmd = fmt.Sprintf("lsof -nP -iTCP:%d,%d -sTCP:LISTEN", safeHTTP, safeHTTPS)
	}

	macos := []map[string]string{
		{
			"label":   "Allow AirBridge through macOS Application Firewall",
			"command": fmt.Sprintf(`sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add %q && sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp %q`, exePath, exePath),
		},
		{
			"label":   fmt.Sprintf("Verify AirBridge is listening on port %d", safeHTTP),
			"command": lsofCmd,
		},
		{
			"label":   "Verify mDNS (.local discovery) on UDP port 5353",
			"command": "lsof -nP -iUDP:5353",
		},
	}

	windows := []map[string]string{
		{
			"label":   fmt.Sprintf("Allow inbound HTTP port %d (PowerShell Admin)", safeHTTP),
			"command": fmt.Sprintf(`New-NetFirewallRule -DisplayName "AirBridge HTTP (%d)" -Direction Inbound -Protocol TCP -LocalPort %d -Action Allow`, safeHTTP, safeHTTP),
		},
	}
	if safeHTTPS > 0 {
		windows = append(windows, map[string]string{
			"label":   fmt.Sprintf("Allow inbound HTTPS port %d (PowerShell Admin)", safeHTTPS),
			"command": fmt.Sprintf(`New-NetFirewallRule -DisplayName "AirBridge HTTPS (%d)" -Direction Inbound -Protocol TCP -LocalPort %d -Action Allow`, safeHTTPS, safeHTTPS),
		})
	}
	windows = append(windows, map[string]string{
		"label":   "Allow inbound mDNS (.local discovery) UDP port 5353 (PowerShell Admin)",
		"command": `New-NetFirewallRule -DisplayName "AirBridge mDNS (5353)" -Direction Inbound -Protocol UDP -LocalPort 5353 -Action Allow`,
	})

	ufwLabel := fmt.Sprintf("Allow port %d and mDNS (5353/udp) with UFW", safeHTTP)
	ufwCmd := fmt.Sprintf(`sudo ufw allow %d/tcp comment "AirBridge HTTP" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`, safeHTTP)
	fwLabel := fmt.Sprintf("Allow port %d and mDNS (5353/udp) with firewalld", safeHTTP)
	fwCmd := fmt.Sprintf(`sudo firewall-cmd --add-port=%d/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`, safeHTTP)
	if safeHTTPS > 0 {
		ufwLabel = fmt.Sprintf("Allow ports %d, %d, and mDNS (5353/udp) with UFW", safeHTTP, safeHTTPS)
		ufwCmd = fmt.Sprintf(`sudo ufw allow %d/tcp comment "AirBridge HTTP" && sudo ufw allow %d/tcp comment "AirBridge HTTPS" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`, safeHTTP, safeHTTPS)
		fwLabel = fmt.Sprintf("Allow ports %d, %d, and mDNS (5353/udp) with firewalld", safeHTTP, safeHTTPS)
		fwCmd = fmt.Sprintf(`sudo firewall-cmd --add-port=%d/tcp --add-port=%d/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`, safeHTTP, safeHTTPS)
	}
	linux := []map[string]string{
		{"label": ufwLabel, "command": ufwCmd},
		{"label": fwLabel, "command": fwCmd},
	}

	return map[string][]map[string]string{
		"macos":   macos,
		"windows": windows,
		"linux":   linux,
	}
}

func parseJSONInt(raw json.RawMessage) (int, bool) {
	var n int
	if err := json.Unmarshal(raw, &n); err == nil {
		return n, true
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		parsed, err := strconv.Atoi(strings.TrimSpace(s))
		if err == nil {
			return parsed, true
		}
	}
	return 0, false
}

func parseStrictJSONInt(raw json.RawMessage) (int, bool) {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" || s == "true" || s == "false" || s == `""` {
		return 0, false
	}
	var f float64
	if err := json.Unmarshal(raw, &f); err == nil {
		if float64(int(f)) != f {
			return 0, false
		}
		return int(f), true
	}
	var str string
	if err := json.Unmarshal(raw, &str); err == nil {
		trimmed := strings.TrimSpace(str)
		if trimmed == "" {
			return 0, false
		}
		parsed, err := strconv.Atoi(trimmed)
		if err == nil {
			return parsed, true
		}
	}
	return 0, false
}

func parseStrictJSONInt64(raw json.RawMessage) (int64, bool) {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" || s == "true" || s == "false" || s == `""` {
		return 0, false
	}
	var i int64
	if err := json.Unmarshal(raw, &i); err == nil {
		return i, true
	}
	var f float64
	if err := json.Unmarshal(raw, &f); err == nil {
		if float64(int64(f)) != f {
			return 0, false
		}
		return int64(f), true
	}
	var str string
	if err := json.Unmarshal(raw, &str); err == nil {
		trimmed := strings.TrimSpace(str)
		if trimmed == "" {
			return 0, false
		}
		parsed, err := strconv.ParseInt(trimmed, 10, 64)
		if err == nil {
			return parsed, true
		}
	}
	return 0, false
}

func (s *Server) handleHostStage(w http.ResponseWriter, r *http.Request) {
	if !s.isVerifiedHostRequest(r) {
		writeJSON(w, http.StatusForbidden, map[string]string{
			"error": "Forbidden: local staging requires a verified host token",
		})
		return
	}
	if !requireJSONContentType(w, r) {
		return
	}
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Invalid JSON body"})
		return
	}
	store, release := s.acquireStore()
	defer release()
	policy := "auto_suffix"
	if s.state != nil {
		policy = state.NormalizeCollisionPolicy(s.state.RoomSettings().CollisionPolicy)
	}
	result, err := store.StageLocalPaths(body.Paths, policy)
	if err != nil {
		status := http.StatusBadRequest
		switch {
		case errors.Is(err, vault.ErrPathTraversal), errors.Is(err, vault.ErrRelativePath), errors.Is(err, vault.ErrVaultOverlap), errors.Is(err, vault.ErrHiddenPathForbidden), errors.Is(err, vault.ErrSymlinkForbidden):
			status = http.StatusForbidden
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":         true,
		"staged":          true,
		"files":           result.Files,
		"skippedFiles":    result.SkippedFiles,
		"skippedHidden":   result.SkippedHidden,
		"skippedSymlinks": result.SkippedSymlinks,
	})
}

func (s *Server) handleBattery(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"battery": readHostBattery()})
}

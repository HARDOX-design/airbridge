package maclaunch

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/netinfo"
)

// ServerInfo models the subset of GET /api/info needed to discover all active
// HTTP, HTTPS, localhost, and LAN origins for browser tab focusing.
type ServerInfo struct {
	PrimaryIP     string                   `json:"primaryIp"`
	AllIPs        []netinfo.InterfaceEntry `json:"allIps"`
	Port          int                      `json:"port"`
	HTTPSPort     *int                     `json:"httpsPort"`
	URL           string                   `json:"url"`
	HTTPSURL      string                   `json:"httpsUrl"`
	LocalHostname string                   `json:"localHostname"`
	Hostname      string                   `json:"hostname"`
}

// FetchServerInfo queries GET http://127.0.0.1:<httpPort>/api/info.
func FetchServerInfo(client *http.Client, httpPort int) (*ServerInfo, error) {
	if httpPort <= 0 {
		return nil, fmt.Errorf("invalid http port %d", httpPort)
	}
	if client == nil {
		client = &http.Client{Timeout: 1 * time.Second}
	}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/info", httpPort))
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("GET /api/info returned HTTP %d", resp.StatusCode)
	}
	var info ServerInfo
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return nil, fmt.Errorf("decode /api/info: %w", err)
	}
	return &info, nil
}

func normalizeOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

func formatHostOrigin(scheme, host string, port int) string {
	cleanHost := strings.TrimSpace(host)
	if cleanHost == "" || port <= 0 {
		return ""
	}
	if strings.Contains(cleanHost, ":") && !strings.HasPrefix(cleanHost, "[") {
		cleanHost = "[" + cleanHost + "]"
	}
	return fmt.Sprintf("%s://%s:%d", strings.ToLower(scheme), strings.ToLower(cleanHost), port)
}

// BuildCandidateOrigins constructs the deduplicated list of HTTP, HTTPS,
// localhost, 127.0.0.1, and LAN origins that may be open in a desktop browser.
func BuildCandidateOrigins(primaryURL string, info *ServerInfo, httpPort, httpsPort int, httpsEnabled bool) []string {
	effectiveHTTPPort := httpPort
	effectiveHTTPSPort := 0
	if httpsEnabled && httpsPort > 0 {
		effectiveHTTPSPort = httpsPort
	}
	if info != nil {
		if info.Port > 0 {
			effectiveHTTPPort = info.Port
		}
		if info.HTTPSPort != nil && *info.HTTPSPort > 0 {
			effectiveHTTPSPort = *info.HTTPSPort
		}
	}

	seen := make(map[string]struct{})
	origins := make([]string, 0, 12)
	add := func(raw string) {
		norm := normalizeOrigin(raw)
		if norm == "" {
			return
		}
		if _, ok := seen[norm]; ok {
			return
		}
		seen[norm] = struct{}{}
		origins = append(origins, norm)
	}

	add(primaryURL)
	if effectiveHTTPPort > 0 {
		add(formatHostOrigin("http", "localhost", effectiveHTTPPort))
		add(formatHostOrigin("http", "127.0.0.1", effectiveHTTPPort))
	}
	if effectiveHTTPSPort > 0 {
		add(formatHostOrigin("https", "localhost", effectiveHTTPSPort))
		add(formatHostOrigin("https", "127.0.0.1", effectiveHTTPSPort))
	}

	if info != nil {
		add(info.URL)
		add(info.HTTPSURL)
		hosts := make([]string, 0, len(info.AllIPs)+2)
		if strings.TrimSpace(info.PrimaryIP) != "" {
			hosts = append(hosts, info.PrimaryIP)
		}
		for _, iface := range info.AllIPs {
			if strings.TrimSpace(iface.Address) != "" {
				hosts = append(hosts, iface.Address)
			}
		}
		if strings.TrimSpace(info.LocalHostname) != "" {
			hosts = append(hosts, info.LocalHostname)
		}
		for _, h := range hosts {
			if effectiveHTTPPort > 0 {
				add(formatHostOrigin("http", h, effectiveHTTPPort))
			}
			if effectiveHTTPSPort > 0 {
				add(formatHostOrigin("https", h, effectiveHTTPSPort))
			}
		}
	}

	return origins
}

// DiscoverCandidateOrigins queries /api/info on the port in rawURL (when
// reachable) and returns all candidate HTTP, HTTPS, localhost, and LAN origins.
func DiscoverCandidateOrigins(rawURL string) []string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil
	}
	port := 0
	if p := u.Port(); p != "" {
		if parsed, convErr := strconv.Atoi(p); convErr == nil && parsed > 0 {
			port = parsed
		}
	}
	var info *ServerInfo
	if port > 0 && strings.EqualFold(u.Scheme, "http") {
		client := &http.Client{Timeout: 500 * time.Millisecond}
		info, _ = FetchServerInfo(client, port)
	}
	return BuildCandidateOrigins(rawURL, info, port, 0, false)
}

const chromiumFocusAppleScript = `on run argv
  set appName to item 1 of argv
  set originList to items 2 thru -1 of argv
  try
    tell application appName
      repeat with w in windows
        set tabCount to count of tabs of w
        repeat with tIdx from 1 to tabCount
          set tabURL to URL of tab tIdx of w
          repeat with orig in originList
            set baseOrigin to contents of orig
            if baseOrigin is not "" then
              if (tabURL is baseOrigin) or (tabURL starts with (baseOrigin & "/")) or (tabURL starts with (baseOrigin & "?")) or (tabURL starts with (baseOrigin & "#")) then
                set active tab index of w to tIdx
                set index of w to 1
                activate
                return "focused"
              end if
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end try
  return ""
end run`

const safariFocusAppleScript = `on run argv
  set originList to argv
  try
    tell application "Safari"
      repeat with w in windows
        repeat with t in tabs of w
          set tabURL to URL of t
          repeat with orig in originList
            set baseOrigin to contents of orig
            if baseOrigin is not "" then
              if (tabURL is baseOrigin) or (tabURL starts with (baseOrigin & "/")) or (tabURL starts with (baseOrigin & "?")) or (tabURL starts with (baseOrigin & "#")) then
                set current tab of w to t
                set index of w to 1
                activate
                return "focused"
              end if
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end try
  return ""
end run`

var chromiumBrowsers = []struct {
	Name    string
	AppPath string
}{
	{Name: "Google Chrome", AppPath: "/Applications/Google Chrome.app"},
	{Name: "Brave Browser", AppPath: "/Applications/Brave Browser.app"},
	{Name: "Microsoft Edge", AppPath: "/Applications/Microsoft Edge.app"},
}

// FocusOrOpenBrowser focuses an existing Chrome, Brave, Edge, or Safari tab
// matching any candidate origin, or opens a visible AirBridge window using
// `open -n -a` with an isolated Chromium profile (falling back to `open`).
func FocusOrOpenBrowser(opts Options, primaryURL string, candidateOrigins []string) error {
	opts = resolveDefaults(opts)
	origins := make([]string, 0, len(candidateOrigins)+1)
	seen := make(map[string]struct{})
	addOrigin := func(raw string) {
		norm := normalizeOrigin(raw)
		if norm == "" {
			return
		}
		if _, ok := seen[norm]; ok {
			return
		}
		seen[norm] = struct{}{}
		origins = append(origins, norm)
	}
	addOrigin(primaryURL)
	for _, orig := range candidateOrigins {
		addOrigin(orig)
	}

	if len(origins) > 0 {
		for _, browser := range chromiumBrowsers {
			if _, err := opts.runCmd("pgrep", "-f", browser.Name+".app/Contents/MacOS/"); err != nil {
				continue
			}
			osaArgs := make([]string, 0, 2+1+len(origins))
			osaArgs = append(osaArgs, "-e", chromiumFocusAppleScript, browser.Name)
			osaArgs = append(osaArgs, origins...)
			if out, err := opts.runCmd("osascript", osaArgs...); err == nil && strings.TrimSpace(out) == "focused" {
				return nil
			}
		}

		if _, err := opts.runCmd("pgrep", "-f", "Safari.app/Contents/MacOS/Safari"); err == nil {
			osaArgs := make([]string, 0, 2+len(origins))
			osaArgs = append(osaArgs, "-e", safariFocusAppleScript)
			osaArgs = append(osaArgs, origins...)
			if out, err := opts.runCmd("osascript", osaArgs...); err == nil && strings.TrimSpace(out) == "focused" {
				return nil
			}
		}
	}

	chromeProfile := filepath.Join(opts.HomeDir, "Library", "Application Support", "AirBridge", "chrome-profile")
	_ = os.MkdirAll(chromeProfile, 0o755)

	for _, browser := range chromiumBrowsers {
		if opts.fileExists(browser.AppPath) {
			_, err := opts.runCmd(
				"open", "-n", "-a", browser.AppPath,
				"--args",
				"--user-data-dir="+chromeProfile,
				"--app="+primaryURL,
				"--window-size=1150,820",
			)
			return err
		}
	}

	_, err := opts.runCmd("open", primaryURL)
	return err
}

// FocusOrOpenScript returns a bash script (expecting the primary URL as $1 and
// optional additional candidate origins as $2..$N) that focuses an existing
// Chrome, Brave, Edge, or Safari tab matching any candidate origin, or opens a
// visible AirBridge window via `open -n -a` with an isolated Chromium profile.
func FocusOrOpenScript() string {
	return `URL="${1:-}"
if [ -z "$URL" ]; then
  exit 1
fi

ORIGINS=("$@")
if [[ "$URL" == http://localhost:* ]]; then
  ALT="http://127.0.0.1:${URL#http://localhost:}"
  FOUND_ALT=0
  for existing in "${ORIGINS[@]}"; do
    if [ "$existing" = "$ALT" ]; then
      FOUND_ALT=1
      break
    fi
  done
  if [ "$FOUND_ALT" -eq 0 ]; then
    ORIGINS+=("$ALT")
  fi
fi

focus_chromium_browser() {
  local app_name="$1"
  shift
  pgrep -f "${app_name}.app/Contents/MacOS/" >/dev/null 2>&1 || return 1
  local result
  result="$(osascript - "$app_name" "$@" <<'APPLESCRIPT' 2>/dev/null || true
` + chromiumFocusAppleScript + `
APPLESCRIPT
)"
  [ "$result" = "focused" ]
}

focus_safari_browser() {
  pgrep -f "Safari.app/Contents/MacOS/Safari" >/dev/null 2>&1 || return 1
  local result
  result="$(osascript - "$@" <<'APPLESCRIPT' 2>/dev/null || true
` + safariFocusAppleScript + `
APPLESCRIPT
)"
  [ "$result" = "focused" ]
}

if focus_chromium_browser "Google Chrome" "${ORIGINS[@]}" \
  || focus_chromium_browser "Brave Browser" "${ORIGINS[@]}" \
  || focus_chromium_browser "Microsoft Edge" "${ORIGINS[@]}" \
  || focus_safari_browser "${ORIGINS[@]}"; then
  exit 0
fi

CHROME_PROFILE="$HOME/Library/Application Support/AirBridge/chrome-profile"
mkdir -p "$CHROME_PROFILE"
if [ -d "/Applications/Google Chrome.app" ]; then
  open -n -a "/Applications/Google Chrome.app" --args --user-data-dir="$CHROME_PROFILE" --app="$URL" --window-size=1150,820
elif [ -d "/Applications/Brave Browser.app" ]; then
  open -n -a "/Applications/Brave Browser.app" --args --user-data-dir="$CHROME_PROFILE" --app="$URL" --window-size=1150,820
elif [ -d "/Applications/Microsoft Edge.app" ]; then
  open -n -a "/Applications/Microsoft Edge.app" --args --user-data-dir="$CHROME_PROFILE" --app="$URL" --window-size=1150,820
else
  open "$URL"
fi
`
}

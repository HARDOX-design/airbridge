package netinfo

import (
	"cmp"
	"fmt"
	"net"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
)

const (
	MinPort                          = 1024
	MaxPort                          = 65535
	MaxInterfacePatterns             = 64
	MaxPatternLength                 = 64
	MaxTransferRateLimitBytesPerSec  = int64(10 * 1024 * 1024 * 1024) // 10 GiB/s
	DefaultHTTPPort                  = 5050
	DefaultHTTPSPort                 = 5443
	DefaultInterfaceFilterMode       = "none"
	DefaultTransferRateLimitBytesSec = int64(0)
)

var (
	reAllowedPattern = regexp.MustCompile(`^[a-zA-Z0-9.*:_\-\s]+$`)
	reAlphaNum       = regexp.MustCompile(`[a-zA-Z0-9]`)
	reVpnIface       = regexp.MustCompile(`(?i)(^utun\d*$|^tun\d*$|^tap\d*$|^wg\d*$|tailscale|zerotier|wireguard|openvpn|nordlynx|mullvad|cloudflare|anyconnect|cisco|vpn|^ppp\d*$)`)
	reVirtualIface   = regexp.MustCompile(`(?i)vethernet|virtual|vmnet|wsl|docker|loopback|awdl|llw|anpi|^gif|^stf`)
	reWifiIface      = regexp.MustCompile(`(?i)^(en0|wl|wi-fi|wireless)`)
	reEthernetIface  = regexp.MustCompile(`(?i)^(en\d+|eth|ethernet|local area connection|usb|rndis)`)
	reHotspotSubnet  = regexp.MustCompile(`^(172\.20\.10\.|192\.168\.43\.|192\.168\.42\.|192\.168\.137\.)`)
	rePrivateLanAddr = regexp.MustCompile(`^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)`)
)

// NetworkSettings mirrors Node.js server/lib/networkSettings.js persisted settings.
type NetworkSettings struct {
	HTTPPort                     int      `json:"httpPort"`
	HTTPSEnabled                 bool     `json:"httpsEnabled"`
	HTTPSPort                    int      `json:"httpsPort"`
	InterfaceFilterMode          string   `json:"interfaceFilterMode"`
	InterfacePatterns            []string `json:"interfacePatterns"`
	TransferRateLimitBytesPerSec int64    `json:"transferRateLimitBytesPerSec"`
}

// RuntimePorts describes the currently bound HTTP/HTTPS listener ports.
type RuntimePorts struct {
	HTTPPort     int  `json:"httpPort"`
	HTTPSPort    *int `json:"httpsPort"`
	HTTPSEnabled bool `json:"httpsEnabled"`
}

// InterfaceEntry mirrors Node.js allIps / diagnostics interfaces items.
type InterfaceEntry struct {
	Interface  string `json:"interface"`
	Address    string `json:"address"`
	IsWifi     bool   `json:"isWifi"`
	IsEthernet bool   `json:"isEthernet"`
	IsHotspot  bool   `json:"isHotspot"`
	IsVirtual  bool   `json:"isVirtual"`
	IsVpn      bool   `json:"isVpn"`
	Ignored    bool   `json:"ignored"`
	IsPrimary  bool   `json:"isPrimary,omitempty"`
}

// RawInterfaceAddr represents a single IPv4 address bound to a named OS interface.
type RawInterfaceAddr struct {
	Name     string
	Address  string
	Internal bool
}

type Info struct {
	PrimaryIP     string
	AllIPs        []string
	Interfaces    []InterfaceEntry
	AllIgnored    bool
	Hostname      string
	LocalHostname string
	OSDisplay     string
	IsWindows     bool
	IsMac         bool
	IsLinux       bool
}

func DefaultNetworkSettings() NetworkSettings {
	return NetworkSettings{
		HTTPPort:                     DefaultHTTPPort,
		HTTPSEnabled:                 true,
		HTTPSPort:                    DefaultHTTPSPort,
		InterfaceFilterMode:          DefaultInterfaceFilterMode,
		InterfacePatterns:            []string{},
		TransferRateLimitBytesPerSec: DefaultTransferRateLimitBytesSec,
	}
}

func IsValidPort(port int) bool {
	return port >= MinPort && port <= MaxPort
}

func IsValidTransferRateLimit(rate int64) bool {
	return rate >= 0 && rate <= MaxTransferRateLimitBytesPerSec
}

func IsValidInterfaceFilterMode(mode string) bool {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "none", "allowlist", "blocklist":
		return true
	default:
		return false
	}
}

func IsValidInterfacePattern(pattern string) bool {
	trimmed := strings.TrimSpace(pattern)
	if trimmed == "" || len(trimmed) > MaxPatternLength {
		return false
	}
	if !reAllowedPattern.MatchString(trimmed) {
		return false
	}
	if !reAlphaNum.MatchString(trimmed) {
		return false
	}
	if strings.Contains(trimmed, "**") {
		return false
	}
	return true
}

// MatchWildcard performs linear-time case-insensitive '*' wildcard matching.
func MatchWildcard(text, pattern string) bool {
	s := strings.ToLower(text)
	p := strings.ToLower(strings.TrimSpace(pattern))
	if p == "" {
		return false
	}
	si, pi := 0, 0
	starIdx, matchIdx := -1, 0
	for si < len(s) {
		if pi < len(p) && p[pi] == s[si] {
			si++
			pi++
		} else if pi < len(p) && p[pi] == '*' {
			starIdx = pi
			matchIdx = si
			pi++
		} else if starIdx != -1 {
			pi = starIdx + 1
			matchIdx++
			si = matchIdx
		} else {
			return false
		}
	}
	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}

func matchesAnyInterfacePattern(entry InterfaceEntry, patterns []string) bool {
	if len(patterns) == 0 {
		return false
	}
	for _, raw := range patterns {
		p := strings.TrimSpace(raw)
		if p == "" {
			continue
		}
		if MatchWildcard(entry.Address, p) || MatchWildcard(entry.Interface, p) {
			return true
		}
	}
	return false
}

func NormalizeNetworkSettings(raw NetworkSettings) NetworkSettings {
	def := DefaultNetworkSettings()
	httpPort := def.HTTPPort
	if IsValidPort(raw.HTTPPort) {
		httpPort = raw.HTTPPort
	}
	httpsPort := def.HTTPSPort
	if IsValidPort(raw.HTTPSPort) {
		httpsPort = raw.HTTPSPort
	}
	if httpsPort == httpPort {
		if httpPort == DefaultHTTPSPort {
			httpsPort = 5444
		} else {
			httpsPort = DefaultHTTPSPort
		}
	}

	mode := strings.ToLower(strings.TrimSpace(raw.InterfaceFilterMode))
	if !IsValidInterfaceFilterMode(mode) {
		mode = def.InterfaceFilterMode
	}

	patterns := make([]string, 0, len(raw.InterfacePatterns))
	seen := make(map[string]struct{}, len(raw.InterfacePatterns))
	for _, item := range raw.InterfacePatterns {
		if len(patterns) >= MaxInterfacePatterns {
			break
		}
		if !IsValidInterfacePattern(item) {
			continue
		}
		clean := strings.TrimSpace(item)
		key := strings.ToLower(clean)
		if _, ok := seen[key]; !ok {
			seen[key] = struct{}{}
			patterns = append(patterns, clean)
		}
	}

	rate := def.TransferRateLimitBytesPerSec
	if IsValidTransferRateLimit(raw.TransferRateLimitBytesPerSec) {
		rate = raw.TransferRateLimitBytesPerSec
	}

	return NetworkSettings{
		HTTPPort:                     httpPort,
		HTTPSEnabled:                 raw.HTTPSEnabled,
		HTTPSPort:                    httpsPort,
		InterfaceFilterMode:          mode,
		InterfacePatterns:            patterns,
		TransferRateLimitBytesPerSec: rate,
	}
}

// NetworkSettingsPatch represents optional fields submitted to POST /api/network-settings.
type NetworkSettingsPatch struct {
	HTTPPort                     *int
	HTTPSEnabled                 *bool
	HTTPSPort                    *int
	InterfaceFilterMode          *string
	InterfacePatterns            *[]string
	TransferRateLimitBytesPerSec *int64
}

func ValidateNetworkSettingsPatch(patch NetworkSettingsPatch, current NetworkSettings) (NetworkSettings, error) {
	base := NormalizeNetworkSettings(current)
	next := NetworkSettings{
		HTTPPort:                     base.HTTPPort,
		HTTPSEnabled:                 base.HTTPSEnabled,
		HTTPSPort:                    base.HTTPSPort,
		InterfaceFilterMode:          base.InterfaceFilterMode,
		InterfacePatterns:            append([]string{}, base.InterfacePatterns...),
		TransferRateLimitBytesPerSec: base.TransferRateLimitBytesPerSec,
	}

	if patch.HTTPPort != nil {
		if !IsValidPort(*patch.HTTPPort) {
			return NetworkSettings{}, fmt.Errorf("HTTP port must be an integer between %d and %d", MinPort, MaxPort)
		}
		next.HTTPPort = *patch.HTTPPort
	}
	if patch.HTTPSEnabled != nil {
		next.HTTPSEnabled = *patch.HTTPSEnabled
	}
	if patch.HTTPSPort != nil {
		if !IsValidPort(*patch.HTTPSPort) {
			return NetworkSettings{}, fmt.Errorf("HTTPS port must be an integer between %d and %d", MinPort, MaxPort)
		}
		next.HTTPSPort = *patch.HTTPSPort
	}
	if next.HTTPPort == next.HTTPSPort {
		return NetworkSettings{}, fmt.Errorf("HTTP port and HTTPS port must be different")
	}

	if patch.InterfaceFilterMode != nil {
		mode := strings.ToLower(strings.TrimSpace(*patch.InterfaceFilterMode))
		if !IsValidInterfaceFilterMode(mode) {
			return NetworkSettings{}, fmt.Errorf("interfaceFilterMode must be none, allowlist, or blocklist")
		}
		next.InterfaceFilterMode = mode
	}

	if patch.InterfacePatterns != nil {
		rawPatterns := *patch.InterfacePatterns
		if len(rawPatterns) > MaxInterfacePatterns {
			return NetworkSettings{}, fmt.Errorf("At most %d interface patterns are allowed", MaxInterfacePatterns)
		}
		deduped := make([]string, 0, len(rawPatterns))
		seen := make(map[string]struct{}, len(rawPatterns))
		for _, rawPattern := range rawPatterns {
			if !IsValidInterfacePattern(rawPattern) {
				trimmed := rawPattern
				if len(trimmed) > 32 {
					trimmed = trimmed[:32]
				}
				return NetworkSettings{}, fmt.Errorf(`Invalid interface pattern "%s". Use IP wildcards (e.g. 172.17.*) or interface names (e.g. docker0).`, trimmed)
			}
			clean := strings.TrimSpace(rawPattern)
			key := strings.ToLower(clean)
			if _, ok := seen[key]; !ok {
				seen[key] = struct{}{}
				deduped = append(deduped, clean)
			}
		}
		next.InterfacePatterns = deduped
	}

	if patch.TransferRateLimitBytesPerSec != nil {
		if !IsValidTransferRateLimit(*patch.TransferRateLimitBytesPerSec) {
			return NetworkSettings{}, fmt.Errorf("Transfer speed limit must be 0 (unlimited) or a positive integer in bytes per second")
		}
		next.TransferRateLimitBytesPerSec = *patch.TransferRateLimitBytesPerSec
	}

	return next, nil
}

func IsRestartRequired(saved NetworkSettings, active RuntimePorts) bool {
	norm := NormalizeNetworkSettings(saved)
	activeHTTP := active.HTTPPort
	activeHTTPSPort := 0
	if active.HTTPSPort != nil {
		activeHTTPSPort = *active.HTTPSPort
	}
	activeHTTPSEnabled := activeHTTPSPort > 0

	if activeHTTP > 0 && norm.HTTPPort != activeHTTP {
		return true
	}
	if norm.HTTPSEnabled != activeHTTPSEnabled {
		return true
	}
	if norm.HTTPSEnabled && norm.HTTPSPort != activeHTTPSPort {
		return true
	}
	return false
}

// StartupNetworkConfig holds resolved startup ports applying env overrides over persisted settings.
type StartupNetworkConfig struct {
	HTTPPort     int
	HTTPSEnabled bool
	HTTPSPort    int
}

func ResolveStartupNetworkConfig(getenv func(string) string, persisted NetworkSettings) StartupNetworkConfig {
	norm := NormalizeNetworkSettings(persisted)
	envHTTP := strings.TrimSpace(getenv("PORT"))
	envHTTPS := strings.TrimSpace(getenv("HTTPS_PORT"))
	envDisableHTTPS := strings.TrimSpace(getenv("DISABLE_HTTPS"))

	httpPort := norm.HTTPPort
	if envHTTP != "" {
		if parsed, err := strconv.Atoi(envHTTP); err == nil && parsed >= 0 && parsed <= MaxPort {
			httpPort = parsed
		}
	}

	httpsEnabled := norm.HTTPSEnabled
	if envDisableHTTPS != "" {
		httpsEnabled = envDisableHTTPS != "1"
	}

	httpsPort := norm.HTTPSPort
	if envHTTPS != "" {
		if parsed, err := strconv.Atoi(envHTTPS); err == nil && parsed >= 0 && parsed <= MaxPort {
			httpsPort = parsed
		}
	} else if envHTTP != "" && norm.HTTPSPort == httpPort {
		httpsPort = httpPort + 393
	}

	return StartupNetworkConfig{
		HTTPPort:     httpPort,
		HTTPSEnabled: httpsEnabled,
		HTTPSPort:    httpsPort,
	}
}

// EvaluateInterfaces classifies, scores, filters, and orders network interfaces matching Node.js.
func EvaluateInterfaces(raw []RawInterfaceAddr, settings NetworkSettings) (primaryIP string, entries []InterfaceEntry, allIgnored bool) {
	norm := NormalizeNetworkSettings(settings)
	mode := norm.InterfaceFilterMode
	patterns := norm.InterfacePatterns
	hasActiveFilter := (mode == "allowlist" || mode == "blocklist") && len(patterns) > 0

	type scoredEntry struct {
		entry InterfaceEntry
		score int
	}
	scored := make([]scoredEntry, 0, len(raw))

	for _, item := range raw {
		if item.Internal || item.Address == "" || strings.HasPrefix(item.Address, "169.254.") {
			continue
		}
		lowerName := strings.ToLower(item.Name)
		isVpn := reVpnIface.MatchString(lowerName)
		isVirtual := isVpn ||
			reVirtualIface.MatchString(lowerName) ||
			(strings.HasPrefix(lowerName, "bridge") && lowerName != "bridge100")

		isWifi := reWifiIface.MatchString(lowerName)
		isBridgeHotspot := lowerName == "bridge100"
		isHotspot := isBridgeHotspot || reHotspotSubnet.MatchString(item.Address)
		isEthernet := !isWifi && !isBridgeHotspot && reEthernetIface.MatchString(lowerName)
		isPrivateLan := rePrivateLanAddr.MatchString(item.Address)

		score := 0
		if !isVirtual {
			switch {
			case lowerName == "en0" || isWifi:
				score = 100
			case isHotspot:
				score = 90
			case isEthernet:
				score = 80
			case isPrivateLan:
				score = 60
			default:
				score = 40
			}
		}

		cand := InterfaceEntry{
			Interface:  item.Name,
			Address:    item.Address,
			IsWifi:     isWifi,
			IsEthernet: isEthernet,
			IsHotspot:  isHotspot,
			IsVirtual:  isVirtual,
			IsVpn:      isVpn,
			Ignored:    false,
		}
		if hasActiveFilter {
			matched := matchesAnyInterfacePattern(cand, patterns)
			if mode == "blocklist" {
				cand.Ignored = matched
			} else {
				cand.Ignored = !matched
			}
		}
		scored = append(scored, scoredEntry{entry: cand, score: score})
	}

	slices.SortStableFunc(scored, func(a, b scoredEntry) int {
		return cmp.Compare(b.score, a.score)
	})

	entries = make([]InterfaceEntry, len(scored))
	active := make([]InterfaceEntry, 0, len(scored))
	for i, s := range scored {
		entries[i] = s.entry
		if !s.entry.Ignored {
			active = append(active, s.entry)
		}
	}

	allIgnored = len(entries) > 0 && len(active) == 0

	pickPreferred := func(list []InterfaceEntry) string {
		for _, e := range list {
			if !e.IsVirtual {
				return e.Address
			}
		}
		if len(list) > 0 {
			return list[0].Address
		}
		return ""
	}

	if len(active) > 0 {
		primaryIP = pickPreferred(active)
	} else {
		primaryIP = pickPreferred(entries)
	}
	if primaryIP == "" {
		primaryIP = "127.0.0.1"
	}

	for i := range entries {
		entries[i].IsPrimary = entries[i].Address == primaryIP
	}
	return primaryIP, entries, allIgnored
}

// Detect returns local LAN IPv4 addresses and sanitized host metadata using default network settings.
func Detect() Info {
	return DetectWithSettings(DefaultNetworkSettings())
}

// DetectWithSettings inspects OS interfaces and evaluates them against settings.
func DetectWithSettings(settings NetworkSettings) Info {
	raw := collectSystemInterfaces()
	primary, entries, allIgnored := EvaluateInterfaces(raw, settings)

	allIPs := make([]string, 0, len(entries))
	seen := make(map[string]struct{}, len(entries))
	for _, e := range entries {
		if e.Ignored && !allIgnored {
			continue
		}
		if _, ok := seen[e.Address]; !ok {
			seen[e.Address] = struct{}{}
			allIPs = append(allIPs, e.Address)
		}
	}

	rawHost, _ := os.Hostname()
	host := sanitizeHostname(rawHost)
	localHost := host
	if !strings.HasSuffix(strings.ToLower(localHost), ".local") {
		localHost = localHost + ".local"
	}

	isWin := runtime.GOOS == "windows"
	isMac := runtime.GOOS == "darwin"
	isLinux := runtime.GOOS == "linux"
	osDisplay := "macOS"
	if isWin {
		osDisplay = "Windows"
	} else if isLinux {
		osDisplay = "Linux"
	}

	return Info{
		PrimaryIP:     primary,
		AllIPs:        allIPs,
		Interfaces:    entries,
		AllIgnored:    allIgnored,
		Hostname:      host,
		LocalHostname: localHost,
		OSDisplay:     osDisplay,
		IsWindows:     isWin,
		IsMac:         isMac,
		IsLinux:       isLinux,
	}
}

func collectSystemInterfaces() []RawInterfaceAddr {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []RawInterfaceAddr
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		internal := iface.Flags&net.FlagLoopback != 0
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ip := extractIPv4(addr)
			if ip == nil {
				continue
			}
			isInternal := internal || ip.IsLoopback()
			if ip.IsLinkLocalUnicast() {
				continue
			}
			out = append(out, RawInterfaceAddr{
				Name:     iface.Name,
				Address:  ip.String(),
				Internal: isInternal,
			})
		}
	}
	return out
}

func extractIPv4(addr net.Addr) net.IP {
	switch v := addr.(type) {
	case *net.IPNet:
		return v.IP.To4()
	case *net.IPAddr:
		return v.IP.To4()
	default:
		return nil
	}
}

func sanitizeHostname(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "airbridge-host"
	}
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '.' {
			b.WriteRune(r)
		}
	}
	out := strings.Trim(b.String(), ".-")
	if out == "" {
		return "airbridge-host"
	}
	if len(out) > 63 {
		out = out[:63]
	}
	return out
}

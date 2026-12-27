package netinfo

import (
	"testing"
)

func TestMatchWildcardAndPatterns(t *testing.T) {
	if !MatchWildcard("172.17.0.1", "172.17.*") {
		t.Fatal("expected wildcard match for 172.17.*")
	}
	if !MatchWildcard("Docker0", "docker*") {
		t.Fatal("expected case-insensitive wildcard match")
	}
	if MatchWildcard("192.168.1.10", "10.*") {
		t.Fatal("unexpected match for 10.*")
	}
	if !IsValidInterfacePattern("172.17.*") || !IsValidInterfacePattern("docker0") {
		t.Fatal("expected valid interface patterns")
	}
	for _, bad := range []string{"", "   ", "***", "...", "172.**", "eth0;rm -rf /"} {
		if IsValidInterfacePattern(bad) {
			t.Fatalf("expected pattern %q to be rejected", bad)
		}
	}
}

func TestValidateNetworkSettingsPatch(t *testing.T) {
	cur := DefaultNetworkSettings()

	badPort := 80
	if _, err := ValidateNetworkSettingsPatch(NetworkSettingsPatch{HTTPPort: &badPort}, cur); err == nil {
		t.Fatal("expected port < 1024 to be rejected")
	}

	samePort := 5443
	if _, err := ValidateNetworkSettingsPatch(NetworkSettingsPatch{HTTPPort: &samePort}, cur); err == nil {
		t.Fatal("expected HTTPPort == HTTPSPort to be rejected")
	}

	badMode := "invalid"
	if _, err := ValidateNetworkSettingsPatch(NetworkSettingsPatch{InterfaceFilterMode: &badMode}, cur); err == nil {
		t.Fatal("expected invalid interfaceFilterMode to be rejected")
	}

	negRate := int64(-1)
	if _, err := ValidateNetworkSettingsPatch(NetworkSettingsPatch{TransferRateLimitBytesPerSec: &negRate}, cur); err == nil {
		t.Fatal("expected negative rate limit to be rejected")
	}

	httpPort := 5060
	httpsPort := 5450
	httpsEnabled := false
	mode := "blocklist"
	patterns := []string{"docker*", "DOCKER*", "172.17.*"}
	rate := int64(2 * 1024 * 1024)
	next, err := ValidateNetworkSettingsPatch(NetworkSettingsPatch{
		HTTPPort:                     &httpPort,
		HTTPSEnabled:                 &httpsEnabled,
		HTTPSPort:                    &httpsPort,
		InterfaceFilterMode:          &mode,
		InterfacePatterns:            &patterns,
		TransferRateLimitBytesPerSec: &rate,
	}, cur)
	if err != nil {
		t.Fatalf("unexpected validation error: %v", err)
	}
	if next.HTTPPort != 5060 || next.HTTPSPort != 5450 || next.HTTPSEnabled {
		t.Fatalf("unexpected ports: %+v", next)
	}
	if len(next.InterfacePatterns) != 2 {
		t.Fatalf("expected case-insensitive deduped patterns, got %v", next.InterfacePatterns)
	}
	if next.TransferRateLimitBytesPerSec != rate {
		t.Fatalf("expected rate %d, got %d", rate, next.TransferRateLimitBytesPerSec)
	}
}

func TestEvaluateInterfacesClassificationAndFiltering(t *testing.T) {
	raw := []RawInterfaceAddr{
		{Name: "lo0", Address: "127.0.0.1", Internal: true},
		{Name: "en0", Address: "192.168.1.25"},
		{Name: "eth0", Address: "192.168.1.50"},
		{Name: "utun3", Address: "100.64.0.1"},
		{Name: "docker0", Address: "172.17.0.1"},
		{Name: "en1", Address: "169.254.1.2"}, // link-local skipped
	}

	primary, entries, allIgnored := EvaluateInterfaces(raw, DefaultNetworkSettings())
	if primary != "192.168.1.25" || allIgnored {
		t.Fatalf("expected primary 192.168.1.25 (not allIgnored), got %s (allIgnored=%v)", primary, allIgnored)
	}
	if len(entries) != 4 {
		t.Fatalf("expected 4 non-loopback non-link-local entries, got %d", len(entries))
	}
	byName := make(map[string]InterfaceEntry)
	for _, e := range entries {
		byName[e.Interface] = e
	}
	if !byName["en0"].IsWifi || !byName["en0"].IsPrimary {
		t.Fatalf("expected en0 to be wifi & primary: %+v", byName["en0"])
	}
	if !byName["eth0"].IsEthernet {
		t.Fatalf("expected eth0 to be ethernet: %+v", byName["eth0"])
	}
	if !byName["utun3"].IsVpn || !byName["utun3"].IsVirtual {
		t.Fatalf("expected utun3 to be vpn & virtual: %+v", byName["utun3"])
	}
	if !byName["docker0"].IsVirtual || byName["docker0"].IsVpn {
		t.Fatalf("expected docker0 to be virtual non-vpn: %+v", byName["docker0"])
	}

	// Blocklist en0 -> eth0 becomes primary.
	ns := DefaultNetworkSettings()
	ns.InterfaceFilterMode = "blocklist"
	ns.InterfacePatterns = []string{"en0", "utun*"}
	primary2, entries2, allIgnored2 := EvaluateInterfaces(raw, ns)
	if primary2 != "192.168.1.50" || allIgnored2 {
		t.Fatalf("expected eth0 192.168.1.50 after blocklisting en0, got %s (allIgnored=%v)", primary2, allIgnored2)
	}
	for _, e := range entries2 {
		if e.Interface == "en0" && !e.Ignored {
			t.Fatal("expected en0 to be marked ignored")
		}
	}

	// Allowlist nothing matching -> allIgnored=true, primaryIp still falls back safely.
	ns.InterfaceFilterMode = "allowlist"
	ns.InterfacePatterns = []string{"10.99.*"}
	primary3, _, allIgnored3 := EvaluateInterfaces(raw, ns)
	if !allIgnored3 || primary3 != "192.168.1.25" {
		t.Fatalf("expected allIgnored=true with fallback primary 192.168.1.25, got %v / %s", allIgnored3, primary3)
	}
}

func TestIsRestartRequiredAndStartupConfig(t *testing.T) {
	saved := DefaultNetworkSettings()
	p5443 := 5443
	if IsRestartRequired(saved, RuntimePorts{HTTPPort: 5050, HTTPSPort: &p5443, HTTPSEnabled: true}) {
		t.Fatal("expected no restart required when ports match")
	}
	saved.HTTPPort = 5055
	if !IsRestartRequired(saved, RuntimePorts{HTTPPort: 5050, HTTPSPort: &p5443, HTTPSEnabled: true}) {
		t.Fatal("expected restart required when HTTP port changed")
	}

	env := map[string]string{"PORT": "5060", "DISABLE_HTTPS": "1"}
	resolved := ResolveStartupNetworkConfig(func(k string) string { return env[k] }, saved)
	if resolved.HTTPPort != 5060 || resolved.HTTPSEnabled {
		t.Fatalf("unexpected startup config: %+v", resolved)
	}
}

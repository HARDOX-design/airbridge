package config

import (
	"os"
	"path/filepath"
	"testing"
)

func envLookup(m map[string]string) func(string) string {
	return func(k string) string {
		return m[k]
	}
}

func TestLoadDefaultsUnix(t *testing.T) {
	home := t.TempDir()
	cfg := load("linux", envLookup(map[string]string{}), func() (string, error) {
		return home, nil
	})

	if cfg.Host != "0.0.0.0" {
		t.Fatalf("expected Host 0.0.0.0, got %q", cfg.Host)
	}
	if cfg.Port != 5050 {
		t.Fatalf("expected Port 5050, got %d", cfg.Port)
	}
	if cfg.HTTPSPort != 5443 {
		t.Fatalf("expected HTTPSPort 5443, got %d", cfg.HTTPSPort)
	}
	if cfg.DataDir != filepath.Join(home, ".airbridge") {
		t.Fatalf("expected DataDir %q, got %q", filepath.Join(home, ".airbridge"), cfg.DataDir)
	}
	if cfg.UploadsDir != filepath.Join(home, "Downloads", "AirBridge") {
		t.Fatalf("expected UploadsDir %q, got %q", filepath.Join(home, "Downloads", "AirBridge"), cfg.UploadsDir)
	}
	if !cfg.AutoOpen {
		t.Fatalf("expected AutoOpen true by default")
	}
}

func TestLoadWindowsDefaultDataDir(t *testing.T) {
	home := t.TempDir()
	localAppData := filepath.Join(t.TempDir(), "LocalAppData")

	cfg := load("windows", envLookup(map[string]string{
		"LOCALAPPDATA": localAppData,
	}), func() (string, error) {
		return home, nil
	})

	wantDataDir := filepath.Join(localAppData, "AirBridge", "data")
	if cfg.DataDir != wantDataDir {
		t.Fatalf("expected Windows DataDir %q, got %q", wantDataDir, cfg.DataDir)
	}
}

func TestLoadWindowsLegacyFallback(t *testing.T) {
	home := t.TempDir()
	localAppData := filepath.Join(t.TempDir(), "LocalAppData")

	legacyDir := filepath.Join(home, ".airbridge")
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "state.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := load("windows", envLookup(map[string]string{
		"LOCALAPPDATA": localAppData,
	}), func() (string, error) {
		return home, nil
	})

	if cfg.DataDir != legacyDir {
		t.Fatalf("expected Windows legacy fallback DataDir %q, got %q", legacyDir, cfg.DataDir)
	}

	// Once state.json exists in %LOCALAPPDATA%\AirBridge\data, prefer the Windows data directory.
	winDir := filepath.Join(localAppData, "AirBridge", "data")
	if err := os.MkdirAll(winDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(winDir, "state.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg2 := load("windows", envLookup(map[string]string{
		"LOCALAPPDATA": localAppData,
	}), func() (string, error) {
		return home, nil
	})

	if cfg2.DataDir != winDir {
		t.Fatalf("expected Windows DataDir %q when state.json exists there, got %q", winDir, cfg2.DataDir)
	}
}

func TestLoadWindowsConfigJSONDetection(t *testing.T) {
	home := t.TempDir()
	localAppData := filepath.Join(t.TempDir(), "LocalAppData")

	legacyDir := filepath.Join(home, ".airbridge")
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "config.json"), []byte(`{"officeSecurity":{"enabled":true}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := load("windows", envLookup(map[string]string{
		"LOCALAPPDATA": localAppData,
	}), func() (string, error) {
		return home, nil
	})
	if cfg.DataDir != legacyDir {
		t.Fatalf("expected Windows legacy fallback DataDir %q when config.json exists there, got %q", legacyDir, cfg.DataDir)
	}

	// Once config.json exists in %LOCALAPPDATA%\AirBridge\data, prefer the Windows data directory.
	winDir := filepath.Join(localAppData, "AirBridge", "data")
	if err := os.MkdirAll(winDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(winDir, "config.json"), []byte(`{"officeSecurity":{"enabled":true}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg2 := load("windows", envLookup(map[string]string{
		"LOCALAPPDATA": localAppData,
	}), func() (string, error) {
		return home, nil
	})
	if cfg2.DataDir != winDir {
		t.Fatalf("expected Windows DataDir %q when config.json exists there, got %q", winDir, cfg2.DataDir)
	}
}

func TestLoadConfigJSON(t *testing.T) {
	home := t.TempDir()
	localAppData := filepath.Join(t.TempDir(), "LocalAppData")
	winDir := filepath.Join(localAppData, "AirBridge", "data")
	if err := os.MkdirAll(winDir, 0o700); err != nil {
		t.Fatal(err)
	}

	customUploads := filepath.Join(home, "CustomUploads")
	// Include UTF-8 BOM to ensure PowerShell-written files parse cleanly.
	payload := append([]byte{0xEF, 0xBB, 0xBF}, []byte(`{
  "port": 6060,
  "httpsPort": 6443,
  "uploadsDir": "`+filepath.ToSlash(customUploads)+`",
  "autoOpen": false
}`)...)
	if err := os.WriteFile(filepath.Join(winDir, "config.json"), payload, 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := load("windows", envLookup(map[string]string{
		"LOCALAPPDATA": localAppData,
	}), func() (string, error) {
		return home, nil
	})

	if cfg.Port != 6060 {
		t.Fatalf("expected Port 6060 from config.json, got %d", cfg.Port)
	}
	if cfg.HTTPSPort != 6443 {
		t.Fatalf("expected HTTPSPort 6443 from config.json, got %d", cfg.HTTPSPort)
	}
	if cfg.UploadsDir != filepath.ToSlash(customUploads) {
		t.Fatalf("expected UploadsDir %q from config.json, got %q", filepath.ToSlash(customUploads), cfg.UploadsDir)
	}
	if cfg.AutoOpen {
		t.Fatalf("expected AutoOpen false from config.json")
	}
}

func TestLoadEnvOverridesConfigJSON(t *testing.T) {
	home := t.TempDir()
	dataDir := filepath.Join(t.TempDir(), "data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dataDir, "config.json"), []byte(`{
  "port": 6060,
  "httpsPort": 6443,
  "uploadsDir": "/from-config",
  "autoOpen": false
}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := load("linux", envLookup(map[string]string{
		"AIRBRIDGE_DATA_DIR":    dataDir,
		"PORT":                  "7070",
		"HTTPS_PORT":            "7443",
		"AIRBRIDGE_UPLOADS_DIR": "/from-env",
		"AUTO_OPEN":             "true",
	}), func() (string, error) {
		return home, nil
	})

	if cfg.DataDir != dataDir {
		t.Fatalf("expected DataDir %q, got %q", dataDir, cfg.DataDir)
	}
	if cfg.Port != 7070 {
		t.Fatalf("expected PORT env override 7070, got %d", cfg.Port)
	}
	if cfg.HTTPSPort != 7443 {
		t.Fatalf("expected HTTPS_PORT env override 7443, got %d", cfg.HTTPSPort)
	}
	if cfg.UploadsDir != "/from-env" {
		t.Fatalf("expected AIRBRIDGE_UPLOADS_DIR env override /from-env, got %q", cfg.UploadsDir)
	}
	if !cfg.AutoOpen {
		t.Fatalf("expected AUTO_OPEN=true env override to set AutoOpen=true")
	}

	// Verify AUTO_OPEN=false overrides autoOpen: true in config.json.
	if err := os.WriteFile(filepath.Join(dataDir, "config.json"), []byte(`{"autoOpen": true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgFalse := load("linux", envLookup(map[string]string{
		"AIRBRIDGE_DATA_DIR": dataDir,
		"AUTO_OPEN":          "false",
	}), func() (string, error) {
		return home, nil
	})
	if cfgFalse.AutoOpen {
		t.Fatalf("expected AUTO_OPEN=false env override to set AutoOpen=false")
	}
}

func TestLoadMalformedConfigJSONFallsBackToDefaults(t *testing.T) {
	home := t.TempDir()
	dataDir := filepath.Join(home, ".airbridge")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "config.json"), []byte(`{invalid json`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := load("linux", envLookup(map[string]string{}), func() (string, error) {
		return home, nil
	})

	if cfg.Port != 5050 || cfg.HTTPSPort != 5443 || !cfg.AutoOpen {
		t.Fatalf("expected defaults on malformed config.json, got %+v", cfg)
	}
}

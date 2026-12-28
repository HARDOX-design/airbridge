package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// Version is injected at build time via:
// -ldflags "-X github.com/ursishant/airbridge/server-go/internal/config.Version=1.2.0"
var Version = "1.2.0"

// Config holds runtime settings matching the existing Node server environment variables.
type Config struct {
	Host       string
	Port       int
	HTTPSPort  int
	UploadsDir string
	DataDir    string
	PublicDir  string
	AutoOpen   bool
	DisableTLS bool
	Version    string
}

type fileConfig struct {
	Port       *int    `json:"port"`
	HTTPSPort  *int    `json:"httpsPort"`
	UploadsDir *string `json:"uploadsDir"`
	AutoOpen   *bool   `json:"autoOpen"`
}

func Load() Config {
	return load(runtime.GOOS, os.Getenv, os.UserHomeDir)
}

func load(goos string, getenv func(string) string, userHomeDir func() (string, error)) Config {
	home, _ := userHomeDir()
	defaultUploads := filepath.Join(home, "Downloads", "AirBridge")
	if home == "" {
		defaultUploads = "uploads"
	}

	dataDir := resolveDataDir(
		goos,
		home,
		strings.TrimSpace(getenv("LOCALAPPDATA")),
		strings.TrimSpace(getenv("AIRBRIDGE_DATA_DIR")),
	)

	port := 5050
	httpsPort := 5443
	uploadsDir := defaultUploads
	autoOpen := true

	if fc, ok := loadFileConfig(dataDir); ok {
		if fc.Port != nil && *fc.Port >= 0 && *fc.Port <= 65535 {
			port = *fc.Port
		}
		if fc.HTTPSPort != nil && *fc.HTTPSPort >= 0 && *fc.HTTPSPort <= 65535 {
			httpsPort = *fc.HTTPSPort
		}
		if fc.UploadsDir != nil {
			if trimmed := strings.TrimSpace(*fc.UploadsDir); trimmed != "" {
				uploadsDir = trimmed
			}
		}
		if fc.AutoOpen != nil {
			autoOpen = *fc.AutoOpen
		}
	}

	if raw := strings.TrimSpace(getenv("PORT")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 && parsed <= 65535 {
			port = parsed
		}
	}

	if raw := strings.TrimSpace(getenv("HTTPS_PORT")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 && parsed <= 65535 {
			httpsPort = parsed
		}
	}

	host := strings.TrimSpace(getenv("HOST"))
	if host == "" {
		host = "0.0.0.0"
	}

	if raw := strings.TrimSpace(getenv("AIRBRIDGE_UPLOADS_DIR")); raw != "" {
		uploadsDir = raw
	}

	publicDir := strings.TrimSpace(getenv("AIRBRIDGE_PUBLIC_DIR"))

	if raw := strings.TrimSpace(getenv("AUTO_OPEN")); raw != "" {
		autoOpen = !strings.EqualFold(raw, "false") && raw != "0"
	}
	disableTLS := strings.TrimSpace(getenv("DISABLE_HTTPS")) == "1"

	return Config{
		Host:       host,
		Port:       port,
		HTTPSPort:  httpsPort,
		UploadsDir: uploadsDir,
		DataDir:    dataDir,
		PublicDir:  publicDir,
		AutoOpen:   autoOpen,
		DisableTLS: disableTLS,
		Version:    Version,
	}
}

func resolveDataDir(goos, home, localAppData, envDataDir string) string {
	if envDataDir != "" {
		return envDataDir
	}

	legacyData := filepath.Join(home, ".airbridge")
	if home == "" {
		legacyData = ".airbridge"
	}

	if goos == "windows" && localAppData != "" {
		winData := filepath.Join(localAppData, "AirBridge", "data")
		if !hasPersistedState(winData) && hasPersistedState(legacyData) {
			return legacyData
		}
		return winData
	}

	return legacyData
}

func hasPersistedState(dir string) bool {
	return fileExists(filepath.Join(dir, "config.json")) || fileExists(filepath.Join(dir, "state.json"))
}

func loadFileConfig(dataDir string) (fileConfig, bool) {
	cfgPath := filepath.Join(dataDir, "config.json")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("warning: failed to read %s: %v", cfgPath, err)
		}
		return fileConfig{}, false
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var fc fileConfig
	if err := json.Unmarshal(raw, &fc); err != nil {
		log.Printf("warning: failed to parse %s: %v", cfgPath, err)
		return fileConfig{}, false
	}
	return fc, true
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

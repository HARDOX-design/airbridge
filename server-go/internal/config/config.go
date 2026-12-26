package config

import (
	"os"
	"path/filepath"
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

func Load() Config {
	home, _ := os.UserHomeDir()
	defaultUploads := filepath.Join(home, "Downloads", "AirBridge")
	if home == "" {
		defaultUploads = "uploads"
	}
	defaultData := filepath.Join(home, ".airbridge")
	if home == "" {
		defaultData = ".airbridge"
	}

	port := 5050
	if raw := strings.TrimSpace(os.Getenv("PORT")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 && parsed <= 65535 {
			port = parsed
		}
	}

	httpsPort := 5443
	if raw := strings.TrimSpace(os.Getenv("HTTPS_PORT")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 0 && parsed <= 65535 {
			httpsPort = parsed
		}
	}

	host := strings.TrimSpace(os.Getenv("HOST"))
	if host == "" {
		host = "0.0.0.0"
	}

	uploadsDir := strings.TrimSpace(os.Getenv("AIRBRIDGE_UPLOADS_DIR"))
	if uploadsDir == "" {
		uploadsDir = defaultUploads
	}

	dataDir := strings.TrimSpace(os.Getenv("AIRBRIDGE_DATA_DIR"))
	if dataDir == "" {
		dataDir = defaultData
	}

	publicDir := strings.TrimSpace(os.Getenv("AIRBRIDGE_PUBLIC_DIR"))

	autoOpen := !strings.EqualFold(strings.TrimSpace(os.Getenv("AUTO_OPEN")), "false")
	disableTLS := strings.TrimSpace(os.Getenv("DISABLE_HTTPS")) == "1"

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

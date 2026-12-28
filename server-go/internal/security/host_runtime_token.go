package security

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	hostTokenVersion = 1
	hostTokenPrefix  = "host-token-"
	hostTokenSuffix  = ".json"
)

// HostRuntimeTokenRecord mirrors the v1 JSON schema written by
// server/security/hostRuntimeToken.js so Node CLI and Go server share
// runtime discovery, PID reporting, lifecycle control, and local staging.
type HostRuntimeTokenRecord struct {
	Version   int    `json:"version"`
	PID       int    `json:"pid"`
	Port      int    `json:"port"`
	Token     string `json:"token"`
	UpdatedAt int64  `json:"updatedAt"`
}

// HostTokenFilePath returns the validated path for host-token-<port>.json
// inside dataDir.
func HostTokenFilePath(dataDir string, port int) (string, error) {
	trimmedDir := strings.TrimSpace(dataDir)
	if trimmedDir == "" {
		return "", errors.New("data directory is required")
	}
	if port < 1 || port > 65535 {
		return "", fmt.Errorf("invalid port %d", port)
	}

	resolvedDir, err := filepath.Abs(trimmedDir)
	if err != nil {
		return "", err
	}
	resolvedDir = filepath.Clean(resolvedDir)

	fileName := fmt.Sprintf("%s%d%s", hostTokenPrefix, port, hostTokenSuffix)
	filePath := filepath.Join(resolvedDir, fileName)
	if filepath.Dir(filePath) != resolvedDir {
		return "", errors.New("resolved host token path escapes data directory")
	}
	return filePath, nil
}

// WriteHostRuntimeToken atomically writes host-token-<port>.json with 0600
// permissions inside a 0700 dataDir.
func WriteHostRuntimeToken(dataDir string, port int, token string, pid int) (string, error) {
	if strings.TrimSpace(token) == "" {
		return "", errors.New("host runtime token is required")
	}
	filePath, err := HostTokenFilePath(dataDir, port)
	if err != nil {
		return "", err
	}
	if pid <= 0 {
		pid = os.Getpid()
	}

	resolvedDir := filepath.Dir(filePath)
	if err := os.MkdirAll(resolvedDir, 0o700); err != nil {
		return "", err
	}
	_ = os.Chmod(resolvedDir, 0o700)

	rec := HostRuntimeTokenRecord{
		Version:   hostTokenVersion,
		PID:       pid,
		Port:      port,
		Token:     token,
		UpdatedAt: time.Now().UnixMilli(),
	}
	payload, err := json.Marshal(rec)
	if err != nil {
		return "", err
	}
	payload = append(payload, '\n')

	tmpPattern := fmt.Sprintf(".host-token-%d-%d-*.tmp", port, pid)
	tmpFile, err := os.CreateTemp(resolvedDir, tmpPattern)
	if err != nil {
		return "", err
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	_ = tmpFile.Chmod(0o600)
	if _, err := tmpFile.Write(payload); err != nil {
		_ = tmpFile.Close()
		return "", err
	}
	if err := tmpFile.Close(); err != nil {
		return "", err
	}

	if err := os.Rename(tmpPath, filePath); err != nil {
		return "", err
	}
	cleanupTmp = false
	_ = os.Chmod(filePath, 0o600)
	return filePath, nil
}

// ReadHostRuntimeToken reads and parses host-token-<port>.json from dataDir.
func ReadHostRuntimeToken(dataDir string, port int) (HostRuntimeTokenRecord, error) {
	filePath, err := HostTokenFilePath(dataDir, port)
	if err != nil {
		return HostRuntimeTokenRecord{}, err
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return HostRuntimeTokenRecord{}, err
	}
	var rec HostRuntimeTokenRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return HostRuntimeTokenRecord{}, err
	}
	return rec, nil
}

// RemoveHostRuntimeToken deletes host-token-<port>.json only when the file's
// recorded PID matches pid, preventing a stopping process from removing a
// token file owned by another live AirBridge process on the same port.
func RemoveHostRuntimeToken(dataDir string, port int, pid int) bool {
	filePath, err := HostTokenFilePath(dataDir, port)
	if err != nil {
		return false
	}
	if pid <= 0 {
		pid = os.Getpid()
	}

	raw, err := os.ReadFile(filePath)
	if err != nil {
		return false
	}

	var parsed struct {
		PID *int `json:"pid"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed.PID == nil || *parsed.PID != pid {
		return false
	}

	if err := os.Remove(filePath); err != nil {
		return false
	}
	return true
}

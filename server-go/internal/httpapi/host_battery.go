package httpapi

import (
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

var batteryPercentRe = regexp.MustCompile(`(\d+)%`)

func readHostBattery() any {
	switch runtime.GOOS {
	case "darwin":
		return readDarwinBattery()
	default:
		return nil
	}
}

func readDarwinBattery() any {
	cmd := exec.Command("pmset", "-g", "batt")
	timer := time.AfterFunc(3*time.Second, func() {
		_ = cmd.Process.Kill()
	})
	out, err := cmd.Output()
	timer.Stop()
	if err != nil {
		return nil
	}
	text := string(out)
	match := batteryPercentRe.FindStringSubmatch(text)
	if len(match) < 2 {
		return nil
	}
	level, err := strconv.Atoi(match[1])
	if err != nil {
		return nil
	}
	lower := strings.ToLower(text)
	charging := !strings.Contains(lower, "discharging") &&
		(strings.Contains(lower, "charging") || strings.Contains(lower, "ac power"))
	return map[string]any{
		"level":    level,
		"charging": charging,
	}
}

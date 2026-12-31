package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/ursishant/airbridge/server-go/internal/oscommands"
)

func TestRemoteHostCommandPresetsEndToEnd(t *testing.T) {
	env := newDesktopTestEnv(t)
	srv := env.srv
	apiSrv := env.api

	var executed []string
	now := time.Unix(1_700_000_000, 0)
	apiSrv.hostCmdNow = func() time.Time { return now }
	apiSrv.hostCmdCoolDur = 5 * time.Second
	apiSrv.hostCmdRateWin = 60 * time.Second
	apiSrv.hostCmdRateMax = 3
	apiSrv.hostCmdExec = &oscommands.Executor{
		GOOS: "linux",
		LookPath: func(file string) (string, error) {
			if file == "loginctl" || file == "systemctl" {
				return "/usr/bin/" + file, nil
			}
			return "", errors.New("missing")
		},
		Runner: func(_ context.Context, file string, args ...string) error {
			executed = append(executed, file)
			return nil
		},
	}

	postJSON := func(path string, body any, headers map[string]string) (*http.Response, map[string]any) {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(res.Body).Decode(&out)
		return res, out
	}

	// 1. Unverified request to update allowRemoteHostCommands fails with 403
	res, _ := postJSON("/api/office/room-settings", map[string]any{
		"allowRemoteHostCommands": true,
	}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unverified room-settings update, got %d", res.StatusCode)
	}

	// 2. Preset request while allowRemoteHostCommands is false fails with 403
	res, payload := postJSON("/api/remote-commands/preset", map[string]any{
		"preset": "lock",
	}, nil)
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when remote host commands disabled, got %d (%v)", res.StatusCode, payload)
	}
	if payload["code"] != "REMOTE_HOST_COMMANDS_DISABLED" {
		t.Fatalf("expected REMOTE_HOST_COMMANDS_DISABLED, got %v", payload["code"])
	}

	// 3. Verified host enables remote host commands + lock & displayOff (sleep stays false)
	res, payload = postJSON("/api/office/room-settings", map[string]any{
		"allowRemoteHostCommands": true,
		"remoteHostCommandPresets": map[string]any{
			"lock":       true,
			"displayOff": true,
		},
	}, map[string]string{
		"x-airbridge-host-token": apiSrv.sec.HostSecret(),
	})
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for verified host room-settings update, got %d (%v)", res.StatusCode, payload)
	}
	rs := apiSrv.state.RoomSettings()
	if !rs.AllowRemoteHostCommands || !rs.RemoteHostCommandPresets.Lock || rs.RemoteHostCommandPresets.Sleep || !rs.RemoteHostCommandPresets.DisplayOff {
		t.Fatalf("unexpected roomSettings after update: %+v", rs)
	}

	// 4. Disabled preset (sleep) returns 403
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "sleep"}, nil)
	if res.StatusCode != http.StatusForbidden || payload["code"] != "PRESET_DISABLED" {
		t.Fatalf("expected 403 PRESET_DISABLED, got %d (%v)", res.StatusCode, payload)
	}

	// 5. Invalid preset returns 400
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "shutdown"}, nil)
	if res.StatusCode != http.StatusBadRequest || payload["code"] != "INVALID_PRESET" {
		t.Fatalf("expected 400 INVALID_PRESET, got %d (%v)", res.StatusCode, payload)
	}

	// 6. Enabled & supported preset (lock) returns 200 and dispatches executor
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "lock"}, nil)
	if res.StatusCode != http.StatusOK || payload["success"] != true {
		t.Fatalf("expected 200 success for lock preset, got %d (%v)", res.StatusCode, payload)
	}
	if len(executed) != 1 || executed[0] != "/usr/bin/loginctl" {
		t.Fatalf("expected /usr/bin/loginctl execution, got %#v", executed)
	}

	// 7. Immediate repeat within cooldown returns 429 PRESET_COOLDOWN
	now = now.Add(1 * time.Second)
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "lock"}, nil)
	if res.StatusCode != http.StatusTooManyRequests || payload["code"] != "PRESET_COOLDOWN" {
		t.Fatalf("expected 429 PRESET_COOLDOWN, got %d (%v)", res.StatusCode, payload)
	}
	if res.Header.Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header on cooldown response")
	}

	// 8. Enabled but unsupported OS preset (display_off) returns 501
	now = now.Add(6 * time.Second)
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "display_off"}, nil)
	if res.StatusCode != http.StatusNotImplemented || payload["code"] != "PRESET_UNSUPPORTED" {
		t.Fatalf("expected 501 PRESET_UNSUPPORTED, got %d (%v)", res.StatusCode, payload)
	}

	// 9. 4th request within rate window returns 429 RATE_LIMITED
	now = now.Add(6 * time.Second)
	res, payload = postJSON("/api/remote-commands/preset", map[string]any{"preset": "lock"}, nil)
	if res.StatusCode != http.StatusTooManyRequests || payload["code"] != "RATE_LIMITED" {
		t.Fatalf("expected 429 RATE_LIMITED, got %d (%v)", res.StatusCode, payload)
	}

	// 10. Verify security audit log entries were recorded
	events := apiSrv.sec.AuditLog()
	var sawExecuted, sawRejected, sawRateLimited bool
	for _, ev := range events {
		switch ev.Action {
		case "remote_host_command_executed":
			sawExecuted = true
		case "remote_host_command_rejected":
			sawRejected = true
		case "remote_host_command_rate_limited":
			sawRateLimited = true
		}
	}
	if !sawExecuted || !sawRejected || !sawRateLimited {
		t.Fatalf("expected executed=%v rejected=%v rateLimited=%v in audit log", sawExecuted, sawRejected, sawRateLimited)
	}
}

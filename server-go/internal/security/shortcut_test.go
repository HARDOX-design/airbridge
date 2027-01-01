package security

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestShortcutTokenLifecycleAndScoping(t *testing.T) {
	mgr := New()
	mgr.ConfigureOffice(true, false, "4829")

	tok := mgr.IssueShortcutToken("192.168.1.55", "dev_ios_1", false, 0)
	if tok == "" {
		t.Fatal("expected non-empty shortcut token")
	}
	if strings.Contains(tok, "4829") {
		t.Fatal("shortcut token must not contain Room PIN")
	}

	claims, ok := mgr.VerifyShortcutToken(tok, "192.168.1.55")
	if !ok {
		t.Fatal("expected valid shortcut token to verify")
	}
	if claims.DeviceID != "dev_ios_1" || claims.IP != "192.168.1.55" {
		t.Fatalf("unexpected claims: %+v", claims)
	}

	// IPv4-mapped IPv6 address should match normalized IPv4.
	if _, ok := mgr.VerifyShortcutToken(tok, "::ffff:192.168.1.55"); !ok {
		t.Fatal("expected IPv4-mapped IPv6 client IP to match bound IPv4")
	}

	// Wrong IP must be rejected.
	if _, ok := mgr.VerifyShortcutToken(tok, "192.168.1.99"); ok {
		t.Fatal("expected shortcut token to fail verification for wrong IP")
	}

	// Session token must not verify as shortcut token.
	sessTok := mgr.SignSessionToken("dev_ios_1", NewSessionID(), mgr.OfficeStatus().SessionVersion)
	if _, ok := mgr.VerifyShortcutToken(sessTok, "192.168.1.55"); ok {
		t.Fatal("expected session token to be rejected by VerifyShortcutToken")
	}

	// Shortcut token must not verify as session token.
	if _, _, _, _, ok := mgr.VerifySessionToken(tok); ok {
		t.Fatal("expected shortcut token to be rejected by VerifySessionToken")
	}

	// Expired token must be rejected.
	expiredTok := mgr.IssueShortcutToken("192.168.1.55", "dev_ios_1", false, time.Nanosecond)
	time.Sleep(2 * time.Millisecond)
	if _, ok := mgr.VerifyShortcutToken(expiredTok, "192.168.1.55"); ok {
		t.Fatal("expected expired shortcut token to be rejected")
	}

	// Device revocation must reject previously minted tokens.
	mgr.RevokeDevice("dev_ios_1")
	if _, ok := mgr.VerifyShortcutToken(tok, "192.168.1.55"); ok {
		t.Fatal("expected revoked device shortcut token to be rejected")
	}

	// Fresh token minted after revocation should verify.
	freshTok := mgr.IssueShortcutToken("192.168.1.55", "dev_ios_1", false, time.Hour)
	if _, ok := mgr.VerifyShortcutToken(freshTok, "192.168.1.55"); !ok {
		t.Fatal("expected fresh shortcut token after revocation to verify")
	}

	// Session version rotation (e.g. PIN change) must invalidate existing shortcut tokens.
	mgr.ConfigureOffice(true, false, "9911")
	if _, ok := mgr.VerifyShortcutToken(freshTok, "192.168.1.55"); ok {
		t.Fatal("expected shortcut token to be rejected after session version rotation")
	}
}

func TestShortcutTokenApprovalEnforcement(t *testing.T) {
	mgr := New()
	mgr.ConfigureOffice(true, true, "4829")

	unapprovedTok := mgr.IssueShortcutToken("192.168.1.20", "dev_pending", false, time.Hour)
	if _, ok := mgr.VerifyShortcutToken(unapprovedTok, "192.168.1.20"); ok {
		t.Fatal("expected unapproved shortcut token to be rejected when requireApproval is true")
	}

	// Even if approved claim is true, device must be in approved list.
	forgedApprovedTok := mgr.IssueShortcutToken("192.168.1.20", "dev_not_in_list", true, time.Hour)
	if _, ok := mgr.VerifyShortcutToken(forgedApprovedTok, "192.168.1.20"); ok {
		t.Fatal("expected token for device not in approved list to be rejected")
	}

	mgr.DecideApproval("dev_ok", true)
	approvedTok := mgr.IssueShortcutToken("192.168.1.20", "dev_ok", true, time.Hour)
	if _, ok := mgr.VerifyShortcutToken(approvedTok, "192.168.1.20"); !ok {
		t.Fatal("expected approved device shortcut token to verify")
	}

	// Revoking/kicking the device removes approval and rejects the token.
	mgr.RevokeDevice("dev_ok")
	if _, ok := mgr.VerifyShortcutToken(approvedTok, "192.168.1.20"); ok {
		t.Fatal("expected kicked device shortcut token to be rejected")
	}
}

func TestIsShortcutTokenAllowedRoute(t *testing.T) {
	allowed := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:5050/api/shortcut-share", nil)
	if !IsShortcutTokenAllowedRoute(allowed) {
		t.Fatal("expected POST /api/shortcut-share to be allowed")
	}

	cases := []struct {
		method string
		target string
	}{
		{http.MethodGet, "http://127.0.0.1:5050/api/shortcut-share"},
		{http.MethodDelete, "http://127.0.0.1:5050/api/shortcut-share"},
		{http.MethodPost, "http://127.0.0.1:5050/api/shortcut-share/"},
		{http.MethodPost, "http://127.0.0.1:5050/api/shortcut-share/extra"},
		{http.MethodPost, "http://127.0.0.1:5050/api/shortcut-share/../upload"},
		{http.MethodPost, "http://127.0.0.1:5050/api/upload"},
		{http.MethodGet, "http://127.0.0.1:5050/api/files"},
		{http.MethodPost, "http://127.0.0.1:5050/api/shortcut-token"},
		{http.MethodPost, "http://127.0.0.1:5050/api/office/shortcut-token"},
	}

	for _, tc := range cases {
		req := httptest.NewRequest(tc.method, tc.target, nil)
		if IsShortcutTokenAllowedRoute(req) {
			t.Fatalf("expected %s %s to be disallowed for shortcut tokens", tc.method, tc.target)
		}
	}
}

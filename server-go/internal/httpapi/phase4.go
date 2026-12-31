package httpapi

import (
	"net/http"
	"strings"
)

func (s *Server) registerPhase4Routes() {
	s.registerOfficeRoutes()
	s.registerShareRoutes()
}

func (s *Server) requiresAuthPath(p string) bool {
	if !strings.HasPrefix(p, "/api/") {
		return false
	}
	if p == "/api/health" || p == "/api/info" || p == "/api/update/status" || p == "/api/office/tls-cert" || p == "/api/office/tls-cert.mobileconfig" {
		return false
	}
	if strings.HasPrefix(p, "/api/office/verify-pin") ||
		strings.HasPrefix(p, "/api/office/redeem-code") ||
		strings.HasPrefix(p, "/api/office/redeem-ticket") ||
		strings.HasPrefix(p, "/api/office/pairing-events") ||
		strings.HasPrefix(p, "/api/office/approval-status") ||
		strings.HasPrefix(p, "/api/share/") {
		return false
	}
	return true
}

func (s *Server) isSecureCookie(r *http.Request) bool {
	return r.TLS != nil
}

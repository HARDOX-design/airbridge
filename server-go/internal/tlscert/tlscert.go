package tlscert

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type Bundle struct {
	Cert        tls.Certificate
	CertPEM     []byte
	Fingerprint string
	ValidTo     string
	CertPath    string
	KeyPath     string
}

// LoadOrCreate loads an existing ECDSA P-256 self-signed cert from <dataDir>/tls/
// or generates a fresh one valid for 825 days covering localhost, .local, and LAN IPs.
func LoadOrCreate(dataDir, hostname string, ips []string) (*Bundle, error) {
	tlsDir := filepath.Join(dataDir, "tls")
	if err := os.MkdirAll(tlsDir, 0o700); err != nil {
		return nil, err
	}
	certPath := filepath.Join(tlsDir, "cert.pem")
	keyPath := filepath.Join(tlsDir, "key.pem")

	if certPEM, err := os.ReadFile(certPath); err == nil {
		if keyPEM, err := os.ReadFile(keyPath); err == nil {
			if pair, err := tls.X509KeyPair(certPEM, keyPEM); err == nil {
				if leaf, err := x509.ParseCertificate(pair.Certificate[0]); err == nil && time.Now().Add(7*24*time.Hour).Before(leaf.NotAfter) && certCoversIPs(leaf, ips) {
					return &Bundle{
						Cert:        pair,
						CertPEM:     certPEM,
						Fingerprint: formatFingerprint(leaf.Raw),
						ValidTo:     leaf.NotAfter.UTC().Format(time.RFC3339),
						CertPath:    certPath,
						KeyPath:     keyPath,
					}, nil
				}
			}
		}
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return nil, err
	}

	dnsNames := []string{"localhost"}
	cleanHost := strings.TrimSpace(hostname)
	if cleanHost != "" {
		dnsNames = append(dnsNames, cleanHost)
		if !strings.HasSuffix(strings.ToLower(cleanHost), ".local") {
			dnsNames = append(dnsNames, cleanHost+".local")
		}
	}
	ipSANs := []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")}
	for _, raw := range ips {
		if ip := net.ParseIP(strings.TrimSpace(raw)); ip != nil {
			ipSANs = append(ipSANs, ip)
		}
	}

	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   "AirBridge Local Host",
			Organization: []string{"AirBridge"},
		},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(825 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		DNSNames:              dnsNames,
		IPAddresses:           ipSANs,
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return nil, err
	}
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return nil, err
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: derBytes})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	if err := os.WriteFile(certPath, certPEM, 0o644); err != nil {
		return nil, err
	}
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return nil, err
	}

	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return nil, err
	}
	return &Bundle{
		Cert:        pair,
		CertPEM:     certPEM,
		Fingerprint: formatFingerprint(derBytes),
		ValidTo:     tmpl.NotAfter.UTC().Format(time.RFC3339),
		CertPath:    certPath,
		KeyPath:     keyPath,
	}, nil
}

func certCoversIPs(leaf *x509.Certificate, ips []string) bool {
	for _, raw := range ips {
		ip := net.ParseIP(strings.TrimSpace(raw))
		if ip == nil {
			continue
		}
		found := false
		for _, san := range leaf.IPAddresses {
			if san.Equal(ip) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func formatFingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	raw := strings.ToUpper(hex.EncodeToString(sum[:]))
	parts := make([]string, 0, len(raw)/2)
	for i := 0; i < len(raw); i += 2 {
		parts = append(parts, raw[i:i+2])
	}
	return strings.Join(parts, ":")
}

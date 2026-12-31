package tlscert

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"encoding/xml"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	caValidityDays   = 3650
	leafValidityDays = 398
	renewBeforeDays  = 30
	caCommonName     = "AirBridge Local Root CA"
	leafCommonName   = "AirBridge Local"
)

// ErrSymlinkRejected is returned when the TLS directory or any certificate file is a symlink.
var ErrSymlinkRejected = errors.New("refused to use symlink in TLS certificate directory")

type Bundle struct {
	Cert          tls.Certificate
	CertPEM       []byte
	CACertPEM     []byte
	Fingerprint   string
	CAFingerprint string
	ValidTo       string
	CAValidTo     string
}

// LoadOrCreate loads or provisions a persistent local ECDSA P-256 Root CA
// (<dataDir>/tls/ca-cert.pem, ca-key.pem) and signs a separate leaf server
// certificate (<dataDir>/tls/cert.pem, key.pem) valid for 398 days covering
// localhost, .local, and LAN IPs. The TLS certificate chain serves leaf followed by Root CA.
func LoadOrCreate(dataDir, hostname string, ips []string) (*Bundle, error) {
	tlsDir := filepath.Join(dataDir, "tls")
	if !isSymlinkSafe(tlsDir) {
		return nil, ErrSymlinkRejected
	}
	if err := os.MkdirAll(tlsDir, 0o700); err != nil {
		return nil, err
	}
	_ = os.Chmod(tlsDir, 0o700)

	caCertPath := filepath.Join(tlsDir, "ca-cert.pem")
	caKeyPath := filepath.Join(tlsDir, "ca-key.pem")
	certPath := filepath.Join(tlsDir, "cert.pem")
	keyPath := filepath.Join(tlsDir, "key.pem")

	for _, p := range []string{caCertPath, caKeyPath, certPath, keyPath} {
		if !isSymlinkSafe(p) {
			return nil, ErrSymlinkRejected
		}
	}

	// 1. Load or create persistent local Root CA
	caCert, caPriv, caCertPEM, err := loadOrCreateRootCA(caCertPath, caKeyPath)
	if err != nil {
		return nil, err
	}

	// 2. Load or re-sign leaf server certificate using the persisted Root CA
	renewHorizon := time.Now().Add(renewBeforeDays * 24 * time.Hour)
	if certPEM, err := os.ReadFile(certPath); err == nil {
		if keyPEM, err := os.ReadFile(keyPath); err == nil {
			_ = os.Chmod(keyPath, 0o600)
			if pair, err := tls.X509KeyPair(certPEM, keyPEM); err == nil && len(pair.Certificate) > 0 {
				if leaf, err := x509.ParseCertificate(pair.Certificate[0]); err == nil &&
					!leaf.IsCA &&
					renewHorizon.Before(leaf.NotAfter) &&
					certCoversIPs(leaf, ips) &&
					leaf.CheckSignatureFrom(caCert) == nil {
					chainPEM := buildChainPEM(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw}), caCertPEM)
					if !bytes.Equal(bytes.TrimSpace(certPEM), bytes.TrimSpace(chainPEM)) {
						_ = os.WriteFile(certPath, chainPEM, 0o644)
					}
					pair.Certificate = [][]byte{leaf.Raw, caCert.Raw}
					pair.Leaf = leaf
					return &Bundle{
						Cert:          pair,
						CertPEM:       chainPEM,
						CACertPEM:     caCertPEM,
						Fingerprint:   formatFingerprint(leaf.Raw),
						CAFingerprint: formatFingerprint(caCert.Raw),
						ValidTo:       leaf.NotAfter.UTC().Format(time.RFC3339),
						CAValidTo:     caCert.NotAfter.UTC().Format(time.RFC3339),
					}, nil
				}
			}
		}
	}

	leafPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := randomSerial()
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

	leafSKI, err := computeSubjectKeyID(&leafPriv.PublicKey)
	if err != nil {
		return nil, err
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   leafCommonName,
			Organization: []string{"AirBridge"},
		},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(leafValidityDays * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  false,
		SubjectKeyId:          leafSKI,
		AuthorityKeyId:        caCert.SubjectKeyId,
		DNSNames:              dnsNames,
		IPAddresses:           ipSANs,
	}

	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafPriv.PublicKey, caPriv)
	if err != nil {
		return nil, err
	}
	leafKeyDER, err := x509.MarshalECPrivateKey(leafPriv)
	if err != nil {
		return nil, err
	}

	leafPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
	chainPEM := buildChainPEM(leafPEM, caCertPEM)
	leafKeyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: leafKeyDER})

	if err := os.WriteFile(keyPath, leafKeyPEM, 0o600); err != nil {
		return nil, err
	}
	_ = os.Chmod(keyPath, 0o600)
	if err := os.WriteFile(certPath, chainPEM, 0o644); err != nil {
		return nil, err
	}

	leafCert, err := x509.ParseCertificate(leafDER)
	if err != nil {
		return nil, err
	}
	pair := tls.Certificate{
		Certificate: [][]byte{leafDER, caCert.Raw},
		PrivateKey:  leafPriv,
		Leaf:        leafCert,
	}
	return &Bundle{
		Cert:          pair,
		CertPEM:       chainPEM,
		CACertPEM:     caCertPEM,
		Fingerprint:   formatFingerprint(leafDER),
		CAFingerprint: formatFingerprint(caCert.Raw),
		ValidTo:       leafCert.NotAfter.UTC().Format(time.RFC3339),
		CAValidTo:     caCert.NotAfter.UTC().Format(time.RFC3339),
	}, nil
}

func loadOrCreateRootCA(caCertPath, caKeyPath string) (*x509.Certificate, *ecdsa.PrivateKey, []byte, error) {
	renewHorizon := time.Now().Add(renewBeforeDays * 24 * time.Hour)
	if caCertPEM, err := os.ReadFile(caCertPath); err == nil {
		if caKeyPEM, err := os.ReadFile(caKeyPath); err == nil {
			_ = os.Chmod(caKeyPath, 0o600)
			if certBlock, _ := pem.Decode(caCertPEM); certBlock != nil && certBlock.Type == "CERTIFICATE" {
				if keyBlock, _ := pem.Decode(caKeyPEM); keyBlock != nil {
					if caCert, err := x509.ParseCertificate(certBlock.Bytes); err == nil {
						if caPriv, err := parseECPrivateKey(keyBlock.Bytes); err == nil {
							if caPub, ok := caCert.PublicKey.(*ecdsa.PublicKey); ok &&
								caPub.Equal(&caPriv.PublicKey) &&
								caCert.IsCA &&
								caCert.BasicConstraintsValid &&
								caCert.MaxPathLen == 0 &&
								caCert.MaxPathLenZero &&
								renewHorizon.Before(caCert.NotAfter) {
								return caCert, caPriv, caCertPEM, nil
							}
						}
					}
				}
			}
		}
	}

	caPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, err
	}
	serial, err := randomSerial()
	if err != nil {
		return nil, nil, nil, err
	}
	caSKI, err := computeSubjectKeyID(&caPriv.PublicKey)
	if err != nil {
		return nil, nil, nil, err
	}

	caTmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   caCommonName,
			Organization: []string{"AirBridge"},
		},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(caValidityDays * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
		SubjectKeyId:          caSKI,
	}

	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caPriv.PublicKey, caPriv)
	if err != nil {
		return nil, nil, nil, err
	}
	caKeyDER, err := x509.MarshalECPrivateKey(caPriv)
	if err != nil {
		return nil, nil, nil, err
	}

	caCertPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	caKeyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: caKeyDER})

	if err := os.WriteFile(caKeyPath, caKeyPEM, 0o600); err != nil {
		return nil, nil, nil, err
	}
	_ = os.Chmod(caKeyPath, 0o600)
	if err := os.WriteFile(caCertPath, caCertPEM, 0o644); err != nil {
		return nil, nil, nil, err
	}

	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return nil, nil, nil, err
	}
	return caCert, caPriv, caCertPEM, nil
}

// BuildMobileConfig builds an Apple Configuration Profile (.mobileconfig) XML plist
// embedding the DER-encoded Root CA certificate with deterministic host-scoped UUIDs.
func BuildMobileConfig(caCertPEM []byte, hostname string) ([]byte, error) {
	block, _ := pem.Decode(caCertPEM)
	if block == nil || block.Type != "CERTIFICATE" || len(block.Bytes) == 0 {
		return nil, errors.New("invalid PEM certificate")
	}
	fingerprint := formatFingerprint(block.Bytes)
	shortHash := sha256.Sum256([]byte(fingerprint))
	shortID := hex.EncodeToString(shortHash[:])[:12]

	profileUUID := deriveDeterministicUUID("airbridge-mobileconfig-profile:" + fingerprint)
	certPayloadUUID := deriveDeterministicUUID("airbridge-mobileconfig-cert:" + fingerprint)

	cleanHost := strings.TrimSpace(hostname)
	displayName := "AirBridge Local CA"
	if cleanHost != "" {
		displayName = fmt.Sprintf("AirBridge Local CA (%s)", cleanHost)
	}

	b64 := base64.StdEncoding.EncodeToString(block.Bytes)
	var wrapped strings.Builder
	for i := 0; i < len(b64); i += 64 {
		end := i + 64
		if end > len(b64) {
			end = len(b64)
		}
		if i > 0 {
			wrapped.WriteString("\n        ")
		}
		wrapped.WriteString(b64[i:end])
	}

	var buf bytes.Buffer
	buf.WriteString("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n")
	buf.WriteString("<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n")
	buf.WriteString("<plist version=\"1.0\">\n")
	buf.WriteString("<dict>\n")
	buf.WriteString("  <key>PayloadContent</key>\n")
	buf.WriteString("  <array>\n")
	buf.WriteString("    <dict>\n")
	buf.WriteString("      <key>PayloadCertificateFileName</key>\n")
	buf.WriteString("      <string>airbridge-root-ca.cer</string>\n")
	buf.WriteString("      <key>PayloadContent</key>\n")
	buf.WriteString("      <data>\n")
	buf.WriteString("        " + wrapped.String() + "\n")
	buf.WriteString("      </data>\n")
	buf.WriteString("      <key>PayloadDescription</key>\n")
	buf.WriteString("      <string>Adds the AirBridge Local Root CA certificate so this device trusts local AirBridge HTTPS connections.</string>\n")
	buf.WriteString("      <key>PayloadDisplayName</key>\n")
	buf.WriteString("      <string>" + escapeXML(caCommonName) + "</string>\n")
	buf.WriteString("      <key>PayloadIdentifier</key>\n")
	buf.WriteString("      <string>local.airbridge.ca." + shortID + ".root</string>\n")
	buf.WriteString("      <key>PayloadOrganization</key>\n")
	buf.WriteString("      <string>AirBridge</string>\n")
	buf.WriteString("      <key>PayloadType</key>\n")
	buf.WriteString("      <string>com.apple.security.root</string>\n")
	buf.WriteString("      <key>PayloadUUID</key>\n")
	buf.WriteString("      <string>" + certPayloadUUID + "</string>\n")
	buf.WriteString("      <key>PayloadVersion</key>\n")
	buf.WriteString("      <integer>1</integer>\n")
	buf.WriteString("    </dict>\n")
	buf.WriteString("  </array>\n")
	buf.WriteString("  <key>PayloadDescription</key>\n")
	buf.WriteString("  <string>Installs the AirBridge Local Root CA so Safari and installed AirBridge web apps trust local HTTPS connections across LAN IP changes.</string>\n")
	buf.WriteString("  <key>PayloadDisplayName</key>\n")
	buf.WriteString("  <string>" + escapeXML(displayName) + "</string>\n")
	buf.WriteString("  <key>PayloadIdentifier</key>\n")
	buf.WriteString("  <string>local.airbridge.ca." + shortID + "</string>\n")
	buf.WriteString("  <key>PayloadOrganization</key>\n")
	buf.WriteString("  <string>AirBridge</string>\n")
	buf.WriteString("  <key>PayloadRemovalDisallowed</key>\n")
	buf.WriteString("  <false/>\n")
	buf.WriteString("  <key>PayloadType</key>\n")
	buf.WriteString("  <string>Configuration</string>\n")
	buf.WriteString("  <key>PayloadUUID</key>\n")
	buf.WriteString("  <string>" + profileUUID + "</string>\n")
	buf.WriteString("  <key>PayloadVersion</key>\n")
	buf.WriteString("  <integer>1</integer>\n")
	buf.WriteString("</dict>\n")
	buf.WriteString("</plist>\n")
	return buf.Bytes(), nil
}

func escapeXML(s string) string {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(s))
	return buf.String()
}

func deriveDeterministicUUID(seed string) string {
	sum := sha256.Sum256([]byte(seed))
	sum[6] = (sum[6] & 0x0f) | 0x50
	sum[8] = (sum[8] & 0x3f) | 0x80
	h := strings.ToUpper(hex.EncodeToString(sum[:16]))
	return fmt.Sprintf("%s-%s-%s-%s-%s", h[0:8], h[8:12], h[12:16], h[16:20], h[20:32])
}

func isSymlinkSafe(targetPath string) bool {
	st, err := os.Lstat(targetPath)
	if err != nil {
		return os.IsNotExist(err)
	}
	return st.Mode()&os.ModeSymlink == 0
}

func randomSerial() (*big.Int, error) {
	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	n, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return nil, err
	}
	if n.Sign() <= 0 {
		return big.NewInt(1), nil
	}
	return n, nil
}

func computeSubjectKeyID(pub *ecdsa.PublicKey) ([]byte, error) {
	spki, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, err
	}
	sum := sha1.Sum(spki)
	return sum[:], nil
}

func parseECPrivateKey(der []byte) (*ecdsa.PrivateKey, error) {
	if key, err := x509.ParseECPrivateKey(der); err == nil {
		return key, nil
	}
	parsed, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, err
	}
	ecKey, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("expected ECDSA private key")
	}
	return ecKey, nil
}

func buildChainPEM(leafPEM, caPEM []byte) []byte {
	var buf bytes.Buffer
	buf.Write(bytes.TrimSpace(leafPEM))
	buf.WriteByte('\n')
	buf.Write(bytes.TrimSpace(caPEM))
	buf.WriteByte('\n')
	return buf.Bytes()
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

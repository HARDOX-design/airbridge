# Security Policy

## Supported Versions

The following versions of AirBridge currently receive security updates:

| Version | Supported          |
| ------- | ------------------ |
| 1.2.x   | Yes                |
| 1.1.x   | No                 |
| 1.0.x   | No                 |

## Reporting a Vulnerability

The AirBridge team takes security and privacy seriously. If you discover a security vulnerability or potential exposure within this project, please report it responsibly.

### How to Report

Please do NOT file a public issue on GitHub. Instead, use one of the following private methods:

1. **GitHub Private Vulnerability Reporting (Recommended)**:
   Navigate to the **Security** tab of this repository, select **Advisories**, and click **Report a vulnerability**. This creates a confidential advisory draft visible only to project maintainers.

2. **Direct Maintainer Contact**:
   If you cannot use GitHub's advisory system, you can contact the project maintainer via GitHub profile contact information.

### What to Include

To help us investigate and resolve the issue quickly, please provide:
- A detailed description of the vulnerability.
- Step-by-step instructions or a minimal proof of concept to reproduce the issue.
- Potential impact and affected components (for example, local WebSocket server, file upload pipeline, or frontend client).
- Any suggested mitigations or patches, if available.

### Disclosure Timeline

- **Initial Response**: We aim to acknowledge receipt of your report within 48 hours.
- **Assessment**: We will confirm the vulnerability and assess its severity.
- **Resolution**: A fix will be developed, tested, and released promptly.
- **Public Disclosure**: Once a patch is published, a coordinated security advisory will be issued thanking the reporter.

## Known Limitations

- **IP-Based Device Binding (DHCP & Shared NAT)**: AirBridge pins and persists device-ID-to-IP bindings for targeted file recipients as a defense-in-depth layer alongside signed device identity tokens. IP-based binding alone does not protect against a different LAN peer reusing the same IP address after DHCP lease reassignment or sharing an IP address behind a shared NAT gateway.


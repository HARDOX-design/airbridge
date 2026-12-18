# Contributing to AirBridge

Thank you for your interest in contributing to AirBridge. We welcome bug reports, feature suggestions, and code contributions that improve macOS to Android continuity.

## Development Setup

### Prerequisites
- Node.js 20 or newer (tested in CI on Node.js 20 and 22)
- npm 9 or newer
- macOS for native host testing

### Installation

1. Fork and clone the repository:
   ```bash
   git clone https://github.com/ursishant/airbridge.git
   cd airbridge
   ```

2. Install dependencies for both frontend and server:
   ```bash
   npm install --prefix server
   npm install --prefix frontend
   ```

3. Enable the repository pre-commit hook (optional, recommended):
   ```bash
   npm run hooks:install
   ```
   This configures `git config core.hooksPath .githooks` so staged JS/CJS/MJS syntax, `extension/manifest.json`, and `frontend/` lint checks run automatically before each commit (supported on macOS, Linux, and Windows via Git Bash).

4. Start the development server and frontend:
   ```bash
   # Terminal 1: Start backend server
   node server/index.js

   # Terminal 2: Start frontend dev server
   npm run dev --prefix frontend
   ```

## Pull Request Guidelines

1. Create a descriptive feature branch from `main`.
2. Follow established project formatting (`.editorconfig`) and architecture.
3. Ensure the frontend typechecks, lints, and builds cleanly without warnings or errors:
   ```bash
   npm run typecheck --prefix frontend
   npm run lint --prefix frontend
   npm run build --prefix frontend
   ```
4. Verify syntax across `server/`, `extension/`, `native-host/`, and `scripts/`, and run server tests:
   ```bash
   npm run check:syntax
   npm test --prefix server
   ```
5. If modifying GitHub Actions workflows, run workflow linters locally:
   ```bash
   actionlint
   zizmor --strict-collection --collect=workflows .
   ```
6. Commit messages must be clear, conventional, and free of emojis.
7. Submit a pull request targeting `main` with a clear explanation of changes.

## Release & Extension Packaging

Before creating a `v*` release tag, ensure all five project manifests share the exact same version number:

- `package.json` (`version`)
- `server/package.json` (`version`)
- `frontend/package.json` (`version`)
- `extension/manifest.json` (`version`)
- `AirBridge.app/Contents/Info.plist` (`CFBundleShortVersionString`)

Verify manifest parity locally before tagging:

```bash
# Check that all five manifests match each other
npm run check:versions

# Check that all five manifests match a planned release tag
npm run check:versions -- --tag v1.1.0
```

Build the extension bundle and package a local release archive with `SHA256SUMS.txt`:

```bash
npm run build:extension
npm run package:extension
```

The packaged `AirBridge-Extension-v<version>.zip` and `SHA256SUMS.txt` are written to `dist/`. Pushing a `v*` tag triggers `.github/workflows/release.yml`, which enforces version parity, runs server and frontend checks, builds and packages the extension, generates a SLSA build provenance attestation, and publishes the GitHub Release.

## Security Disclosures

If you discover a security vulnerability, please do not disclose it in a public issue. Refer to [SECURITY.md](SECURITY.md) to report security concerns privately.

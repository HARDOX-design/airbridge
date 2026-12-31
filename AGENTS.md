# Repository Guidelines

## Supported Node.js Versions

- **Node.js**: `>=20` (declared in `engines.node` across `package.json`, `server/package.json`, and `frontend/package.json`).
- **CI Matrix**: GitHub Actions (`.github/workflows/ci.yml`) tests both **Node.js 20** and **Node.js 22** for the `server` and `frontend` jobs.

## Local Verification

Before opening or updating a pull request, run the exact checks executed by `.github/workflows/ci.yml` to preserve parity with CI. If dependencies are not yet installed, install them cleanly first (`npm ci --ignore-scripts` at the repository root, in `frontend/`, and in `server/`).

### Root Non-Frontend Lint, Format & Syntax Checks

```bash
npm ci --ignore-scripts
npm run check:syntax
npm run lint:non-frontend
npm run format:check
npm audit --audit-level=high
node --test scripts/check-syntax.test.mjs
```

- `npm ci --ignore-scripts`: Installs root `devDependencies` (`oxlint` and `prettier`) from `package-lock.json`.
- `npm run check:syntax`: Validates all authored JavaScript/CommonJS/ESM files across `bin/`, `server/`, `scripts/`, `tools/tray-helper/`, and `docs/` with `node --check`, and skips generated outputs (`frontend/dist/`, `server/public/`, `node_modules/`).
- `npm run lint:non-frontend`: Runs `oxlint --deny-warnings` across `bin/`, `server/`, `scripts/`, `tools/tray-helper/`, and `docs/` using root `.oxlintrc.json`; must exit 0 with 0 warnings and 0 errors.
- `npm run format:check`: Runs Prettier (`--check`) across non-frontend `.js`, `.cjs`, and `.mjs` files in `bin/`, `server/`, `scripts/`, `tools/tray-helper/`, and `docs/` using `.prettierrc.json` and `.prettierignore` (run `npm run format` to auto-format).
- `npm audit --audit-level=high`: Audits root dependencies for high or critical vulnerabilities (`non-frontend-lint` job in CI).
- `node --test scripts/check-syntax.test.mjs`: Runs the syntax checker unit tests.

### Frontend (`frontend/`)

```bash
cd frontend
npm run typecheck
npm run lint
npm run build
npm audit --audit-level=high
npm test # requires Node.js 22 for native TypeScript (.test.ts) execution
npm run test:contrast
npm run test:scrollable
npm run test:target-size
npm run test:a11y-flows
npm run test:live-regions
npm run test:incoming-modal
npm run test:command-palette
npm run test:pairing-stage
npm run test:drag-drop
npm run test:docs-a11y
npm run test:undo-flows
npm run test:browser-suites
```

- `npm run typecheck`: Runs `tsc -b --noEmit` to typecheck all referenced TypeScript projects (`tsconfig.app.json`, `tsconfig.node.json`, and `tsconfig.test.json`).
- `npm run lint`: Runs `oxlint --deny-warnings` with strict React correctness rules (`react/rules-of-hooks`, `react/refs`, `react/immutability`, `react/purity`, `react-hooks/exhaustive-deps`, `react/set-state-in-effect` at `error` level); must exit 0 with 0 warnings and 0 errors.
- `npm run build`: Runs `tsc -b && vite build` to verify the production bundle builds cleanly.
- `npm audit --audit-level=high`: Audits frontend dependencies for high or critical vulnerabilities (`frontend` job in CI, matching the `server` audit check).
- `npm test`: Runs all frontend TypeScript unit test suites (`node --test test/*.test.ts`); requires Node.js 22 for native `.test.ts` execution (run on the Node 22 matrix leg of the `frontend` CI job).
- `npm run test:contrast`: Runs the Playwright light and dark accessibility contrast audit (`contrast` job in CI).
- `npm run test:scrollable`: Runs the Playwright scrollable-region keyboard accessibility audit (`contrast` job in CI).
- `npm run test:target-size`: Runs the Playwright touch/pointer target-size accessibility audit (`contrast` job in CI).
- `npm run test:a11y-flows`: Runs all 14 Playwright accessibility flow suites concurrently via `test/run-a11y-flows.mjs` (backed by `test/run-playwright-suites.mjs`) with continue-on-failure summary reporting (default concurrency 2; override with `A11Y_FLOWS_CONCURRENCY` or `PLAYWRIGHT_SUITES_CONCURRENCY`, e.g., `A11Y_FLOWS_CONCURRENCY=1` for serial debugging; `contrast` job in CI).
- `npm run test:live-regions`: Runs the Playwright suite for colocated live-region and `LiveAnnouncerProvider` announcements (`test/colocatedLiveRegions.test.mjs`; `contrast` job in CI).
- `npm run test:incoming-modal`: Runs the Playwright suite for `IncomingTransferModal` (`contrast` job in CI).
- `npm run test:command-palette`: Runs the Playwright suite for `CommandPaletteModal` sub-menus, ring picker, and non-host `OfficeSecuritySettingsModal` guards (`contrast` job in CI).
- `npm run test:pairing-stage`: Runs the Playwright suite for `FirstRunPairingStage` and `DevicePairingQR` 6-digit pairing codes, TLS fingerprint, and guided recovery drawer (`contrast` job in CI).
- `npm run test:drag-drop`: Runs the Playwright suite for `DragDropPortal` visibility, peer-chat dropzone handoff, and window blur cleanup (`contrast` job in CI).
- `npm run test:docs-a11y`: Runs all 3 docs Playwright suites (`test/docs-a11y.audit.mjs`, `test/docs-landing-a11y.audit.mjs`, and `test/docs-mobile-handoff.test.mjs`) concurrently via `test/run-playwright-suites.mjs` with isolated Vite caches and continue-on-failure summary reporting (default concurrency 2; override with `PLAYWRIGHT_SUITES_CONCURRENCY` or `A11Y_FLOWS_CONCURRENCY`; `contrast` job in CI).
- `npm run test:undo-flows`: Runs all 3 undo/toast Playwright suites for `ConfirmModal`, `PeerChat`, `UniversalClipboard`, and `RoomDirectoryCard` destructive guards/undo flows (`test/destructiveGuardsAndUndo.test.mjs`), the docked Undo pill across desktop and mobile viewports (`test/dockedUndoPill.test.mjs`), and the docked Toast pill (`test/dockedToastPill.test.mjs`) concurrently via `test/run-playwright-suites.mjs` with isolated Vite caches and continue-on-failure summary reporting (default concurrency 2; override with `PLAYWRIGHT_SUITES_CONCURRENCY` or `A11Y_FLOWS_CONCURRENCY`; `contrast` job in CI).
- `npm run test:browser-suites`: Auto-discovers and runs all remaining `frontend/test/*.test.mjs` and `frontend/test/*.audit.mjs` Playwright suites not already wired into a dedicated `test:*` script in `frontend/package.json` or `A11Y_FLOW_SUITES` in `test/run-a11y-flows.mjs` (currently `test/directDropBatchSession.test.mjs`, `test/directDropRelayRace.test.mjs`, `test/docs-landing-demo.test.mjs`, `test/saveFolderPicker.test.mjs`, and `test/systemAboutManualRestart.test.mjs`; verified by `frontend/test/browserSuiteDiscovery.test.ts`) concurrently via `test/run-browser-suites.mjs` (default concurrency 2; override with `BROWSER_SUITES_CONCURRENCY`; `contrast` job in CI). Name new standalone Playwright suites `frontend/test/*.test.mjs` (or `*.audit.mjs`) so CI picks them up automatically without editing `.github/workflows/ci.yml`; non-test helpers and runners must avoid those suffixes.

### Server (`server/`)

```bash
cd server
npm run check
npm run lint
npm test
npm audit --audit-level=high
cd ..
npm run test:cli
```

- `npm run check`: Runs `node --check` across all JS source and test files in `server/`.
- `npm run test:cli`: Runs the CLI receive test suite under `bin/test/` from the repository root (`cd bin && node --test`); requires installed `server/` dependencies (`cd server && npm ci --ignore-scripts`).

### Go Backend (`server-go/`)

```bash
cd server-go
test -z "$(gofmt -l .)"
go vet ./...
GOOS=windows GOARCH=amd64 go vet ./...
GOOS=darwin GOARCH=arm64 go vet ./...
(
  STAGE_DIR="internal/embedui/web"
  trap 'rm -rf "$STAGE_DIR"' EXIT
  rm -rf "$STAGE_DIR"
  mkdir -p "$STAGE_DIR"
  printf '<!doctype html>\n' > "$STAGE_DIR/index.html"
  go vet -tags embed_ui ./...
)
go test -race -v ./...
```

- Matches the `server-go` CI job (Go `1.25` from `server-go/go.mod`, zero third-party dependencies).
- `gofmt -l .`: Fails if any Go file under `server-go/` is unformatted (run `gofmt -w .` to format).
- `go vet ./...`, `GOOS=windows GOARCH=amd64 go vet ./...`, and `GOOS=darwin GOARCH=arm64 go vet ./...`: Verifies host and cross-platform build-tagged files (`diskinfo_windows.go`, `diskinfo_unix.go`).
- `go vet -tags embed_ui ./...`: Verifies `internal/embedui/embed_all.go` with a temporary `internal/embedui/web/index.html` placeholder cleaned up via `trap`.
- `go test -race -v ./...`: Runs all Go unit tests with the race detector enabled.

### Go Releases (`server-go/`)

```bash
cd server-go
go test -race ./...
cd ..
bash -n server-go/scripts/build.sh
bash -n server-go/scripts/build-target.sh
shellcheck server-go/scripts/build.sh server-go/scripts/build-target.sh
npm --prefix frontend ci --ignore-scripts
npm --prefix frontend run build
VERSION=2.0.0-beta.2 PUBLIC_SRC="$PWD/server/public" ./server-go/scripts/build.sh
(cd server-go/dist && sha256sum -c SHA256SUMS.txt)
```

- `go test -race ./...`: Runs the full Go unit and integration test suite with the race detector enabled (matching the `verify` job in `.github/workflows/release-go.yml`).
- `npm --prefix frontend run build`: Produces the React bundle at `server/public/` required by `-tags embed_ui`.
- `server-go/scripts/build.sh`: Stages `server/public/` into `server-go/internal/embedui/web/` (cleaned up on exit), cross-compiles all five `CGO_ENABLED=0` standalone targets (`macos-arm64`, `macos-x64`, `linux-arm64`, `linux-x64`, `windows-x64`) with `-tags embed_ui -trimpath` and version `-ldflags`, packages each archive, and writes sorted `SHA256SUMS.txt` entries (`sha256sum`, with `shasum -a 256` fallback on macOS). To build and smoke-test a single native binary locally (matching the `build` matrix in `.github/workflows/release-go.yml`), stage `server/public/` into `server-go/internal/embedui/web/`, build with `CGO_ENABLED=0 go build -tags embed_ui -trimpath -ldflags="-s -w -X github.com/ursishant/airbridge/server-go/internal/config.Version=<version>" -o /tmp/airbridge-go ./cmd/airbridge`, run with `PORT=5059 DISABLE_HTTPS=1 AUTO_OPEN=false AIRBRIDGE_DISABLE_AUTO_UPDATE=1`, and verify `GET /api/info`, `GET /`, `GET /join`, and `GET /api/update/status` (exact `currentVersion` match).
- `.github/workflows/release-go.yml` is the sole Go release workflow. It triggers on `go-beta-*` tag pushes (mapping `go-beta-<N>` to strict semver `2.0.0-beta.<N>`) and `workflow_dispatch` (enforcing strict semver `version` and verifying that `release_tag` exists with `isPrerelease == true` before SLSA provenance attestation and upload), runs native builds and smoke tests across all five targets, merges and verifies checksums, and publishes Go pre-releases without modifying `.github/workflows/release.yml`.

### CLI & Script Checks

```bash
node scripts/check-syntax.mjs bin scripts tools/tray-helper
node scripts/check-docs-parity.mjs
node scripts/generate-installers.mjs --check
node --test scripts/check-syntax.test.mjs
node --test scripts/check-docs-parity.test.mjs
node --test scripts/release-scripts.test.mjs
node --test scripts/standalone-entry.test.mjs
node --test scripts/install-scripts.test.mjs
node --test scripts/detect-ci-changes.test.mjs
node tools/tray-helper/build.mjs --target linux-x64 --out "$(mktemp -d)/airbridge-tray"
```

Native macOS and Windows tray helper compile checks (run on their respective OS):

```bash
# macOS (Apple clang with -Wall -Wextra -Werror)
node tools/tray-helper/build.mjs --target macos-arm64 --out "$(mktemp -d)/airbridge-tray"
node tools/tray-helper/build.mjs --target macos-x64 --out "$(mktemp -d)/airbridge-tray"

# Windows (MinGW gcc with -Wall -Wextra -Werror or MSVC cl with /W4 /WX)
node tools/tray-helper/build.mjs --target windows-x64 --out "$(mktemp -d)/airbridge-tray.exe"
```

- Runs in the `cli` CI job to verify CLI, script, and `tools/tray-helper/` syntax, docs and Go parity (`npm run check:docs-parity`), syntax and docs parity checker unit tests, release version-parity tests, `scripts/standalone-node-runtime.json` manifest validation, standalone entrypoint unit tests (also runnable together via `npm run test:scripts`), and native Linux tray helper compilation (`-Wall -Wextra -Werror`). The `cli` CI job also runs the `Standalone Toolchain` checks below.
- The `tray-helper-native` CI job compiles `macos-arm64` and `macos-x64` on `macos-latest` and `windows-x64` on `windows-latest` on `push` to `main` and `pull_request` events only when `tools/tray-helper/*` or `.github/workflows/ci.yml` changes (failing open if the base or before commit SHA is unavailable).

### Workflow Lint

If modifying `.github/workflows/` or `.github/actions/`:

```bash
actionlint
zizmor --strict-collection --collect=all .
```

- Matches the `workflow-lint` CI job (`raven-actions/actionlint` and `zizmorcore/zizmor-action` with `collect: all` and `strict-collection: true`); both commands must exit 0 with zero errors or warnings.
- Note: Inline bash inside `.github/actions/*/action.yml` is not covered by `git ls-files -z '*.sh'` in `.github/workflows/ci.yml` or `.githooks/pre-commit`, and cannot be run directly outside GitHub Actions without a local runner tool.

### Standalone Toolchain

If modifying `tools/standalone/`, `scripts/standalone-node-runtime.json`, or standalone release workflows (`.github/workflows/reusable-build-standalone.yml`, `.github/workflows/build-standalone.yml`, and `.github/workflows/release.yml`):

```bash
npm --prefix tools/standalone ci --ignore-scripts --no-audit --no-fund
npm --prefix tools/standalone audit --audit-level=high
./tools/standalone/node_modules/esbuild/bin/esbuild --version
node ./tools/standalone/node_modules/postject/dist/cli.js --help >/dev/null
```

- Runs in the `cli` CI job to verify the locked `esbuild` and `postject` toolchain installs cleanly under `--ignore-scripts`, passes `npm audit`, and resolves the platform `esbuild` binary without lifecycle scripts.
- Keep `scripts/standalone-node-runtime.json` pinned to a single Node 20.x patch version with official SHA-256 digests for `darwin-arm64.tar.xz`, `darwin-x64.tar.xz`, `linux-x64.tar.xz`, and `win-x64.zip` (validated by `node --test scripts/release-scripts.test.mjs` in the `cli` CI job).

### Shell Scripts

```bash
set -euo pipefail
sh_scripts=()
while IFS= read -r -d '' script; do
  sh_scripts+=("$script")
done < <(git ls-files -z '*.sh')
if [ "${#sh_scripts[@]}" -eq 0 ]; then
  echo "error: no tracked *.sh scripts found" >&2
  exit 1
fi
scripts=(.githooks/pre-commit "${sh_scripts[@]}")
for script in "${scripts[@]}"; do
  shebang=$(head -n 1 "$script")
  case "$shebang" in
    *bash*)
      bash -n "$script"
      ;;
    *)
      sh -n "$script"
      ;;
  esac
done
shellcheck "${scripts[@]}"
```

- Runs in the `workflow-lint` CI job to verify syntax (`bash -n` for Bash scripts, `sh -n` for POSIX scripts) and static analysis (`shellcheck`) across all tracked `*.sh` scripts and `.githooks/pre-commit`.

### Docker

Run the fast static checks on every change (always executed by the `docker` CI job):

```bash
docker compose config --quiet
docker buildx build --check .
```

When modifying `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `package.json`, `server/`, `frontend/`, `bin/lib/`, or `.github/workflows/ci.yml` (or before merging to `main`), also run the full `linux/amd64` build and `/api/info` container smoke test:

```bash
docker buildx build --platform linux/amd64 --load -t airbridge:ci-smoke .
docker run -d --name airbridge-ci-smoke -p 127.0.0.1:5050:5050 airbridge:ci-smoke
# Poll http://127.0.0.1:5050/api/info for HTTP 200 (runs as USER node)
curl --fail --silent --show-error --retry 30 --retry-delay 1 --retry-all-errors http://127.0.0.1:5050/api/info
docker exec airbridge-ci-smoke id -un
docker rm -f airbridge-ci-smoke
```

- `docker compose config --quiet` and `docker buildx build --check .` run unconditionally in the `docker` CI job so branch protection always receives a check status.
- The full `linux/amd64` build and `/api/info` smoke test run automatically on every `push` to `main` and on pull requests touching watched container paths.

### Release Checks

Before tagging a `v*` release (`.github/workflows/release.yml`):

```bash
npm run check:versions -- --tag v<version>
```

## Git Hooks

Enable the repository-tracked pre-commit hook once per clone:

```bash
npm run hooks:install
```

This runs `git config core.hooksPath .githooks`. On `git commit`, `.githooks/pre-commit` runs `node --check`, `oxlint --deny-warnings`, and `prettier --check` (when root `node_modules` is installed via `npm ci --ignore-scripts`) on staged non-frontend `.js`/`.cjs`/`.mjs` files under `bin/`, `server/`, `scripts/`, `tools/tray-helper/`, and `docs/` (while still running `node --check` on other staged non-frontend JS files), validates staged shell scripts (`*.sh`, `*.command`, and `.githooks/pre-commit`) with `bash -n`/`sh -n` and `shellcheck` (when installed locally), checks staged `server-go/*.go` files with `gofmt -l` and runs `go vet ./...` in `server-go/` (when `gofmt` and `go` are installed locally, printing a notice and skipping otherwise), and runs `npm --prefix frontend run typecheck` followed by `npm --prefix frontend run lint` when non-dist files under `frontend/` are staged (requiring `frontend/node_modules`; install with `npm --prefix frontend ci --ignore-scripts`). The hook uses portable POSIX `sh` (`#!/usr/bin/env sh`) and works on macOS, Linux, and Windows via Git Bash.

## Conventions

- Follow `.editorconfig` formatting rules (UTF-8, LF line endings, 2-space indentation, final newline).
- Use clear, conventional commit messages without emojis.
- Keep server tests compatible with both Node.js 20 and Node.js 22 (avoid bare directory arguments to `node --test`).

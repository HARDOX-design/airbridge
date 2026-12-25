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
- `npm run check:syntax`: Validates all authored JavaScript/CommonJS/ESM files across `bin/`, `server/`, and `scripts/` with `node --check`, and skips generated outputs (`frontend/dist/`, `server/public/`, `node_modules/`).
- `npm run lint:non-frontend`: Runs `oxlint --deny-warnings` across `bin/`, `server/`, and `scripts/` using root `.oxlintrc.json`; must exit 0 with 0 warnings and 0 errors.
- `npm run format:check`: Runs Prettier (`--check`) across non-frontend `.js`, `.cjs`, and `.mjs` files using `.prettierrc.json` and `.prettierignore` (run `npm run format` to auto-format).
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
npm run test:incoming-modal
npm run test:command-palette
npm run test:pairing-stage
```

- `npm run typecheck`: Runs `tsc -b --noEmit` to typecheck all referenced TypeScript projects (`tsconfig.app.json`, `tsconfig.node.json`, and `tsconfig.test.json`).
- `npm run lint`: Runs `oxlint --deny-warnings` with strict React correctness rules (`react/rules-of-hooks`, `react/refs`, `react/immutability`, `react/purity`, `react-hooks/exhaustive-deps`, `react/set-state-in-effect` at `error` level); must exit 0 with 0 warnings and 0 errors.
- `npm run build`: Runs `tsc -b && vite build` to verify the production bundle builds cleanly.
- `npm audit --audit-level=high`: Audits frontend dependencies for high or critical vulnerabilities (`frontend` job in CI, matching the `server` audit check).
- `npm test`: Runs all frontend TypeScript unit test suites (`node --test test/*.test.ts`); requires Node.js 22 for native `.test.ts` execution (run on the Node 22 matrix leg of the `frontend` CI job).
- `npm run test:contrast`: Runs the Playwright light and dark accessibility contrast audit (`contrast` job in CI).
- `npm run test:scrollable`: Runs the Playwright scrollable-region keyboard accessibility audit (`contrast` job in CI).
- `npm run test:target-size`: Runs the Playwright touch/pointer target-size accessibility audit (`contrast` job in CI).
- `npm run test:a11y-flows`: Runs the Playwright colocated live-region accessibility flow suite (`contrast` job in CI).
- `npm run test:incoming-modal`: Runs the Playwright suite for `IncomingTransferModal` (`contrast` job in CI).
- `npm run test:command-palette`: Runs the Playwright suite for `CommandPaletteModal` sub-menus, ring picker, and non-host `OfficeSecuritySettingsModal` guards (`contrast` job in CI).
- `npm run test:pairing-stage`: Runs the Playwright suite for `FirstRunPairingStage` and `DevicePairingQR` 6-digit pairing codes, TLS fingerprint, and guided recovery drawer (`contrast` job in CI).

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

### CLI & Script Checks

```bash
node scripts/check-syntax.mjs bin scripts
node --test scripts/check-syntax.test.mjs
node --test scripts/release-scripts.test.mjs
```

- Runs in the `cli` CI job to verify CLI and script syntax, syntax checker unit tests, release version-parity tests, and `scripts/standalone-node-runtime.json` manifest validation. The `cli` CI job also runs the `Standalone Toolchain` checks below.

### Workflow Lint

If modifying `.github/workflows/`:

```bash
actionlint
zizmor --strict-collection --collect=workflows .
```

- Matches the `workflow-lint` CI job (`raven-actions/actionlint` and `zizmorcore/zizmor-action` with `collect: workflows` and `strict-collection: true`); both commands must exit 0 with zero errors or warnings.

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
for script in AirBridge.app/Contents/MacOS/AirBridge install-service.sh start.sh uninstall-service.sh; do
  bash -n "$script"
done
sh -n .githooks/pre-commit
shellcheck .githooks/pre-commit AirBridge.app/Contents/MacOS/AirBridge install-service.sh start.sh uninstall-service.sh
```

- Runs in the `workflow-lint` CI job to verify syntax (`bash -n` for Bash scripts, `sh -n` for `.githooks/pre-commit`) and static analysis (`shellcheck`) across all tracked shell scripts.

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

This runs `git config core.hooksPath .githooks`. On `git commit`, `.githooks/pre-commit` runs `node --check`, `oxlint --deny-warnings`, and `prettier --check` (when root `node_modules` is installed via `npm ci --ignore-scripts`) on staged non-frontend `.js`/`.cjs`/`.mjs` files, validates staged shell scripts (`*.sh`, `*.command`, and `.githooks/pre-commit`) with `bash -n`/`sh -n` and `shellcheck` (when installed locally), and runs `npm --prefix frontend run typecheck` followed by `npm --prefix frontend run lint` when non-dist files under `frontend/` are staged (requiring `frontend/node_modules`; install with `npm --prefix frontend ci --ignore-scripts`). The hook uses portable POSIX `sh` (`#!/usr/bin/env sh`) and works on macOS, Linux, and Windows via Git Bash.

## Conventions

- Follow `.editorconfig` formatting rules (UTF-8, LF line endings, 2-space indentation, final newline).
- Use clear, conventional commit messages without emojis.
- Keep server tests compatible with both Node.js 20 and Node.js 22 (avoid bare directory arguments to `node --test`).

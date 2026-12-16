# Repository Guidelines

## Local Verification

Before opening or updating a pull request, run the exact checks executed by `.github/workflows/ci.yml` to preserve parity with CI. If dependencies are not yet installed, install them cleanly first (`npm ci --ignore-scripts` in `frontend/` and `server/`).

### Frontend (`frontend/`)

Before opening a pull request or after making changes to `frontend/`, run the following checks from the `frontend/` directory:

```bash
npm run typecheck
npm run lint
npm run build
```

- `npm run typecheck`: Runs `tsc -b --noEmit` to typecheck all referenced TypeScript projects (`tsconfig.app.json` and `tsconfig.node.json`).
- `npm run lint`: Runs `oxlint` to check for lint issues.
- `npm run build`: Runs `tsc -b && vite build` to verify the production bundle builds cleanly.

### Server (`server/`)

Before opening a pull request or after making changes to `server/`, run:

```bash
node -c index.js
npm test
npm audit --audit-level=high
```

- `node -c index.js`: Verifies backend syntax.
- `npm test`: Runs the server test suite.
- `npm audit --audit-level=high`: Audits server dependencies for high and critical advisories.

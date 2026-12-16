# Repository Guidelines

## Supported Node.js Versions

- **Node.js**: `>=20` (declared in `engines.node` across `package.json`, `server/package.json`, and `frontend/package.json`).
- **CI Matrix**: GitHub Actions (`.github/workflows/ci.yml`) tests both **Node.js 20** and **Node.js 22** for the `server` and `frontend` jobs.

## Local Verification

Before opening or updating a pull request, run the exact checks executed by `.github/workflows/ci.yml` to preserve parity with CI. If dependencies are not yet installed, install them cleanly first (`npm ci --ignore-scripts` in `frontend/` and `server/`).

### Frontend (`frontend/`)

```bash
cd frontend
npm run typecheck
npm run lint
npm run build
```

- `npm run typecheck`: Runs `tsc -b --noEmit` to typecheck all referenced TypeScript projects (`tsconfig.app.json` and `tsconfig.node.json`).
- `npm run lint`: Runs `oxlint` to check for lint issues.
- `npm run build`: Runs `tsc -b && vite build` to verify the production bundle builds cleanly.

### Server (`server/`)

```bash
cd server
node -c index.js
npm test
npm audit --audit-level=high
```

## Conventions

- Use clear, conventional commit messages without emojis.
- Keep server tests compatible with both Node.js 20 and Node.js 22 (avoid bare directory arguments to `node --test`).

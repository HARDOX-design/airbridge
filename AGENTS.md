# Repository Guidelines

## Supported Node.js Versions

- **Node.js**: `>=20` (declared in `engines.node` across `package.json`, `server/package.json`, and `frontend/package.json`).
- **CI Matrix**: GitHub Actions (`.github/workflows/ci.yml`) tests both **Node.js 20** and **Node.js 22** for the `server` and `frontend` jobs.

## Local CI Parity Checks

Run these commands locally before opening or updating a pull request to match `.github/workflows/ci.yml`:

### Server (`server/`)

```bash
cd server
npm ci --ignore-scripts
npm test
node -c index.js
```

### Frontend (`frontend/`)

```bash
cd frontend
npm ci --ignore-scripts
npx tsc --noEmit
npm run lint
npm run build
```

## Conventions

- Use clear, conventional commit messages without emojis.
- Keep server tests compatible with both Node.js 20 and Node.js 22 (avoid bare directory arguments to `node --test`).

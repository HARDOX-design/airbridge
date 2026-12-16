# Repository Guidelines

## Local Verification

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
```

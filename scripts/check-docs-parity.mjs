#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const FRONTEND_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --root');
      }
      options.root = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-docs-parity.mjs [--root <dir>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function extractLocalImagePaths(markdown) {
  const results = [];
  const mdImagePattern = /!\[[^\]]*\]\(([^)\r\n]+)\)/g;
  for (const match of markdown.matchAll(mdImagePattern)) {
    const rawTarget = match[1].trim().split(/\s+/)[0];
    results.push(rawTarget);
  }

  const htmlImgPattern = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const match of markdown.matchAll(htmlImgPattern)) {
    results.push(match[1].trim());
  }

  return results.filter((target) => {
    if (!target) {
      return false;
    }
    const lower = target.toLowerCase();
    return (
      !lower.startsWith('http://') &&
      !lower.startsWith('https://') &&
      !lower.startsWith('data:')
    );
  });
}

function checkDocImages(rootDir, docRelPaths, failures) {
  const rootPrefix = rootDir.endsWith(path.sep)
    ? rootDir
    : `${rootDir}${path.sep}`;

  for (const docRelPath of docRelPaths) {
    const docFullPath = path.join(rootDir, docRelPath);
    if (!fs.existsSync(docFullPath)) {
      failures.push(`Missing documentation file: ${docRelPath}`);
      continue;
    }

    const content = fs.readFileSync(docFullPath, 'utf8');
    const docDir = path.dirname(docFullPath);
    const imageTargets = extractLocalImagePaths(content);

    for (const rawTarget of imageTargets) {
      const cleaned = rawTarget.split('#')[0].split('?')[0];
      if (!cleaned) {
        continue;
      }
      const resolved = path.resolve(docDir, cleaned);
      if (resolved !== rootDir && !resolved.startsWith(rootPrefix)) {
        failures.push(
          `${docRelPath}: image path escapes repository root: ${rawTarget}`,
        );
        continue;
      }
      if (!fs.existsSync(resolved)) {
        failures.push(
          `${docRelPath}: referenced image does not exist: ${rawTarget}`,
        );
      }
    }
  }
}

function collectFilesRecursive(dirPath, extensions, out) {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(fullPath, extensions, out);
    } else if (entry.isFile()) {
      if (extensions.has(path.extname(entry.name).toLowerCase())) {
        out.push(fullPath);
      }
    }
  }
}

function checkStaleReferences(rootDir, failures) {
  const readmePath = path.join(rootDir, 'README.md');
  if (fs.existsSync(readmePath)) {
    const readme = fs.readFileSync(readmePath, 'utf8');
    if (/\bon the go\b/i.test(readme) || /on-the-go-modal/i.test(readme)) {
      failures.push(
        'README.md: contains stale reference to removed "On The Go" modal',
      );
    }
    if (/\bup to 50 peers\b/i.test(readme)) {
      failures.push(
        'README.md: contains conflicting "Up to 50 Peers" limit (expected "Unlimited or 1-100 Peers")',
      );
    }
  }

  const frontendSrcDir = path.join(rootDir, 'frontend', 'src');
  if (fs.existsSync(frontendSrcDir)) {
    const files = [];
    collectFilesRecursive(frontendSrcDir, FRONTEND_EXTENSIONS, files);
    const staleFrontendPatterns = [
      {
        regex: /\bon the go\b/i,
        label: '"On The Go" modal reference',
      },
      {
        regex: /hotspot\s*\/\s*usb cable mode/i,
        label: '"Hotspot / USB Cable mode" reference',
      },
      {
        regex: /hotspot mode\s*\/\s*usb cable/i,
        label: '"Hotspot Mode / USB Cable" reference',
      },
    ];

    for (const filePath of files) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = toPosix(path.relative(rootDir, filePath));
      for (const { regex, label } of staleFrontendPatterns) {
        if (regex.test(content)) {
          failures.push(`${rel}: contains stale ${label}`);
        }
      }
    }
  }
}

function normalizeRoutePath(routePath) {
  return routePath
    .trim()
    .replace(/\{[^/}]+\}/g, '{}')
    .replace(/:([A-Za-z0-9_]+)/g, '{}');
}

function extractRegisteredGoRoutes(rootDir) {
  const httpapiDir = path.join(rootDir, 'server-go', 'internal', 'httpapi');
  if (!fs.existsSync(httpapiDir)) {
    return [];
  }

  const routes = [];
  const entries = fs.readdirSync(httpapiDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const routePattern =
    /\.Handle(?:Func)?\(\s*"(?:([A-Z]+)\s+)?(\/api\/[^"]*)"/g;

  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith('.go') ||
      entry.name.endsWith('_test.go')
    ) {
      continue;
    }
    const fullPath = path.join(httpapiDir, entry.name);
    const content = fs.readFileSync(fullPath, 'utf8');
    const rel = toPosix(path.relative(rootDir, fullPath));

    for (const match of content.matchAll(routePattern)) {
      const method = match[1] || null;
      const rawPath = match[2];
      // Skip the catch-all unmatched /api/ fallback handler.
      if (rawPath === '/api/' && !method) {
        continue;
      }
      routes.push({
        method,
        rawPath,
        normalizedPath: normalizeRoutePath(rawPath),
        file: rel,
      });
    }
  }

  return routes;
}

function extractNotPortedSection(markdown) {
  const lines = markdown.split(/\r?\n/);
  let inSection = false;
  const sectionLines = [];

  for (const line of lines) {
    if (!inSection) {
      if (/^##\s+Not Ported Yet\b/i.test(line)) {
        inSection = true;
      }
      continue;
    }
    if (/^##\s+/.test(line)) {
      break;
    }
    sectionLines.push(line);
  }

  return sectionLines.join('\n');
}

function parseDocumentedRouteToken(token) {
  const trimmed = token.trim();
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx === -1) {
    if (!trimmed.startsWith('/api/')) {
      return null;
    }
    return { methods: null, path: trimmed };
  }

  const methodPart = trimmed.slice(0, spaceIdx).trim();
  const pathPart = trimmed.slice(spaceIdx + 1).trim();
  if (!pathPart.startsWith('/api/')) {
    return null;
  }

  const methods = methodPart
    .split(/[/|]/)
    .map((m) => m.trim().toUpperCase())
    .filter(Boolean);
  if (methods.length === 0 || !methods.every((m) => HTTP_METHODS.has(m))) {
    return null;
  }

  return { methods, path: pathPart };
}

function routeMatchesRegistered(docRoute, registered) {
  if (
    docRoute.methods !== null &&
    registered.method !== null &&
    !docRoute.methods.includes(registered.method)
  ) {
    return false;
  }

  const docPath = normalizeRoutePath(docRoute.path);
  if (docPath.endsWith('*')) {
    const prefix = docPath.slice(0, -1);
    return registered.normalizedPath.startsWith(prefix);
  }

  if (registered.normalizedPath === docPath) {
    return true;
  }

  if (
    registered.normalizedPath.endsWith('/') &&
    docPath.startsWith(registered.normalizedPath)
  ) {
    return true;
  }

  return false;
}

function checkGoParity(rootDir, failures) {
  const goReadmePath = path.join(rootDir, 'server-go', 'README.md');
  if (!fs.existsSync(goReadmePath)) {
    return;
  }

  const goReadme = fs.readFileSync(goReadmePath, 'utf8');
  const notPortedSection = extractNotPortedSection(goReadme);
  if (!notPortedSection) {
    return;
  }

  const registeredRoutes = extractRegisteredGoRoutes(rootDir);
  const codeSpanPattern = /`([^`]+)`/g;

  for (const match of notPortedSection.matchAll(codeSpanPattern)) {
    const rawToken = match[1].trim();
    const parsed = parseDocumentedRouteToken(rawToken);
    if (!parsed) {
      continue;
    }

    const matched = registeredRoutes.find((reg) =>
      routeMatchesRegistered(parsed, reg),
    );
    if (matched) {
      failures.push(
        `server-go/README.md: "Not Ported Yet" lists "${rawToken}", which is already registered in ${matched.file} (${matched.method ? `${matched.method} ` : ''}${matched.rawPath})`,
      );
    }
  }

  const trayGoPath = path.join(
    rootDir,
    'server-go',
    'internal',
    'tray',
    'tray.go',
  );
  if (fs.existsSync(trayGoPath) && /\btray\b/i.test(notPortedSection)) {
    failures.push(
      'server-go/README.md: "Not Ported Yet" mentions tray launching, which is implemented in server-go/internal/tray/tray.go',
    );
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const failures = [];

  checkDocImages(options.root, ['README.md', 'server-go/README.md'], failures);
  checkStaleReferences(options.root, failures);
  checkGoParity(options.root, failures);

  if (failures.length > 0) {
    console.error(`Docs parity check failed (${failures.length} error(s)):`);
    for (const failure of failures) {
      console.error(`- ${failure}`);
    }
    process.exit(1);
  }

  console.log('Docs parity check passed.');
}

try {
  main();
} catch (error) {
  console.error(`Docs parity check error: ${error.message}`);
  process.exit(1);
}

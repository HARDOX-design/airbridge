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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripYamlComment(line) {
  if (/^\s*#/.test(line)) {
    return '';
  }
  return line.replace(/\s+#[^"']*$/, '');
}

function tokenizeCommand(raw) {
  const tokens = [];
  const tokenPattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of raw.matchAll(tokenPattern)) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function extractYamlJobBlock(yamlContent, jobName) {
  const lines = yamlContent.split(/\r?\n/);
  let inJobs = false;
  let inTargetJob = false;
  const blockLines = [];
  const jobHeaderPattern = new RegExp(
    `^  ${escapeRegExp(jobName)}:\\s*(#.*)?$`,
  );

  for (const line of lines) {
    if (!inJobs) {
      if (/^jobs:\s*(#.*)?$/.test(line)) {
        inJobs = true;
      }
      continue;
    }

    if (!inTargetJob) {
      if (/^\S/.test(line) && !/^\s*#/.test(line)) {
        inJobs = false;
        continue;
      }
      if (jobHeaderPattern.test(line)) {
        inTargetJob = true;
      }
      continue;
    }

    if (
      (/^\S/.test(line) && !/^\s*#/.test(line)) ||
      /^  [A-Za-z0-9_-]+:\s*(#.*)?$/.test(line)
    ) {
      break;
    }

    blockLines.push(line);
  }

  return blockLines.join('\n');
}

function extractCliScriptCommands(ciYaml) {
  const cliBlock = extractYamlJobBlock(ciYaml, 'cli');
  if (!cliBlock) {
    return [];
  }

  const commands = new Set();
  const scriptTokenPattern = /^(?:\.\/)?(scripts\/[A-Za-z0-9._/-]+\.mjs)$/;

  for (const rawLine of cliBlock.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine).trim();
    if (!cleaned) {
      continue;
    }

    const commandLine = cleaned.replace(/^run:\s*/, '').trim();
    if (!commandLine || commandLine === '|' || commandLine === '>') {
      continue;
    }

    const tokens = tokenizeCommand(commandLine);
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] !== 'node') {
        continue;
      }
      if (tokens[i + 1] === '--test') {
        for (let j = i + 2; j < tokens.length; j += 1) {
          const scriptMatch = tokens[j].match(scriptTokenPattern);
          if (scriptMatch) {
            commands.add(`node --test ${scriptMatch[1]}`);
          } else if (tokens[j].startsWith('&&') || tokens[j].startsWith(';')) {
            break;
          }
        }
      } else if (tokens[i + 1]) {
        const scriptMatch = tokens[i + 1].match(scriptTokenPattern);
        if (scriptMatch) {
          commands.add(`node ${scriptMatch[1]}`);
        }
      }
    }
  }

  return [...commands].sort();
}

function extractReleaseGoScripts(releaseGoYaml) {
  const scripts = new Set();
  const scriptTokenPattern =
    /^(?:\.\/)?(server-go\/scripts\/[A-Za-z0-9._-]+\.sh)$/;

  for (const rawLine of releaseGoYaml.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine).trim();
    if (!cleaned) {
      continue;
    }
    for (const token of tokenizeCommand(cleaned)) {
      const match = token.match(scriptTokenPattern);
      if (match) {
        scripts.add(match[1]);
      }
    }
  }

  return [...scripts].sort();
}

function extractZizmorConfig(ciYaml) {
  const lines = ciYaml.split(/\r?\n/);
  let inZizmorStep = false;
  let inWithBlock = false;
  let withIndent = -1;
  let collect = null;
  let strictCollection = false;

  for (const rawLine of lines) {
    const cleaned = stripYamlComment(rawLine);
    if (!cleaned.trim()) {
      continue;
    }

    if (!inZizmorStep) {
      if (/^\s*(?:-\s*)?uses:\s*zizmorcore\/zizmor-action\b/.test(cleaned)) {
        inZizmorStep = true;
      }
      continue;
    }

    if (/^\s*-\s+/.test(cleaned)) {
      break;
    }

    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    if (!inWithBlock) {
      if (trimmed === 'with:') {
        inWithBlock = true;
        withIndent = indent;
      }
      continue;
    }

    if (indent <= withIndent) {
      break;
    }

    const collectMatch = trimmed.match(/^collect:\s*(.+)$/);
    if (collectMatch) {
      collect = collectMatch[1].trim().replace(/^["']|["']$/g, '');
      continue;
    }

    const strictMatch = trimmed.match(/^strict-collection:\s*(true|false)$/i);
    if (strictMatch) {
      strictCollection = strictMatch[1].toLowerCase() === 'true';
    }
  }

  if (!inZizmorStep) {
    return null;
  }

  return { collect, strictCollection };
}

function hasMatchingZizmorCommand(markdown, zizmorConfig) {
  for (const rawLine of markdown.split(/\r?\n/)) {
    if (!rawLine.includes('zizmor')) {
      continue;
    }

    const cleaned = rawLine.replace(/`/g, ' ').trim();
    const tokens = tokenizeCommand(cleaned);
    const zizmorIdx = tokens.indexOf('zizmor');
    if (zizmorIdx === -1) {
      continue;
    }

    const args = tokens.slice(zizmorIdx + 1);
    const hasStrict =
      !zizmorConfig.strictCollection || args.includes('--strict-collection');
    const hasCollect =
      !zizmorConfig.collect ||
      args.includes(`--collect=${zizmorConfig.collect}`) ||
      args.some(
        (token, idx) =>
          token === '--collect' && args[idx + 1] === zizmorConfig.collect,
      );
    const hasTarget = args.includes('.');

    if (hasStrict && hasCollect && hasTarget) {
      return true;
    }
  }

  return false;
}

function extractNonFrontendLintDirs(packageJson) {
  const dirs = new Set();
  const scripts = packageJson?.scripts;
  if (!scripts || typeof scripts !== 'object') {
    return [];
  }

  if (typeof scripts['lint:non-frontend'] === 'string') {
    const tokens = tokenizeCommand(scripts['lint:non-frontend']);
    for (const token of tokens.slice(1)) {
      if (token.startsWith('-')) {
        continue;
      }
      const normalized = token.replace(/^\.\//, '').replace(/\/+$/, '');
      if (normalized) {
        dirs.add(normalized);
      }
    }
  }

  if (typeof scripts['format:check'] === 'string') {
    const tokens = tokenizeCommand(scripts['format:check']);
    for (const token of tokens.slice(1)) {
      if (token.startsWith('-')) {
        continue;
      }
      const withoutPrefix = token.replace(/^\.\//, '');
      const baseDir = withoutPrefix.includes('/**')
        ? withoutPrefix.split('/**')[0]
        : withoutPrefix.replace(/\/+$/, '');
      if (baseDir && !baseDir.includes('*')) {
        dirs.add(baseDir);
      }
    }
  }

  return [...dirs].sort();
}

function hasNormalizedCommand(normalizedMarkdown, command) {
  const pattern = new RegExp(
    `(^|[\\s\`"'])${escapeRegExp(command)}($|[\\s\`"',;.)])`,
    'm',
  );
  return pattern.test(normalizedMarkdown);
}

function hasDocumentedDir(markdown, dir) {
  const escaped = escapeRegExp(dir);
  const backtickPattern = new RegExp(`\`${escaped}/?\``);
  const plainDirPattern = new RegExp(`(?:^|[\\s(])${escaped}/`, 'm');
  return backtickPattern.test(markdown) || plainDirPattern.test(markdown);
}

function checkCiDocsParity(rootDir, failures) {
  const ciYmlPath = path.join(rootDir, '.github', 'workflows', 'ci.yml');
  const releaseGoYmlPath = path.join(
    rootDir,
    '.github',
    'workflows',
    'release-go.yml',
  );
  const packageJsonPath = path.join(rootDir, 'package.json');
  const agentsPath = path.join(rootDir, 'AGENTS.md');
  const contributingPath = path.join(rootDir, 'CONTRIBUTING.md');

  const hasAgents = fs.existsSync(agentsPath);
  const hasContributing = fs.existsSync(contributingPath);
  const agentsRaw = hasAgents ? fs.readFileSync(agentsPath, 'utf8') : null;
  const agentsNormalized = agentsRaw
    ? agentsRaw
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/\s+/g, ' '))
        .join('\n')
    : null;
  const contributingRaw = hasContributing
    ? fs.readFileSync(contributingPath, 'utf8')
    : null;

  let reportedMissingAgents = false;
  let reportedMissingContributing = false;

  if (fs.existsSync(ciYmlPath)) {
    const ciYaml = fs.readFileSync(ciYmlPath, 'utf8');
    const cliCommands = extractCliScriptCommands(ciYaml);
    if (cliCommands.length > 0) {
      if (!hasAgents) {
        failures.push('Missing documentation file: AGENTS.md');
        reportedMissingAgents = true;
      } else {
        for (const cmd of cliCommands) {
          if (!hasNormalizedCommand(agentsNormalized, cmd)) {
            failures.push(
              `AGENTS.md: missing cli CI check "${cmd}" from .github/workflows/ci.yml`,
            );
          }
        }
      }
    }

    const zizmorConfig = extractZizmorConfig(ciYaml);
    if (zizmorConfig) {
      if (!hasContributing) {
        failures.push('Missing documentation file: CONTRIBUTING.md');
        reportedMissingContributing = true;
      } else if (!hasMatchingZizmorCommand(contributingRaw, zizmorConfig)) {
        const expectedParts = ['zizmor'];
        if (zizmorConfig.strictCollection) {
          expectedParts.push('--strict-collection');
        }
        if (zizmorConfig.collect) {
          expectedParts.push(`--collect=${zizmorConfig.collect}`);
        }
        expectedParts.push('.');
        failures.push(
          `CONTRIBUTING.md: missing "${expectedParts.join(' ')}" matching .github/workflows/ci.yml`,
        );
      }
    }
  }

  if (fs.existsSync(releaseGoYmlPath)) {
    const releaseGoYaml = fs.readFileSync(releaseGoYmlPath, 'utf8');
    const releaseGoScripts = extractReleaseGoScripts(releaseGoYaml);
    if (releaseGoScripts.length > 0) {
      if (!hasAgents) {
        if (!reportedMissingAgents) {
          failures.push('Missing documentation file: AGENTS.md');
        }
      } else {
        for (const scriptPath of releaseGoScripts) {
          if (!hasNormalizedCommand(agentsNormalized, scriptPath)) {
            failures.push(
              `AGENTS.md: missing Go release script "${scriptPath}" invoked by .github/workflows/release-go.yml`,
            );
          }
        }
      }
    }
  }

  if (fs.existsSync(packageJsonPath)) {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const lintDirs = extractNonFrontendLintDirs(packageJson);
    if (lintDirs.length > 0) {
      if (!hasContributing) {
        if (!reportedMissingContributing) {
          failures.push('Missing documentation file: CONTRIBUTING.md');
        }
      } else {
        for (const dir of lintDirs) {
          if (!hasDocumentedDir(contributingRaw, dir)) {
            failures.push(
              `CONTRIBUTING.md: missing non-frontend lint/format directory "${dir}/" from package.json`,
            );
          }
        }
      }
    }
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const failures = [];

  checkDocImages(options.root, ['README.md', 'server-go/README.md'], failures);
  checkStaleReferences(options.root, failures);
  checkGoParity(options.root, failures);
  checkCiDocsParity(options.root, failures);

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

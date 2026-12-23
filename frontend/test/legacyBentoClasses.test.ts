import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

const RETIRED_BENTO_CLASSES: ReadonlyArray<{
  retired: string;
  replacement: string;
  pattern: RegExp;
}> = [
  {
    retired: 'bento-card',
    replacement: 'ab-card',
    pattern: /(?<![A-Za-z0-9_-])bento-card(?![A-Za-z0-9_-])/,
  },
  {
    retired: 'bento-btn-primary',
    replacement: 'ab-btn ab-btn-primary',
    pattern: /(?<![A-Za-z0-9_-])bento-btn-primary(?![A-Za-z0-9_-])/,
  },
  {
    retired: 'bento-btn-secondary',
    replacement: 'ab-btn ab-btn-ghost',
    pattern: /(?<![A-Za-z0-9_-])bento-btn-secondary(?![A-Za-z0-9_-])/,
  },
  {
    retired: 'bento-input',
    replacement: 'ab-input',
    pattern: /(?<![A-Za-z0-9_-])bento-input(?![A-Za-z0-9_-])/,
  },
  {
    retired: 'bento-kicker',
    replacement: 'ab-kicker',
    pattern: /(?<![A-Za-z0-9_-])bento-kicker(?![A-Za-z0-9_-])/,
  },
];

interface Violation {
  file: string;
  line: number;
  retired: string;
  replacement: string;
}

function listSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFiles(fullPath));
    } else if (/\.(ts|tsx|css|js|jsx|html)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function findRetiredBentoUsages(content: string, relativeFile: string): Violation[] {
  const violations: Violation[] = [];
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index];
    for (const rule of RETIRED_BENTO_CLASSES) {
      if (rule.pattern.test(lineText)) {
        violations.push({
          file: relativeFile,
          line: index + 1,
          retired: rule.retired,
          replacement: rule.replacement,
        });
      }
    }
  }

  return violations;
}

describe('retired bento-* CSS class regression check', () => {
  it('bans the five retired bento-* class names across frontend/src/', () => {
    const violations: Violation[] = [];

    for (const filePath of listSourceFiles(SRC_DIR)) {
      const relativeFile = path.relative(SRC_DIR, filePath);
      const content = fs.readFileSync(filePath, 'utf8');
      violations.push(...findRetiredBentoUsages(content, relativeFile));
    }

    assert.deepEqual(
      violations,
      [],
      [
        'Found retired .bento-* class name(s) in frontend/src/:',
        ...violations.map(
          (v) => `  - ${v.file}:${v.line}: "${v.retired}" -> use "${v.replacement}" instead`
        ),
      ].join('\n')
    );
  });

  it('uses whole-token boundaries so out-of-scope selectors like .bento-card-interactive are ignored', () => {
    const outOfScopeSample = [
      '.bento-card-interactive { @apply ab-card-flush; }',
      '.bento-card-interactive:hover { border-color: var(--border-hover); }',
      '.bento-header { background: var(--surface); }',
      '.bento-nav-track { @apply flex items-center; }',
      '.bento-modal-backdrop { @apply ab-modal-backdrop; }',
      '.bento-modal { @apply ab-modal; }',
    ].join('\n');

    assert.deepEqual(findRetiredBentoUsages(outOfScopeSample, 'sample.css'), []);

    const retiredSample = [
      '<div className="bento-card p-4" />',
      '<button className="bento-btn-primary px-3" />',
      '<button className="bento-btn-secondary px-3" />',
      '<input className="bento-input.h-9" />',
      '<span className="bento-kicker block" />',
    ].join('\n');

    const matches = findRetiredBentoUsages(retiredSample, 'sample.tsx');
    assert.deepEqual(
      matches.map((m) => ({ retired: m.retired, replacement: m.replacement, line: m.line })),
      [
        { retired: 'bento-card', replacement: 'ab-card', line: 1 },
        { retired: 'bento-btn-primary', replacement: 'ab-btn ab-btn-primary', line: 2 },
        { retired: 'bento-btn-secondary', replacement: 'ab-btn ab-btn-ghost', line: 3 },
        { retired: 'bento-input', replacement: 'ab-input', line: 4 },
        { retired: 'bento-kicker', replacement: 'ab-kicker', line: 5 },
      ]
    );
  });
});

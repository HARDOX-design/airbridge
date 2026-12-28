import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

const BARE_OUTLINE_NONE_RE = /(?<![A-Za-z0-9_:-])(?:focus:)?outline-none(?![A-Za-z0-9_-])/;
const PAIRED_FOCUS_VISIBLE_RE =
  /(?<![A-Za-z0-9_-])(?:focus-visible:(?!outline-none(?![A-Za-z0-9_-]))[A-Za-z0-9_:/[\]().,#%-]+|ab-focus-inset(?![A-Za-z0-9_-]))/;

interface Violation {
  file: string;
  line: number;
  snippet: string;
}

function listJsxSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listJsxSourceFiles(fullPath));
    } else if (/\.(tsx|jsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Extracts JSX `<input ...>` opening tags while respecting quoted strings and
 * nested `{ ... }` expressions so arrow functions (`=>`) inside handlers do
 * not prematurely terminate a tag.
 */
function extractInputTags(content: string): Array<{ tag: string; line: number }> {
  const tags: Array<{ tag: string; line: number }> = [];
  const openRe = /<input(?=[\s/>])/g;
  let match: RegExpExecArray | null;

  while ((match = openRe.exec(content)) !== null) {
    const start = match.index;
    const line = content.slice(0, start).split(/\r?\n/).length;
    let i = start + '<input'.length;
    let braceDepth = 0;
    let quote: '"' | "'" | '`' | null = null;

    while (i < content.length) {
      const ch = content[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        i += 1;
        continue;
      }

      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        i += 1;
        continue;
      }

      if (ch === '{') {
        braceDepth += 1;
        i += 1;
        continue;
      }

      if (ch === '}' && braceDepth > 0) {
        braceDepth -= 1;
        i += 1;
        continue;
      }

      if (ch === '>' && braceDepth === 0) {
        tags.push({ tag: content.slice(start, i + 1), line });
        openRe.lastIndex = i + 1;
        break;
      }

      i += 1;
    }
  }

  return tags;
}

function findBareInputOutlineNoneViolations(content: string, relativeFile: string): Violation[] {
  const violations: Violation[] = [];

  for (const { tag, line } of extractInputTags(content)) {
    if (!BARE_OUTLINE_NONE_RE.test(tag)) {
      continue;
    }
    if (PAIRED_FOCUS_VISIBLE_RE.test(tag)) {
      continue;
    }
    const singleLine = tag.replace(/\s+/g, ' ').trim();
    violations.push({
      file: relativeFile,
      line,
      snippet: singleLine.length > 140 ? `${singleLine.slice(0, 137)}...` : singleLine,
    });
  }

  return violations;
}

describe('input focus outline regression guard', () => {
  it('prevents <input> tags from suppressing outline without a paired focus-visible indicator across frontend/src/', () => {
    const violations: Violation[] = [];

    for (const filePath of listJsxSourceFiles(SRC_DIR)) {
      const relativeFile = path.relative(SRC_DIR, filePath);
      const content = fs.readFileSync(filePath, 'utf8');
      violations.push(...findBareInputOutlineNoneViolations(content, relativeFile));
    }

    assert.deepEqual(
      violations,
      [],
      [
        'Found <input> element(s) suppressing outline without a paired :focus-visible indicator (use .ab-input instead):',
        ...violations.map((v) => `  - ${v.file}:${v.line}: ${v.snippet}`),
      ].join('\n')
    );
  });

  it('flags bare outline-none and focus:outline-none on <input> tags while allowing .ab-input and paired focus-visible indicators', () => {
    const allowedSample = [
      '<input type="text" className="ab-input h-8 px-2.5 text-xs" />',
      '<input type="text" className="w-full outline-none focus-visible:ring-2 focus-visible:ring-blue-500" />',
      '<input type="text" className="w-full focus:outline-none focus-visible:outline-2 focus-visible:outline-blue-500" />',
      '<input type="text" className="w-full focus:outline-none ab-focus-inset" />',
      '<button type="button" className="outline-none" />',
    ].join('\n');

    assert.deepEqual(findBareInputOutlineNoneViolations(allowedSample, 'allowed.tsx'), []);

    const flaggedSample = [
      '<input type="text" className="h-7 px-2 outline-none w-full" />',
      '<input type="text" className="border-blue-500 ring-2 focus:outline-none" />',
      '<input type="text" onKeyDown={(e) => { if (e.key === "Escape") e.preventDefault(); }} className="focus:outline-none" />',
      '<input type="text" className="focus:outline-none focus-visible:outline-none" />',
    ].join('\n');

    const matches = findBareInputOutlineNoneViolations(flaggedSample, 'flagged.tsx');
    assert.deepEqual(
      matches.map((m) => m.line),
      [1, 2, 3, 4]
    );
  });
});

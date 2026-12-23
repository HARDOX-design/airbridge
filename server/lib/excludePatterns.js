'use strict';

const fs = require('node:fs');

const MAX_EXCLUDE_PATTERNS = 200;
const MAX_EXCLUDE_PATTERN_LENGTH = 256;

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function normalizeRawPattern(raw) {
  let pat = String(raw).trim().replace(/\\/g, '/');
  const dirOnly = pat.endsWith('/');
  while (pat.startsWith('./')) {
    pat = pat.slice(2);
  }
  pat = pat.replace(/^\/+/, '').replace(/\/+$/, '');
  // Collapse redundant consecutive slashes and runs of 3+ asterisks to **
  pat = pat.replace(/\/{2,}/g, '/').replace(/\*{3,}/g, '**');
  return { pattern: pat, dirOnly };
}

function validateExcludePatterns(rawPatterns) {
  if (rawPatterns === undefined || rawPatterns === null) {
    return { ok: true, patterns: [] };
  }
  if (!Array.isArray(rawPatterns)) {
    return {
      ok: false,
      error: 'excludePatterns must be an array of glob pattern strings',
    };
  }
  if (rawPatterns.length > MAX_EXCLUDE_PATTERNS) {
    return {
      ok: false,
      error: `Too many exclude patterns (maximum ${MAX_EXCLUDE_PATTERNS})`,
    };
  }

  const normalized = [];
  for (let i = 0; i < rawPatterns.length; i += 1) {
    const raw = rawPatterns[i];
    if (typeof raw !== 'string') {
      return {
        ok: false,
        error: `Invalid exclude pattern at index ${i}: expected a string`,
      };
    }
    if (raw.length > MAX_EXCLUDE_PATTERN_LENGTH) {
      return {
        ok: false,
        error: `Exclude pattern at index ${i} exceeds maximum length of ${MAX_EXCLUDE_PATTERN_LENGTH} characters`,
      };
    }
    if (hasControlChars(raw)) {
      return {
        ok: false,
        error: `Exclude pattern at index ${i} contains invalid control characters`,
      };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return {
        ok: false,
        error: `Exclude pattern at index ${i} cannot be empty`,
      };
    }
    const { pattern, dirOnly } = normalizeRawPattern(trimmed);
    if (!pattern || pattern === '.' || pattern === '..') {
      return {
        ok: false,
        error: `Invalid exclude pattern: "${raw}"`,
      };
    }
    if (pattern.split('/').some((seg) => seg === '..')) {
      return {
        ok: false,
        error: `Exclude pattern cannot contain ".." traversal segments: "${raw}"`,
      };
    }
    normalized.push(dirOnly ? `${pattern}/` : pattern);
  }

  return { ok: true, patterns: normalized };
}

/**
 * Linear-time wildcard matcher for a single path segment (no '/').
 * Supports '*' (zero or more chars) and '?' (single char) with zero regex backtracking.
 */
function matchSegmentGlob(pattern, text) {
  let pIdx = 0;
  let tIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (tIdx < text.length) {
    if (
      pIdx < pattern.length &&
      (pattern[pIdx] === '?' || pattern[pIdx] === text[tIdx])
    ) {
      pIdx += 1;
      tIdx += 1;
    } else if (pIdx < pattern.length && pattern[pIdx] === '*') {
      starIdx = pIdx;
      matchIdx = tIdx;
      pIdx += 1;
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1;
      matchIdx += 1;
      tIdx = matchIdx;
    } else {
      return false;
    }
  }

  while (pIdx < pattern.length && pattern[pIdx] === '*') {
    pIdx += 1;
  }

  return pIdx === pattern.length;
}

/**
 * Iterative DP matcher for multi-segment glob patterns supporting '**' (0+ segments).
 */
function matchPathSegments(patternSegments, pathSegments) {
  const pLen = patternSegments.length;
  const sLen = pathSegments.length;
  let prev = new Uint8Array(sLen + 1);
  prev[0] = 1;

  for (let i = 1; i <= pLen; i += 1) {
    const patSeg = patternSegments[i - 1];
    const curr = new Uint8Array(sLen + 1);
    if (patSeg === '**') {
      curr[0] = prev[0];
      for (let j = 1; j <= sLen; j += 1) {
        curr[j] = prev[j] || curr[j - 1] ? 1 : 0;
      }
    } else {
      for (let j = 1; j <= sLen; j += 1) {
        if (prev[j - 1] && matchSegmentGlob(patSeg, pathSegments[j - 1])) {
          curr[j] = 1;
        }
      }
    }
    prev = curr;
  }

  return prev[sLen] === 1;
}

function compileExcludeMatcher(rawPatterns) {
  const validation = validateExcludePatterns(rawPatterns);
  if (!validation.ok) {
    const err = new Error(validation.error);
    err.httpStatus = 400;
    throw err;
  }

  const rules = validation.patterns.map((raw) => {
    const dirOnly = raw.endsWith('/');
    const clean = dirOnly ? raw.slice(0, -1) : raw;
    const hasSlash = clean.includes('/');
    const segments = clean.split('/');
    return {
      raw,
      clean,
      dirOnly,
      hasSlash,
      segments,
    };
  });

  function isExcluded(
    relPosix,
    entryName,
    isDirectory = false,
    relWithinRoot = null,
  ) {
    if (rules.length === 0) return false;

    const cleanFull = String(relPosix || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    const fullSegments = cleanFull ? cleanFull.split('/') : [];
    const baseName =
      entryName ||
      (fullSegments.length > 0 ? fullSegments[fullSegments.length - 1] : '');

    let withinSegments = null;
    if (typeof relWithinRoot === 'string' && relWithinRoot.length > 0) {
      const cleanWithin = relWithinRoot
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '');
      withinSegments = cleanWithin ? cleanWithin.split('/') : [];
    } else if (fullSegments.length > 1) {
      withinSegments = fullSegments.slice(1);
    }

    for (const rule of rules) {
      if (!rule.hasSlash) {
        // Basename / segment match
        if (
          (!rule.dirOnly || isDirectory) &&
          matchSegmentGlob(rule.clean, baseName)
        ) {
          return true;
        }
        // Any parent directory segment matching also excludes descendants
        for (let i = 0; i < fullSegments.length - 1; i += 1) {
          if (matchSegmentGlob(rule.clean, fullSegments[i])) {
            return true;
          }
        }
        continue;
      }

      // Path pattern with '/'
      if (rule.dirOnly && !isDirectory) {
        // Check if any ancestor directory path matches the dirOnly pattern
        for (let len = 1; len < fullSegments.length; len += 1) {
          if (matchPathSegments(rule.segments, fullSegments.slice(0, len))) {
            return true;
          }
        }
        if (withinSegments) {
          for (let len = 1; len < withinSegments.length; len += 1) {
            if (
              matchPathSegments(rule.segments, withinSegments.slice(0, len))
            ) {
              return true;
            }
          }
        }
        continue;
      }

      if (matchPathSegments(rule.segments, fullSegments)) {
        return true;
      }
      if (withinSegments && matchPathSegments(rule.segments, withinSegments)) {
        return true;
      }
    }

    return false;
  }

  return {
    patterns: validation.patterns,
    isEmpty: rules.length === 0,
    isExcluded,
  };
}

async function loadExcludePatternsFromFile(filePath) {
  let content;
  try {
    content = await fs.promises.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`Exclude file not found: ${filePath}`);
    }
    throw new Error(
      `Unable to read exclude file "${filePath}": ${err.message}`,
    );
  }

  const patterns = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    patterns.push(trimmed);
  }
  return patterns;
}

module.exports = {
  MAX_EXCLUDE_PATTERNS,
  MAX_EXCLUDE_PATTERN_LENGTH,
  validateExcludePatterns,
  matchSegmentGlob,
  matchPathSegments,
  compileExcludeMatcher,
  loadExcludePatternsFromFile,
};

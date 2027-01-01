'use strict';

const fs = require('fs');
const path = require('path');

function isExecutable(candidate, checkIsFile) {
  try {
    if (checkIsFile) {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) return false;
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function whichSync(binary, options) {
  if (!binary || typeof binary !== 'string') return null;
  const {
    platform = process.platform,
    env = process.env,
    checkIsFile = false,
    usePathext = true,
  } = options || {};

  if (path.isAbsolute(binary)) {
    return isExecutable(binary, checkIsFile) ? binary : null;
  }

  const pathEnv = env && typeof env.PATH === 'string' ? env.PATH : '';
  if (!pathEnv) return null;

  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const rawPathext = env && typeof env.PATHEXT === 'string' ? env.PATHEXT : '';
  const exts =
    usePathext && platform === 'win32'
      ? (rawPathext || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binary + ext);
      if (isExecutable(candidate, checkIsFile)) {
        return candidate;
      }
    }
  }
  return null;
}

module.exports = {
  whichSync,
};

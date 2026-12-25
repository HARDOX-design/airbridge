'use strict';

const fs = require('node:fs');

function createAbortError(message = 'The operation was aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

async function unlinkQuietly(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch {
    // Ignore ENOENT and cleanup failures
  }
}

module.exports = {
  createAbortError,
  unlinkQuietly,
};

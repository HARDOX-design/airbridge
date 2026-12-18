const {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
} = require('../security/vaultPaths');

module.exports = {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
};

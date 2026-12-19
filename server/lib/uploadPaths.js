const {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  realpathNativeAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
  validateFilenameSegment,
} = require('../security/vaultPaths');

module.exports = {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  realpathNativeAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
  validateFilenameSegment,
};

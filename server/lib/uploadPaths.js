const {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  realpathNativeAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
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
};

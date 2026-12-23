const {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  realpathNativeAsync,
  resolveVaultRealRootAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
  normalizeManifestRelativePath,
  validateFilenameSegment,
} = require('../security/vaultPaths');

module.exports = {
  resolveUploadTarget,
  isSafeVaultPath,
  isSafeVaultPathAsync,
  realpathNativeAsync,
  resolveVaultRealRootAsync,
  canonicalizeVaultPath,
  canonicalizeVaultPathAsync,
  getCachedUploadPaths,
  hasHiddenPathSegment,
  normalizeManifestRelativePath,
  validateFilenameSegment,
};

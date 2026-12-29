export async function getOrCreateSubdir(
  rootDir: any,
  parts: string[],
  dirCache?: Map<string, Promise<any>>
): Promise<any> {
  let curr = rootDir;
  let prefix = '';
  for (const part of parts) {
    if (!part || part === '.' || part === '..') continue;
    prefix = prefix ? `${prefix}/${part}` : part;
    let nextPromise = dirCache?.get(prefix);
    if (!nextPromise) {
      const parent = curr;
      const cacheKey = prefix;
      const created = Promise.resolve()
        .then(() => parent.getDirectoryHandle(part, { create: true }))
        .catch((err) => {
          if (dirCache?.get(cacheKey) === created) {
            dirCache.delete(cacheKey);
          }
          throw err;
        });
      dirCache?.set(cacheKey, created);
      nextPromise = created;
    }
    curr = await nextPromise;
  }
  return curr;
}

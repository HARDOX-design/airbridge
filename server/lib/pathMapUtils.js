/**
 * Stateless hierarchical path-prefix helpers for native Map stores keyed by
 * normalized forward-slash-delimited relative paths.
 */

function deleteHierarchicalKeys(map, rawPaths, options = {}) {
  if (!(map instanceof Map) || map.size === 0) return false;
  if (
    !rawPaths ||
    typeof rawPaths === 'string' ||
    typeof rawPaths[Symbol.iterator] !== 'function'
  ) {
    return false;
  }

  const { normalizeKey, onDelete } = options || {};
  if (typeof normalizeKey !== 'function') return false;
  const hasOnDelete = typeof onDelete === 'function';

  const keysToRemove = new Set();
  for (const rawPath of rawPaths) {
    const key = normalizeKey(rawPath);
    if (typeof key === 'string' && key.length > 0) {
      keysToRemove.add(key);
    }
  }
  if (keysToRemove.size === 0) return false;

  let removed = false;
  for (const key of keysToRemove) {
    if (!map.has(key)) continue;
    const existingValue = map.get(key);
    map.delete(key);
    if (hasOnDelete) {
      onDelete(key, existingValue);
    }
    removed = true;
  }

  if (map.size > 0) {
    for (const [existingKey, existingValue] of Array.from(map.entries())) {
      if (typeof existingKey !== 'string') continue;
      let slashIdx = existingKey.indexOf('/');
      while (slashIdx !== -1) {
        if (keysToRemove.has(existingKey.slice(0, slashIdx))) {
          map.delete(existingKey);
          if (hasOnDelete) {
            onDelete(existingKey, existingValue);
          }
          removed = true;
          break;
        }
        slashIdx = existingKey.indexOf('/', slashIdx + 1);
      }
    }
  }

  return removed;
}

function renameHierarchicalKeys(map, oldPath, newPath, options = {}) {
  if (!(map instanceof Map) || map.size === 0) return false;

  const { normalizeKey, writeEntry } = options || {};
  if (typeof normalizeKey !== 'function') return false;

  const oldKey = normalizeKey(oldPath);
  const newKey = normalizeKey(newPath);
  if (
    typeof oldKey !== 'string' ||
    !oldKey ||
    typeof newKey !== 'string' ||
    !newKey ||
    oldKey === newKey
  ) {
    return false;
  }

  const hasWriteEntry = typeof writeEntry === 'function';
  const commitEntry = (targetKey, value) => {
    const existingTarget = map.get(targetKey);
    if (hasWriteEntry) {
      writeEntry(targetKey, value, existingTarget);
    } else {
      map.set(targetKey, value);
    }
  };

  let migrated = false;
  if (map.has(oldKey)) {
    const directValue = map.get(oldKey);
    map.delete(oldKey);
    commitEntry(newKey, directValue);
    migrated = true;
  }

  const oldPrefix = `${oldKey}/`;
  const newPrefix = `${newKey}/`;
  for (const [existingKey, existingValue] of Array.from(map.entries())) {
    if (typeof existingKey === 'string' && existingKey.startsWith(oldPrefix)) {
      const migratedKey = `${newPrefix}${existingKey.slice(oldPrefix.length)}`;
      map.delete(existingKey);
      commitEntry(migratedKey, existingValue);
      migrated = true;
    }
  }

  return migrated;
}

module.exports = {
  deleteHierarchicalKeys,
  renameHierarchicalKeys,
};

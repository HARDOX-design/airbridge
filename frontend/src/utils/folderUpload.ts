export interface TraversedFile {
  file: File;
  relativePath: string;
}

export interface PartitionedFiles {
  shareable: TraversedFile[];
  skippedHidden: TraversedFile[];
}

/**
 * Mirrors the server's vaultPaths.hasHiddenPathSegment rule so client folder
 * uploads can skip dot-prefixed entries (e.g. `.git/`, `.DS_Store`, `.env`)
 * instead of failing an entire multipart batch with HTTP 403.
 */
export function hasHiddenPathSegment(relPath: string | null | undefined): boolean {
  if (typeof relPath !== 'string' || !relPath) return false;
  return relPath
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .some((segment) => segment.trim().startsWith('.'));
}

/**
 * Partitions traversed files into shareable non-hidden items and hidden
 * dot-prefixed items that the server vault blocks.
 */
export function partitionHiddenFiles(items: TraversedFile[]): PartitionedFiles {
  const shareable: TraversedFile[] = [];
  const skippedHidden: TraversedFile[] = [];
  for (const item of items) {
    const candidatePath = item.relativePath || item.file.name || '';
    if (hasHiddenPathSegment(candidatePath)) {
      skippedHidden.push(item);
    } else {
      shareable.push(item);
    }
  }
  return { shareable, skippedHidden };
}

/**
 * Splits an array of items into batches of at most batchSize.
 * Prevents exceeding server multipart limits while keeping high LAN throughput.
 */
export function chunkFileArray<T>(items: T[], batchSize = 200): T[][] {
  if (!items || items.length === 0) return [];
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches;
}

/**
 * Recursively scans files and directories from DataTransfer items (drag and drop)
 * using the HTML5 FileSystem API (webkitGetAsEntry).
 * Reads full binary files without dropping or filtering any files.
 */
export async function scanDataTransferItems(items: DataTransferItemList | null): Promise<TraversedFile[]> {
  if (!items || items.length === 0) return [];

  const results: TraversedFile[] = [];

  async function traverseEntry(entry: any, currentPath = ''): Promise<void> {
    if (!entry) return;

    if (entry.isFile) {
      const rel = currentPath ? `${currentPath}/${entry.name}` : entry.name;
      return new Promise<void>((resolve, reject) => {
        entry.file(
          (file: File) => {
            results.push({ file, relativePath: rel });
            resolve();
          },
          () => reject(new Error(`Could not read ${rel}. Select the folder again using the Folder button.`))
        );
      });
    } else if (entry.isDirectory) {
      const dirReader = entry.createReader();
      const nextPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;

      while (true) {
        const entries = await new Promise<any[]>((resolve, reject) => {
          dirReader.readEntries(resolve, () => reject(new Error(`Could not read ${nextPath}. Select the folder again using the Folder button.`)));
        });
        if (entries.length === 0) return;
        for (const child of entries) {
          await traverseEntry(child, nextPath);
        }
      }
    }
  }

  const promises: Promise<void>[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === 'file') {
      if (typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) {
          promises.push(traverseEntry(entry));
          continue;
        }
      }
      const f = item.getAsFile();
      if (!f) throw new Error('Could not read a dropped file. Select it again using Files or Folder.');
      results.push({
        file: f,
        relativePath: (f as any).webkitRelativePath || f.name,
      });
    }
  }

  await Promise.all(promises);
  return results;
}

/**
 * Extracts TraversedFiles from a FileList (such as from `<input type="file" webkitdirectory />`)
 */
export function extractFilesFromList(fileList: FileList): TraversedFile[] {
  const results: TraversedFile[] = [];
  for (let i = 0; i < fileList.length; i++) {
    const f = fileList[i];
    results.push({
      file: f,
      relativePath: (f as any).webkitRelativePath || f.name,
    });
  }
  return results;
}

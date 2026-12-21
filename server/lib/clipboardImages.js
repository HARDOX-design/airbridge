const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CLIPBOARD_IMAGES = 25;
const IMAGE_ID_RE = /^clipimg_[a-zA-Z0-9_-]{8,64}$/;
const IMAGE_FILENAME_RE = /^(clipimg_[a-zA-Z0-9_-]{8,64})\.(png|jpg|webp|gif)$/;
const ALLOWED_EXTS = ['png', 'jpg', 'webp', 'gif'];

function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // GIF: GIF87a or GIF89a
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return { mimeType: 'image/gif', ext: 'gif' };
  }

  // WebP: RIFF????WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }

  return null;
}

function isValidImageId(id) {
  return typeof id === 'string' && IMAGE_ID_RE.test(id);
}

function extToMimeType(ext) {
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    default:
      return 'application/octet-stream';
  }
}

function sanitizeImageLabel(rawName, ext, timestamp = Date.now()) {
  if (typeof rawName === 'string') {
    const base = path
      .basename(rawName)
      .replace(/[^\w.\-() ]+/g, '_')
      .trim()
      .slice(0, 80);
    if (base && /\.(png|jpe?g|webp|gif)$/i.test(base)) {
      return base;
    }
  }
  const stamp = new Date(timestamp)
    .toISOString()
    .replace(/[:.]/g, '-')
    .slice(0, 19);
  return `clipboard-${stamp}.${ext}`;
}

function createClipboardImageStore({
  baseDir,
  maxBytes = MAX_CLIPBOARD_IMAGE_BYTES,
  maxImages = MAX_CLIPBOARD_IMAGES,
}) {
  const imagesDir = path.resolve(baseDir, 'clipboard-images');

  function ensureDir() {
    if (!fs.existsSync(imagesDir)) {
      fs.mkdirSync(imagesDir, { recursive: true, mode: 0o700 });
    }
  }

  function assertContained(targetPath) {
    const resolved = path.resolve(targetPath);
    if (path.dirname(resolved) !== imagesDir) {
      throw new Error('Clipboard image path escapes store directory');
    }
    return resolved;
  }

  async function saveImage(buffer, opts = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      const err = new Error('Image payload is empty');
      err.status = 400;
      throw err;
    }
    if (buffer.length > maxBytes) {
      const err = new Error(
        `Clipboard image exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
      );
      err.status = 413;
      throw err;
    }

    const format = detectImageFormat(buffer);
    if (!format) {
      const err = new Error(
        'Unsupported image format. Only PNG, JPEG, WebP, and GIF images are allowed.',
      );
      err.status = 415;
      throw err;
    }

    ensureDir();
    const timestamp =
      typeof opts.timestamp === 'number' && Number.isFinite(opts.timestamp)
        ? opts.timestamp
        : Date.now();
    const id =
      opts.id && isValidImageId(opts.id)
        ? opts.id
        : `clipimg_${timestamp}_${crypto.randomBytes(6).toString('hex')}`;
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const filename = sanitizeImageLabel(opts.filename, format.ext, timestamp);
    const filePath = assertContained(
      path.join(imagesDir, `${id}.${format.ext}`),
    );
    const tmpPath = assertContained(
      path.join(
        imagesDir,
        `.${id}.${crypto.randomBytes(4).toString('hex')}.tmp`,
      ),
    );

    try {
      await fs.promises.writeFile(tmpPath, buffer, { mode: 0o600 });
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }

    return {
      id,
      imageId: id,
      imageUrl: `/api/clipboard/image/${encodeURIComponent(id)}`,
      mimeType: format.mimeType,
      ext: format.ext,
      size: buffer.length,
      sha256,
      filename,
      filePath,
      timestamp,
    };
  }

  function resolveImageFile(id) {
    if (!isValidImageId(id)) return null;
    for (const ext of ALLOWED_EXTS) {
      const candidate = assertContained(path.join(imagesDir, `${id}.${ext}`));
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          return {
            id,
            ext,
            mimeType: extToMimeType(ext),
            size: stat.size,
            filePath: candidate,
          };
        }
      } catch {}
    }
    return null;
  }

  async function pruneToItems(items) {
    if (!fs.existsSync(imagesDir)) return 0;
    const keepIds = new Set();
    const imageItems = [];
    for (const item of Array.isArray(items) ? items : []) {
      if (
        item &&
        item.kind === 'image' &&
        isValidImageId(item.imageId || item.id)
      ) {
        imageItems.push(item.imageId || item.id);
      }
    }
    for (const id of imageItems.slice(0, maxImages)) {
      keepIds.add(id);
    }

    let removed = 0;
    const entries = await fs.promises.readdir(imagesDir).catch(() => []);
    for (const entry of entries) {
      const match = IMAGE_FILENAME_RE.exec(entry);
      if (!match) continue;
      const entryId = match[1];
      if (!keepIds.has(entryId)) {
        try {
          await fs.promises.unlink(
            assertContained(path.join(imagesDir, entry)),
          );
          removed++;
        } catch {}
      }
    }
    return removed;
  }

  async function clearAll() {
    if (!fs.existsSync(imagesDir)) return;
    const entries = await fs.promises.readdir(imagesDir).catch(() => []);
    for (const entry of entries) {
      if (!IMAGE_FILENAME_RE.test(entry) && !entry.startsWith('.clipimg_'))
        continue;
      try {
        await fs.promises.unlink(assertContained(path.join(imagesDir, entry)));
      } catch {}
    }
  }

  return {
    imagesDir,
    saveImage,
    resolveImageFile,
    pruneToItems,
    clearAll,
    isValidImageId,
  };
}

module.exports = {
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_CLIPBOARD_IMAGES,
  detectImageFormat,
  isValidImageId,
  createClipboardImageStore,
};

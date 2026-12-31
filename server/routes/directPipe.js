const express = require('express');
const path = require('path');
const { Transform, pipeline } = require('stream');
const {
  createRequireOfficeAuth,
  getClientDeviceId,
  isHostRequest,
  issueDirectPipeToken,
  verifyDirectPipeToken,
} = require('../middleware/auth');
const {
  DIRECT_PIPE_ERROR_CODES,
  DirectPipeError,
  PIPE_TTL_MS,
} = require('../lib/directPipe');

const PROGRESS_THROTTLE_MS = 200;

function resolveCallerDeviceId(req) {
  const verified = getClientDeviceId(req);
  if (verified) return verified;
  const isSimulatedPeer = Boolean(
    req.headers && req.headers['x-airbridge-simulated-peer'],
  );
  if (isHostRequest(req) && !isSimulatedPeer) {
    const headerId =
      typeof req.headers?.['x-airbridge-device-id'] === 'string'
        ? req.headers['x-airbridge-device-id'].trim().slice(0, 80)
        : '';
    if (headerId) return headerId;
  }
  return '';
}

function sanitizeHeaderValue(value, fallback) {
  const cleaned =
    typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : '';
  return cleaned || fallback;
}

function sanitizeDirectToken(raw, maxLen = 80) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, maxLen);
  if (!trimmed) return '';
  let out = '';
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) continue;
    out += trimmed[i];
  }
  return out;
}

function sanitizeRelativeDisplayPath(raw) {
  if (typeof raw !== 'string') return '';
  let normalized = raw.trim().replace(/\\/g, '/');
  if (!normalized) return '';
  // Strip Windows drive prefixes such as "C:" or "D:/"
  normalized = normalized.replace(/^[a-zA-Z]:/, '');
  const parts = normalized.split('/');
  const clean = [];
  for (const part of parts) {
    const seg = sanitizeDirectToken(part, 128);
    if (!seg || seg === '.' || seg === '..') continue;
    clean.push(seg);
  }
  const joined = clean.join('/');
  return joined.length > 512 ? joined.slice(0, 512) : joined;
}

function formatHeaderSafePath(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return encodeURI(value);
    }
  }
  return value;
}

function sanitizeFilename(raw) {
  const normalized =
    typeof raw === 'string' ? raw.trim().replace(/\\/g, '/') : '';
  const base = path.posix.basename(normalized).replace(/[\r\n]+/g, '');
  if (!base || base === '.' || base === '..') {
    return 'transfer.bin';
  }
  return base;
}

function writeDirectPipeErr(res, err) {
  if (res.headersSent) return;
  if (err instanceof DirectPipeError) {
    switch (err.code) {
      case DIRECT_PIPE_ERROR_CODES.NOT_FOUND:
        res.status(404).json({ error: err.message });
        return;
      case DIRECT_PIPE_ERROR_CODES.FORBIDDEN:
        res.status(403).json({ error: err.message });
        return;
      case DIRECT_PIPE_ERROR_CODES.DECLINED:
      case DIRECT_PIPE_ERROR_CODES.TIMEOUT:
        res.status(410).json({ error: err.message });
        return;
      case DIRECT_PIPE_ERROR_CODES.BUSY:
        res.status(409).json({ error: err.message });
        return;
      case DIRECT_PIPE_ERROR_CODES.ABORTED:
        res.status(502).json({ error: err.message });
        return;
      case DIRECT_PIPE_ERROR_CODES.INVALID_OFFSET:
        res.status(400).json({ error: err.message });
        return;
      default:
        break;
    }
  }
  res.status(500).json({ error: 'Direct pipe error' });
}

function createDirectPipeRouter(options) {
  const router = express.Router();
  const {
    directPipeManager,
    stateStore,
    hasActiveDevice,
    sendToDevice,
    now = () => Date.now(),
  } = options;

  const requireOfficeAuth = createRequireOfficeAuth(() =>
    stateStore.getState(),
  );

  function emitParticipants(offer, msg) {
    const payload = { ...msg };
    if (offer.batchId) {
      payload.batchId = offer.batchId;
    }
    if (offer.fileId) {
      payload.fileId = offer.fileId;
    }
    if (offer.senderId) {
      sendToDevice(offer.senderId, payload);
    }
    if (offer.targetId && offer.targetId !== offer.senderId) {
      sendToDevice(offer.targetId, payload);
    }
  }

  router.post('/offer', requireOfficeAuth, (req, res) => {
    if (!directPipeManager) {
      return res.status(501).json({ error: 'Direct pipe not configured' });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }

    const targetId =
      typeof body.targetId === 'string' ? body.targetId.trim() : '';
    if (!targetId) {
      return res.status(400).json({ error: 'targetId is required' });
    }
    if (!hasActiveDevice(targetId)) {
      return res.status(404).json({ error: 'Target device is offline' });
    }

    const senderId = resolveCallerDeviceId(req);
    if (!senderId) {
      return res
        .status(403)
        .json({ error: 'Verified device identity required' });
    }

    const senderName =
      (typeof body.senderName === 'string' &&
        body.senderName.trim().slice(0, 80)) ||
      'LAN Device';
    const filename = sanitizeFilename(body.filename);
    const contentType = sanitizeHeaderValue(
      body.contentType,
      'application/octet-stream',
    );
    const rawSize = Number(body.size);
    const size =
      Number.isFinite(rawSize) && rawSize >= 0 ? Math.floor(rawSize) : 0;

    const relativePath = sanitizeRelativeDisplayPath(body.relativePath);
    const fileId = sanitizeDirectToken(body.fileId, 80);

    let batch = null;
    const rawBatchId = sanitizeDirectToken(body.batchId, 80);
    const batchTotal = Number.isInteger(body.batchTotal) ? body.batchTotal : 0;
    const batchIndex = Number.isInteger(body.batchIndex) ? body.batchIndex : 0;
    if (rawBatchId && batchTotal > 1) {
      batch = {
        id: rawBatchId,
        index: batchIndex,
        total: batchTotal,
      };
    }

    let offer;
    try {
      offer = directPipeManager.create({
        senderId,
        senderName,
        targetId,
        filename,
        relativePath,
        fileId,
        contentType,
        size,
        startOffset: body.startOffset,
        batch,
      });
    } catch (err) {
      writeDirectPipeErr(res, err);
      return undefined;
    }
    const downloadToken = issueDirectPipeToken(
      offer.pipeId,
      targetId,
      PIPE_TTL_MS,
    );

    sendToDevice(targetId, {
      type: 'direct_pipe_offer',
      offer,
      downloadToken,
    });

    return res.status(201).json({
      success: true,
      offer,
      downloadToken,
    });
  });

  router.post('/:pipeId/upload', requireOfficeAuth, async (req, res) => {
    if (!directPipeManager) {
      return res.status(501).json({ error: 'Direct pipe not configured' });
    }
    const pipeId =
      typeof req.params.pipeId === 'string' ? req.params.pipeId.trim() : '';
    const callerId = resolveCallerDeviceId(req);

    const pipe = directPipeManager.get(pipeId);

    try {
      const bytes = await directPipeManager.streamUpload(pipeId, callerId, req);
      const stats = await directPipeManager.waitForDownload(pipe, res);
      if (!res.headersSent && !res.destroyed) {
        return res.status(200).json({
          success: true,
          bytes,
          transferred: stats.transferred,
          total: stats.total,
          speedBps: stats.speedBps,
        });
      }
      return undefined;
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        writeDirectPipeErr(res, err);
      }
      return undefined;
    }
  });

  router.get('/:pipeId/download', (req, res) => {
    if (!directPipeManager) {
      return res.status(501).json({ error: 'Direct pipe not configured' });
    }
    const pipeId =
      typeof req.params.pipeId === 'string' ? req.params.pipeId.trim() : '';
    const rawTok =
      req.query && typeof req.query.tok === 'string'
        ? req.query.tok.trim()
        : '';
    // Always verify outside presence checks so user input cannot guard the token check
    const tokenPayload = verifyDirectPipeToken(rawTok, pipeId);

    const proceedDownload = (callerId) => {
      let downloadHandle;
      try {
        downloadHandle = directPipeManager.beginDownload(pipeId, callerId);
      } catch (err) {
        writeDirectPipeErr(res, err);
        return;
      }

      const { offer, stream, cleanup } = downloadHandle;
      const startOffset =
        Number.isInteger(offer.startOffset) && offer.startOffset > 0
          ? offer.startOffset
          : 0;
      const remainingBytes =
        offer.size > 0 ? Math.max(0, offer.size - startOffset) : 0;
      const safeName = offer.filename.replace(/["\r\n]/g, '_');
      res.setHeader(
        'Content-Type',
        sanitizeHeaderValue(offer.contentType, 'application/octet-stream'),
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeName}"`,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-AirBridge-Start-Offset', String(startOffset));
      if (offer.relativePath) {
        res.setHeader(
          'X-AirBridge-Relative-Path',
          formatHeaderSafePath(offer.relativePath),
        );
      }
      if (offer.batchId) {
        res.setHeader('X-AirBridge-Batch-Id', offer.batchId);
      }
      if (offer.fileId) {
        res.setHeader('X-AirBridge-File-Id', offer.fileId);
      }
      if (startOffset > 0 && offer.size > 0) {
        res.setHeader('Content-Length', String(remainingBytes));
        res.setHeader(
          'Content-Range',
          `bytes ${startOffset}-${offer.size - 1}/${offer.size}`,
        );
        res.status(206);
      } else {
        if (offer.size > 0) {
          res.setHeader('Content-Length', String(offer.size));
        }
        res.status(200);
      }

      const startedAt = now();
      let lastEmit = startedAt;
      let streamTransferred = 0;
      let finalized = false;

      const emitErrorOnce = (errMsg) => {
        if (finalized) return;
        finalized = true;
        const totalTransferred = startOffset + streamTransferred;
        cleanup(new DirectPipeError(DIRECT_PIPE_ERROR_CODES.ABORTED, errMsg));
        emitParticipants(offer, {
          type: 'direct_pipe_error',
          pipeId: offer.pipeId,
          transferred: totalTransferred,
          total: offer.size,
          error: errMsg,
        });
      };

      const progressTransform = new Transform({
        transform(chunk, _encoding, callback) {
          streamTransferred += chunk.length;
          const totalTransferred = startOffset + streamTransferred;
          const current = now();
          if (current - lastEmit >= PROGRESS_THROTTLE_MS) {
            lastEmit = current;
            const elapsedSec = Math.max(0.001, (current - startedAt) / 1000);
            const speedBps = streamTransferred / elapsedSec;
            const etaSecs =
              speedBps > 0 && offer.size > totalTransferred
                ? (offer.size - totalTransferred) / speedBps
                : 0;
            emitParticipants(offer, {
              type: 'direct_pipe_progress',
              pipeId: offer.pipeId,
              transferred: totalTransferred,
              total: offer.size,
              speedBps,
              etaSecs,
            });
          }
          callback(null, chunk);
        },
      });

      const onResClose = () => {
        if (!res.writableEnded) {
          emitErrorOnce('Connection closed during transfer');
        }
      };
      res.once('close', onResClose);

      pipeline(stream, progressTransform, res, (err) => {
        res.removeListener('close', onResClose);
        if (finalized) return;

        if (err) {
          emitErrorOnce('Connection closed during transfer');
          return;
        }
        if (remainingBytes > 0 && streamTransferred < remainingBytes) {
          emitErrorOnce('Transfer interrupted');
          return;
        }

        finalized = true;
        const totalTransferred = startOffset + streamTransferred;
        const elapsedSec = Math.max(0.001, (now() - startedAt) / 1000);
        const speedBps = streamTransferred / elapsedSec;
        cleanup(null, {
          transferred: totalTransferred,
          total: offer.size,
          speedBps,
        });
        if (offer.targetId) {
          const doneMsg = {
            type: 'direct_pipe_done',
            pipeId: offer.pipeId,
            transferred: totalTransferred,
            total: offer.size,
            speedBps,
          };
          if (offer.batchId) {
            doneMsg.batchId = offer.batchId;
          }
          if (offer.fileId) {
            doneMsg.fileId = offer.fileId;
          }
          sendToDevice(offer.targetId, doneMsg);
        }
      });
    };

    if (tokenPayload && tokenPayload.targetId) {
      proceedDownload(tokenPayload.targetId);
      return undefined;
    }

    return requireOfficeAuth(req, res, () => {
      proceedDownload(resolveCallerDeviceId(req));
    });
  });

  router.post('/:pipeId/decline', requireOfficeAuth, (req, res) => {
    if (!directPipeManager) {
      return res.status(501).json({ error: 'Direct pipe not configured' });
    }
    const pipeId =
      typeof req.params.pipeId === 'string' ? req.params.pipeId.trim() : '';
    const callerId = resolveCallerDeviceId(req);

    try {
      const offer = directPipeManager.decline(pipeId, callerId);
      if (offer.senderId) {
        const declineMsg = {
          type: 'direct_pipe_declined',
          pipeId: offer.pipeId,
        };
        if (offer.batchId) {
          declineMsg.batchId = offer.batchId;
        }
        if (offer.fileId) {
          declineMsg.fileId = offer.fileId;
        }
        sendToDevice(offer.senderId, declineMsg);
      }
      return res.status(200).json({
        success: true,
        pipeId: offer.pipeId,
      });
    } catch (err) {
      writeDirectPipeErr(res, err);
      return undefined;
    }
  });

  return router;
}

module.exports = { createDirectPipeRouter };

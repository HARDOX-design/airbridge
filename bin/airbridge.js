#!/usr/bin/env node
'use strict';

const path = require('node:path');
const pkg = require('../package.json');
const { parseArgs, getHelpText } = require('./lib/args');
const { ensureServerRunning } = require('./lib/serverControl');
const { collectUploadItems, uploadItems } = require('./lib/upload');
const { readStdinText, pushClipboardText } = require('./lib/clipboard');
const { sendDesktopNotification } = require('./lib/notify');
const { installContextMenu, uninstallContextMenu } = require('./lib/contextMenu');

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(1)} ${units[idx]}`;
}

async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const env = io.env || process.env;
  const cwd = io.cwd || process.cwd();
  const projectRoot = io.projectRoot || path.resolve(__dirname, '..');

  let parsed;
  try {
    parsed = parseArgs(argv, env);
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    stderr.write('Run "airbridge --help" for usage information.\n');
    return 1;
  }

  if (parsed.help || (!parsed.command && !parsed.version)) {
    stdout.write(`${getHelpText()}\n`);
    return 0;
  }

  if (parsed.version) {
    stdout.write(`airbridge v${pkg.version}\n`);
    return 0;
  }

  try {
    if (parsed.command === 'install-context-menu') {
      const result = await installContextMenu({
        platform: parsed.platform || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(`Installed ${result.label}:\n  ${result.path}\n`);
      }
      return 0;
    }

    if (parsed.command === 'uninstall-context-menu') {
      const result = await uninstallContextMenu({
        platform: parsed.platform || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.removed) {
        stdout.write(`Removed context menu action:\n  ${result.path}\n`);
      } else {
        stdout.write(`No context menu action found at:\n  ${result.path}\n`);
      }
      return 0;
    }

    if (parsed.command === 'clipboard') {
      let text = parsed.text;
      if (parsed.readStdin) {
        text = await readStdinText(stdin);
      }
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error('Clipboard text is required. Pass -t "<text>" or pipe stdin with -t -.');
      }

      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const response = await pushClipboardText({
        baseUrl: parsed.baseUrl,
        text,
        sender: parsed.sender || undefined,
        pin: parsed.pin,
      });

      if (parsed.json) {
        stdout.write(`${JSON.stringify({ ...response, serverStarted: serverState.started }, null, 2)}\n`);
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
        stdout.write(`Clipboard synced (${Buffer.byteLength(text, 'utf8')} B): ${preview.replace(/\r?\n/g, ' ')}\n`);
      }

      if (parsed.notify) {
        await sendDesktopNotification('AirBridge', 'Clipboard text synced to connected devices.');
      }
      return 0;
    }

    if (parsed.command === 'send') {
      const { items, skippedHidden } = await collectUploadItems(parsed.paths, cwd);
      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const response = await uploadItems({
        baseUrl: parsed.baseUrl,
        items,
        recipients: parsed.recipients,
        sender: parsed.sender || undefined,
        pin: parsed.pin,
      });

      const uploaded = Array.isArray(response && response.files) ? response.files : [];
      const totalBytes = uploaded.reduce((sum, file) => sum + (Number(file.size) || 0), 0);

      if (parsed.json) {
        stdout.write(`${JSON.stringify({
          ...response,
          skippedHidden,
          serverStarted: serverState.started,
        }, null, 2)}\n`);
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        stdout.write(`Uploaded ${uploaded.length} file(s) (${formatBytes(totalBytes)}) to ${parsed.baseUrl}:\n`);
        for (const file of uploaded) {
          stdout.write(`  - ${file.relativePath || file.name} (${formatBytes(file.size)})\n`);
        }
        if (skippedHidden.length > 0) {
          stdout.write(`Skipped ${skippedHidden.length} hidden dot-prefixed item(s).\n`);
        }
      }

      if (parsed.notify) {
        const msg = uploaded.length === 1
          ? `Sent ${uploaded[0].relativePath || uploaded[0].name} (${formatBytes(totalBytes)})`
          : `Sent ${uploaded.length} files (${formatBytes(totalBytes)})`;
        await sendDesktopNotification('AirBridge', msg);
      }
      return 0;
    }

    throw new Error(`Unsupported command: ${parsed.command}`);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    stderr.write(`Error: ${message}\n`);
    if (parsed && parsed.notify) {
      await sendDesktopNotification('AirBridge Error', message);
    }
    return 1;
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}

module.exports = { runCli };

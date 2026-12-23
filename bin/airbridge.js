#!/usr/bin/env node
'use strict';

const path = require('node:path');
const pkg = require('../package.json');
const { parseArgs, getHelpText } = require('./lib/args');
const {
  ensureServerRunning,
  isLoopbackHost,
  getServerStatus,
  startServer,
  stopServer,
  restartServer,
} = require('./lib/serverControl');
const {
  enableAutostart,
  disableAutostart,
  getAutostartStatus,
} = require('./lib/autostart');
const {
  collectUploadItems,
  uploadItems,
  uploadStdin,
} = require('./lib/upload');
const { readHostRuntimeToken, stageLocalPaths } = require('./lib/stage');
const { createProgressReporter, formatBytes } = require('./lib/progress');
const { createShareLinkForUpload } = require('./lib/qr');
const {
  validateExcludePatterns,
  loadExcludePatternsFromFile,
} = require('../server/lib/excludePatterns');
const {
  readStdinText,
  pushClipboardText,
  fetchClipboardHistory,
} = require('./lib/clipboard');
const { listRemoteFiles, downloadTargets } = require('./lib/receive');
const { fetchPeers } = require('./lib/wsPeers');
const { watchFiles } = require('./lib/watch');
const { sendDesktopNotification } = require('./lib/notify');
const {
  installContextMenu,
  uninstallContextMenu,
  getContextMenuStatus,
} = require('./lib/contextMenu');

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
    if (parsed.command === 'autostart') {
      const action = parsed.autostartAction || 'status';
      const autostartOptions = {
        platform: parsed.platform || undefined,
        homeDir: io.homeDir || undefined,
        appDataDir: io.appDataDir || undefined,
        xdgConfigHome: io.xdgConfigHome || undefined,
        projectRoot,
        execFileImpl: io.execFileImpl || undefined,
      };
      if (action === 'on' || action === 'enable' || action === 'install') {
        const result = await enableAutostart(autostartOptions);
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          stdout.write(
            `Enabled launch at startup (${result.label}):\n  ${result.path}\n`,
          );
        }
        return 0;
      }
      if (action === 'off' || action === 'disable' || action === 'uninstall') {
        const result = await disableAutostart(autostartOptions);
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.removed) {
          stdout.write(`Disabled launch at startup:\n  ${result.path}\n`);
        } else {
          stdout.write(`Launch at startup was already disabled.\n`);
        }
        return 0;
      }
      const status = await getAutostartStatus(autostartOptions);
      if (parsed.json) {
        stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      } else {
        stdout.write(
          `Launch at startup (${status.platform}/${status.method || 'none'}): ${status.enabled ? 'enabled' : 'disabled'}\n${status.path ? `  ${status.path}\n` : ''}`,
        );
      }
      return 0;
    }

    if (parsed.command === 'status') {
      const status = await getServerStatus({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        portExplicit: parsed.portExplicit,
        url: parsed.url,
        env,
        appDataDir: io.appDataDir || undefined,
        homeDir: io.homeDir || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      } else if (status.running) {
        stdout.write('AirBridge server: running\n');
        if (status.pid) {
          stdout.write(`  PID:        ${status.pid}\n`);
        }
        stdout.write(`  HTTP Port:  ${status.httpPort}\n`);
        stdout.write(
          `  HTTPS Port: ${status.httpsPort ? status.httpsPort : 'disabled'}\n`,
        );
        stdout.write(`  Local URL:  ${status.localUrl}\n`);
        stdout.write(`  LAN URL:    ${status.url}\n`);
        if (status.httpsUrl) {
          stdout.write(`  HTTPS URL:  ${status.httpsUrl}\n`);
        }
      } else {
        stdout.write(
          `AirBridge server: stopped (configured HTTP port ${status.httpPort})\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'start') {
      const result = await startServer({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        portExplicit: parsed.portExplicit,
        url: parsed.url,
        projectRoot,
        env,
        appDataDir: io.appDataDir || undefined,
        homeDir: io.homeDir || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const prefix = result.alreadyRunning
          ? 'AirBridge server is already running'
          : 'Started AirBridge server';
        stdout.write(`${prefix} at ${result.localUrl}\n`);
        if (result.pid) {
          stdout.write(`  PID:        ${result.pid}\n`);
        }
        stdout.write(`  LAN URL:    ${result.url}\n`);
        if (result.httpsUrl) {
          stdout.write(`  HTTPS URL:  ${result.httpsUrl}\n`);
        }
      }
      return 0;
    }

    if (parsed.command === 'stop') {
      const result = await stopServer({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        portExplicit: parsed.portExplicit,
        url: parsed.url,
        env,
        appDataDir: io.appDataDir || undefined,
        homeDir: io.homeDir || undefined,
        fetchImpl: io.fetchImpl || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.stopped) {
        stdout.write(
          `Stopped AirBridge server (HTTP port ${result.httpPort}${result.pid ? `, PID ${result.pid}` : ''}).\n`,
        );
      } else {
        stdout.write(
          `AirBridge server is not running on HTTP port ${result.httpPort}.\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'restart') {
      const result = await restartServer({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        portExplicit: parsed.portExplicit,
        url: parsed.url,
        projectRoot,
        env,
        appDataDir: io.appDataDir || undefined,
        homeDir: io.homeDir || undefined,
        fetchImpl: io.fetchImpl || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(`Restarted AirBridge server at ${result.localUrl}\n`);
        if (result.pid) {
          stdout.write(`  PID:        ${result.pid}\n`);
        }
        stdout.write(`  HTTP Port:  ${result.httpPort}\n`);
        stdout.write(
          `  HTTPS Port: ${result.httpsPort ? result.httpsPort : 'disabled'}\n`,
        );
        stdout.write(`  LAN URL:    ${result.url}\n`);
      }
      return 0;
    }

    if (parsed.command === 'context-menu') {
      const action = parsed.contextMenuAction || 'status';
      if (action === 'on' || action === 'enable' || action === 'install') {
        const result = await installContextMenu({
          platform: parsed.platform || undefined,
          homeDir: io.homeDir || undefined,
          appDataDir: io.appDataDir || undefined,
          execFileImpl: io.execFileImpl || undefined,
        });
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          stdout.write(`Installed ${result.label}:\n  ${result.path}\n`);
        }
        return 0;
      }
      if (action === 'off' || action === 'disable' || action === 'uninstall') {
        const result = await uninstallContextMenu({
          platform: parsed.platform || undefined,
          homeDir: io.homeDir || undefined,
          appDataDir: io.appDataDir || undefined,
          execFileImpl: io.execFileImpl || undefined,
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
      const status = await getContextMenuStatus({
        platform: parsed.platform || undefined,
        homeDir: io.homeDir || undefined,
        appDataDir: io.appDataDir || undefined,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      } else {
        stdout.write(
          `Context menu (${status.platform}): ${status.installed ? 'enabled' : 'disabled'}\n  ${status.path}\n`,
        );
      }
      return 0;
    }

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

    if (parsed.command === 'ls') {
      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const { files } = await listRemoteFiles({
        baseUrl: parsed.baseUrl,
        pin: parsed.pin,
        fetchImpl: io.fetchImpl || undefined,
      });

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ files, serverStarted: serverState.started }, null, 2)}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        if (files.length === 0) {
          stdout.write(`No shared files found at ${parsed.baseUrl}.\n`);
        } else {
          for (const item of files) {
            if (item.isDirectory) {
              const countLabel = Number.isFinite(item.fileCount)
                ? `${item.fileCount} file(s), `
                : '';
              stdout.write(
                `dir   ${item.name}/  (${countLabel}${formatBytes(item.size)})\n`,
              );
            } else {
              stdout.write(`file  ${item.name}  (${formatBytes(item.size)})\n`);
            }
          }
        }
      }
      return 0;
    }

    if (parsed.command === 'get') {
      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const outDir = parsed.out ? path.resolve(cwd, parsed.out) : cwd;
      const progress = createProgressReporter({
        stderr,
        enabled: parsed.progress && !parsed.json && !parsed.stdout,
        ...io.progressOptions,
      });
      const result = await downloadTargets({
        baseUrl: parsed.baseUrl,
        targets: parsed.paths,
        outDir,
        toStdout: parsed.stdout,
        zip: parsed.zip,
        all: parsed.all,
        overwrite: parsed.overwrite,
        rename: parsed.rename,
        resume: parsed.resume,
        concurrency: parsed.concurrency,
        archiveStream: parsed.archiveStream,
        pin: parsed.pin,
        stdout,
        fetchImpl: io.fetchImpl || undefined,
        progress,
      });

      if (parsed.stdout) {
        return 0;
      }

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ...result, serverStarted: serverState.started }, null, 2)}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        if (result.files.length === 0) {
          stdout.write(`No shared files to download from ${parsed.baseUrl}.\n`);
        } else {
          stdout.write(
            `Downloaded ${result.files.length} file(s) (${formatBytes(result.totalBytes)}) to ${result.outDir}:\n`,
          );
          for (const file of result.files) {
            const relLocal =
              parsed.rename && file.localPath
                ? path
                    .relative(result.outDir, file.localPath)
                    .replace(/\\/g, '/')
                : null;
            const renamedLabel =
              relLocal && relLocal !== file.remotePath
                ? `${file.remotePath} -> ${relLocal}`
                : file.remotePath;
            stdout.write(`  - ${renamedLabel} (${formatBytes(file.size)})\n`);
          }
        }
      }

      if (parsed.notify && result.files.length > 0) {
        const msg =
          result.files.length === 1
            ? `Received ${result.files[0].remotePath} (${formatBytes(result.totalBytes)})`
            : `Received ${result.files.length} files (${formatBytes(result.totalBytes)})`;
        await sendDesktopNotification('AirBridge', msg);
      }
      return 0;
    }

    if (parsed.command === 'watch') {
      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const outDir = parsed.out ? path.resolve(cwd, parsed.out) : cwd;

      if (!parsed.json && serverState.started) {
        stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
      }

      const abortController = new AbortController();
      const onSigInt = () => {
        abortController.abort();
      };
      const onSigTerm = () => {
        abortController.abort();
      };
      const onExternalAbort = () => {
        abortController.abort();
      };
      if (io.signal) {
        if (io.signal.aborted) {
          abortController.abort();
        } else {
          io.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      process.on('SIGINT', onSigInt);
      process.on('SIGTERM', onSigTerm);

      try {
        await watchFiles({
          baseUrl: parsed.baseUrl,
          outDir,
          overwrite: parsed.overwrite,
          rename: parsed.rename,
          concurrency: parsed.concurrency,
          pin: parsed.pin,
          name: parsed.sender || 'AirBridge CLI',
          fetchImpl: io.fetchImpl || undefined,
          WebSocketImpl: io.WebSocketImpl || undefined,
          signal: abortController.signal,
          initialReconnectDelayMs: io.initialReconnectDelayMs,
          maxReconnectDelayMs: io.maxReconnectDelayMs,
          onConnected: ({ clientId, reconnected }) => {
            if (parsed.json) {
              stdout.write(
                `${JSON.stringify({
                  type: 'connected',
                  baseUrl: parsed.baseUrl,
                  outDir,
                  clientId,
                  reconnected,
                  serverStarted: serverState.started,
                })}\n`,
              );
            } else if (reconnected) {
              stderr.write(`Reconnected to ${parsed.baseUrl}\n`);
            } else {
              stdout.write(
                `Watching ${parsed.baseUrl} -> ${outDir} (Ctrl+C to stop)\n`,
              );
            }
          },
          onFileReceived: ({
            remotePath,
            localPath,
            size,
            renamed,
            sender,
            senderDeviceId,
          }) => {
            const relLocal = path
              .relative(outDir, localPath)
              .replace(/\\/g, '/');
            if (parsed.json) {
              stdout.write(
                `${JSON.stringify({
                  type: 'file_received',
                  remotePath,
                  localPath,
                  size,
                  renamed,
                  sender,
                  senderDeviceId,
                })}\n`,
              );
            } else {
              const namePart = renamed
                ? `${remotePath} -> ${relLocal}`
                : remotePath;
              const fromPart = sender ? ` from ${sender}` : '';
              stdout.write(
                `Received ${namePart} (${formatBytes(size)})${fromPart}\n`,
              );
            }
            if (parsed.notify) {
              sendDesktopNotification(
                'AirBridge',
                `Received ${renamed ? relLocal : remotePath} (${formatBytes(size)})`,
              ).catch(() => {});
            }
          },
          onFileError: ({ remotePath, error, sender }) => {
            const message =
              error && error.message ? error.message : String(error);
            if (parsed.json) {
              stdout.write(
                `${JSON.stringify({
                  type: 'download_error',
                  remotePath,
                  error: message,
                  sender,
                })}\n`,
              );
            } else {
              stderr.write(`Error downloading ${remotePath}: ${message}\n`);
            }
          },
          onReconnecting: ({ attempt, delayMs, reason }) => {
            if (parsed.json) {
              stdout.write(
                `${JSON.stringify({
                  type: 'reconnecting',
                  attempt,
                  delayMs,
                  reason,
                })}\n`,
              );
            } else {
              stderr.write(
                `Disconnected (${reason}); reconnecting in ${delayMs}ms (attempt ${attempt})...\n`,
              );
            }
          },
        });
      } finally {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
        if (io.signal) {
          io.signal.removeEventListener('abort', onExternalAbort);
        }
      }

      return 0;
    }

    if (parsed.command === 'peers') {
      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const result = await fetchPeers({
        baseUrl: parsed.baseUrl,
        pin: parsed.pin,
        timeoutMs: io.wsTimeoutMs || undefined,
        WebSocketImpl: io.WebSocketImpl || undefined,
      });

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              peers: result.peers,
              clientId: result.clientId,
              serverStarted: serverState.started,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        if (result.peers.length === 0) {
          stdout.write(
            `No other peers currently connected to ${parsed.baseUrl}.\n`,
          );
        } else {
          for (const peer of result.peers) {
            const parts = [
              peer.id || 'unknown',
              peer.name || 'Device',
              peer.os || 'Unknown',
            ];
            if (peer.ip) {
              parts.push(peer.ip);
            }
            stdout.write(`${parts.join('\t')}\n`);
          }
        }
      }
      return 0;
    }

    if (parsed.command === 'clipboard') {
      if (parsed.get) {
        const serverState = await ensureServerRunning({
          baseUrl: parsed.baseUrl,
          host: parsed.host,
          port: parsed.port,
          autoStart: parsed.autoStart,
          projectRoot,
          env,
        });

        const { items, latest } = await fetchClipboardHistory({
          baseUrl: parsed.baseUrl,
          pin: parsed.pin,
          fetchImpl: io.fetchImpl || undefined,
        });

        if (parsed.json) {
          stdout.write(
            `${JSON.stringify(
              {
                items,
                latest,
                serverStarted: serverState.started,
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        }

        if (!latest) {
          throw new Error('No clipboard text available.');
        }

        stdout.write(latest.text);
        return 0;
      }

      let text = parsed.text;
      if (parsed.readStdin) {
        text = await readStdinText(stdin);
      }
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error(
          'Clipboard text is required. Pass -t "<text>" or pipe stdin with -t -.',
        );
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
        fetchImpl: io.fetchImpl || undefined,
      });

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify({ ...response, serverStarted: serverState.started }, null, 2)}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
        stdout.write(
          `Clipboard synced (${Buffer.byteLength(text, 'utf8')} B): ${preview.replace(/\r?\n/g, ' ')}\n`,
        );
      }

      if (parsed.notify) {
        await sendDesktopNotification(
          'AirBridge',
          'Clipboard text synced to connected devices.',
        );
      }
      return 0;
    }

    if (parsed.command === 'send') {
      const hasDashTarget =
        Array.isArray(parsed.paths) && parsed.paths.includes('-');
      const isImplicitStdin =
        (!Array.isArray(parsed.paths) || parsed.paths.length === 0) &&
        Boolean(stdin && !stdin.isTTY);
      const isStdinMode = hasDashTarget || isImplicitStdin;

      if (hasDashTarget && parsed.paths.length > 1) {
        throw new Error(
          'Cannot combine "-" (stdin) with file or folder paths.',
        );
      }

      if (
        !isStdinMode &&
        (!Array.isArray(parsed.paths) || parsed.paths.length === 0)
      ) {
        throw new Error('At least one file or folder path is required.');
      }

      const combinedExcludePatterns = [...(parsed.exclude || [])];
      for (const excludeFile of parsed.excludeFiles || []) {
        const resolvedExcludeFile = path.resolve(cwd, excludeFile);
        const filePatterns =
          await loadExcludePatternsFromFile(resolvedExcludeFile);
        combinedExcludePatterns.push(...filePatterns);
      }

      const excludeValidation = validateExcludePatterns(
        combinedExcludePatterns,
      );
      if (!excludeValidation.ok) {
        throw new Error(excludeValidation.error);
      }
      const excludePatterns = excludeValidation.patterns;

      const serverState = await ensureServerRunning({
        baseUrl: parsed.baseUrl,
        host: parsed.host,
        port: parsed.port,
        autoStart: parsed.autoStart,
        projectRoot,
        env,
      });

      const progress = createProgressReporter({
        stderr,
        enabled: parsed.progress && !parsed.json && !parsed.stdout,
        ...io.progressOptions,
      });

      const abortController = new AbortController();
      const onSigInt = () => {
        abortController.abort();
      };
      const onExternalAbort = () => {
        abortController.abort();
      };
      if (io.signal) {
        if (io.signal.aborted) {
          abortController.abort();
        } else {
          io.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      process.on('SIGINT', onSigInt);

      let response = null;
      let skippedHidden = [];

      try {
        if (isStdinMode) {
          response = await uploadStdin({
            baseUrl: parsed.baseUrl,
            stdin,
            filename: parsed.name,
            recipients: parsed.recipients,
            sender: parsed.sender || undefined,
            pin: parsed.pin,
            fetchImpl: io.fetchImpl || undefined,
            signal: abortController.signal,
            progress,
            parallelThresholdBytes: io.parallelThresholdBytes,
            chunkSizeBytes: io.chunkSizeBytes,
            concurrency: parsed.concurrency,
          });
        } else {
          const resolvedPaths = parsed.paths.map((rawPath) =>
            path.resolve(cwd, rawPath),
          );
          const hostToken =
            !io.disableLocalStage && isLoopbackHost(parsed.host)
              ? readHostRuntimeToken(parsed.port, env)
              : null;

          if (hostToken) {
            try {
              response = await stageLocalPaths({
                baseUrl: parsed.baseUrl,
                paths: resolvedPaths,
                hostToken,
                recipients: parsed.recipients,
                excludePatterns,
                sender: parsed.sender || undefined,
                fetchImpl: io.fetchImpl || undefined,
              });
              skippedHidden = Array.isArray(response && response.skippedHidden)
                ? response.skippedHidden
                : [];
            } catch (stageErr) {
              // Fall back to CLI-filtered HTTP upload if the host token is stale
              // or if an older server does not recognize excludePatterns.
              if (
                (stageErr &&
                  stageErr.statusCode === 403 &&
                  /verified host token/i.test(stageErr.message)) ||
                (stageErr && stageErr.excludeUnsupported === true)
              ) {
                response = null;
              } else {
                throw stageErr;
              }
            }
          }

          if (!response) {
            const collected = await collectUploadItems(parsed.paths, cwd, {
              excludePatterns,
            });
            skippedHidden = collected.skippedHidden;
            response = await uploadItems({
              baseUrl: parsed.baseUrl,
              items: collected.items,
              recipients: parsed.recipients,
              sender: parsed.sender || undefined,
              pin: parsed.pin,
              fetchImpl: io.fetchImpl || undefined,
              signal: abortController.signal,
              progress,
              parallelThresholdBytes: io.parallelThresholdBytes,
              chunkSizeBytes: io.chunkSizeBytes,
              concurrency: parsed.concurrency,
            });
          }
        }
      } finally {
        process.off('SIGINT', onSigInt);
        if (io.signal) {
          io.signal.removeEventListener('abort', onExternalAbort);
        }
        progress.finish();
      }

      const uploaded = Array.isArray(response && response.files)
        ? response.files
        : [];
      const totalBytes = uploaded.reduce(
        (sum, file) => sum + (Number(file.size) || 0),
        0,
      );

      let shareLink = null;
      if (parsed.qr && uploaded.length > 0) {
        const qrOptions = {
          baseUrl: parsed.baseUrl,
          uploadedFiles: uploaded,
          pin: parsed.pin,
          qrPin: parsed.qrPin,
          qrExpire: parsed.qrExpire,
          fetchImpl: io.fetchImpl || undefined,
        };
        if (Object.prototype.hasOwnProperty.call(io, 'qrModule')) {
          qrOptions.qrModule = io.qrModule;
        }
        shareLink = await createShareLinkForUpload(qrOptions);
      }

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              ...response,
              skippedHidden,
              serverStarted: serverState.started,
              ...(shareLink
                ? {
                    shareLink: {
                      id: shareLink.id,
                      token: shareLink.token,
                      url: shareLink.shareUrl,
                      sharePath: shareLink.sharePath,
                      expiresIn: shareLink.expiresIn,
                      expiresAt: shareLink.expiresAt,
                      requirePin: shareLink.requirePin,
                      pin: shareLink.pin,
                    },
                  }
                : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${parsed.baseUrl}\n`);
        }
        const verb = response && response.staged ? 'Staged' : 'Uploaded';
        stdout.write(
          `${verb} ${uploaded.length} file(s) (${formatBytes(totalBytes)}) to ${parsed.baseUrl}:\n`,
        );
        for (const file of uploaded) {
          stdout.write(
            `  - ${file.relativePath || file.name} (${formatBytes(file.size)})\n`,
          );
        }
        if (skippedHidden.length > 0) {
          stdout.write(
            `Skipped ${skippedHidden.length} hidden dot-prefixed item(s).\n`,
          );
        }
        if (shareLink) {
          stdout.write(`\nShare link: ${shareLink.shareUrl}\n`);
          if (shareLink.requirePin && shareLink.pin) {
            stdout.write(`Share PIN:  ${shareLink.pin}\n`);
          }
          if (shareLink.qrText) {
            stdout.write(`\n${shareLink.qrText}\n`);
          }
        }
      }

      if (parsed.notify) {
        const msg =
          uploaded.length === 1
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

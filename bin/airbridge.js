#!/usr/bin/env node
'use strict';

const path = require('node:path');
const pkg = require('../package.json');
const { parseArgs, getHelpText } = require('./lib/args');

const MAX_DISPLAYED_SKIPPED_SYMLINKS = 5;

function formatSkippedSymlinkReason(reason) {
  switch (reason) {
    case 'not_followed':
      return 'not followed';
    case 'broken':
      return 'broken target';
    case 'outside_root':
      return 'outside root';
    case 'unsupported_target':
      return 'unsupported target';
    case 'cycle':
      return 'cycle';
    default:
      return typeof reason === 'string' && reason ? reason : 'skipped';
  }
}

function formatCliUpdateStatus(updateStatus) {
  if (!updateStatus || typeof updateStatus !== 'object') return null;
  const state = updateStatus.status;
  if (typeof state !== 'string' || !state) return null;
  const latest = updateStatus.latestVersion
    ? `v${String(updateStatus.latestVersion).replace(/^v/, '')}`
    : null;
  const downloaded = updateStatus.downloadedVersion
    ? `v${String(updateStatus.downloadedVersion).replace(/^v/, '')}`
    : latest;

  switch (state) {
    case 'ready':
      return downloaded
        ? `ready (${downloaded} downloaded - restart AirBridge to apply)`
        : 'ready (restart AirBridge to apply)';
    case 'available':
      return latest ? `available (${latest})` : 'available';
    case 'up_to_date':
      return 'up to date';
    case 'checking':
      return 'checking for updates';
    case 'downloading':
      return latest ? `downloading (${latest})` : 'downloading';
    case 'error':
      return 'check failed';
    case 'unsupported':
      return 'unsupported platform';
    case 'disabled':
      return 'disabled';
    case 'idle':
      return 'idle';
    default:
      return state;
  }
}

function hasSendOnlyFlags(parsed) {
  return Boolean(
    parsed.qr ||
    parsed.qrPin !== null ||
    parsed.qrMaxDownloads !== null ||
    parsed.qrSingleUse ||
    parsed.wait ||
    parsed.waitTimeoutMs !== null ||
    parsed.ephemeral ||
    parsed.vault ||
    parsed.directOnly ||
    parsed.directTimeoutMs !== null ||
    (Array.isArray(parsed.recipients) && parsed.recipients.length > 0) ||
    (Array.isArray(parsed.exclude) && parsed.exclude.length > 0) ||
    (Array.isArray(parsed.excludeFiles) && parsed.excludeFiles.length > 0) ||
    parsed.sender !== null,
  );
}

function buildProfileOptions(io, env, cwd) {
  return {
    configPath: io.hostsConfigPath || undefined,
    env,
    homeDir: io.homeDir || undefined,
    appDataDir: io.appDataDir || undefined,
    xdgConfigHome: io.xdgConfigHome || undefined,
    platform: io.platform || undefined,
    cwd: cwd || undefined,
  };
}

function formatTable(headers, rows) {
  const widths = headers.map((h, colIdx) => {
    let max = h.length;
    for (const row of rows) {
      const cell = String(row[colIdx] ?? '');
      if (cell.length > max) max = cell.length;
    }
    return max;
  });

  const formatRow = (cols) =>
    cols
      .map((col, idx) =>
        idx === cols.length - 1
          ? String(col ?? '')
          : String(col ?? '').padEnd(widths[idx]),
      )
      .join('  ');

  return [formatRow(headers), ...rows.map(formatRow)].join('\n');
}

function buildHostsAddCommand(host, usedAliases = null) {
  const { deriveHostAlias } = require('./lib/hostProfiles');
  const baseAlias = deriveHostAlias(
    host.baseUrl,
    host.hostname || host.displayName,
  );
  const suggestedAlias = usedAliases
    ? allocateUniqueAlias(baseAlias, usedAliases)
    : baseAlias;
  const hostnameFlag = host.hostname ? ` --hostname ${host.hostname}` : '';
  return `airbridge hosts add ${suggestedAlias} --url ${host.baseUrl}${hostnameFlag}`;
}

function allocateUniqueAlias(baseAlias, usedAliases) {
  let candidate = baseAlias;
  let suffix = 2;
  while (usedAliases.has(candidate)) {
    const suffixStr = `-${suffix}`;
    candidate = `${baseAlias.slice(0, 64 - suffixStr.length)}${suffixStr}`;
    suffix += 1;
  }
  usedAliases.add(candidate);
  return candidate;
}

function maybeRememberTarget(parsed, target, serverState, profileOptions) {
  if (!parsed || !parsed.remember) return null;
  const { deriveHostAlias, upsertHostProfile } = require('./lib/hostProfiles');
  const infoHostname =
    serverState &&
    serverState.info &&
    typeof serverState.info.hostname === 'string'
      ? serverState.info.hostname
      : null;
  const hostname = infoHostname || target.hostname || undefined;
  const alias =
    typeof parsed.remember === 'string'
      ? parsed.remember
      : target.hostAlias || deriveHostAlias(target.baseUrl, hostname);
  const saved = upsertHostProfile(
    {
      alias,
      baseUrl: target.baseUrl,
      hostname,
      pin:
        target.pin !== null && target.pin !== undefined
          ? target.pin
          : undefined,
      fingerprint:
        target.fingerprint !== null && target.fingerprint !== undefined
          ? target.fingerprint
          : undefined,
      caCert:
        target.caCert !== null && target.caCert !== undefined
          ? target.caCert
          : undefined,
    },
    profileOptions,
  );
  return saved.redacted;
}

function resolveCommandTarget(parsed, profileOptions) {
  const { resolveCliConnectionTarget } = require('./lib/serverControl');
  return resolveCliConnectionTarget(parsed, {
    ...profileOptions,
    allowDefaultHost: true,
  });
}

async function ensureTargetServerRunning(
  target,
  parsed,
  { projectRoot, env, profileOptions, io, stdin, stderr, httpsAgent },
) {
  const { ensureServerRunning } = require('./lib/serverControl');
  const serverState = await ensureServerRunning({
    baseUrl: target.baseUrl,
    host: target.host,
    port: target.port,
    hostAlias: target.hostAlias,
    targetSource: target.targetSource,
    hostname: target.hostname,
    autoStart: parsed.autoStart && !target.disableAutoStart,
    projectRoot,
    env,
    profileOptions,
    stdin,
    stderr,
    json: parsed.json,
    probeImpl: io.probeImpl || undefined,
    httpsAgent,
    discoverHostsImpl: io.discoverHostsImpl || undefined,
    promptLineImpl: io.promptLineImpl || undefined,
    recoveryTimeoutMs: io.recoveryTimeoutMs || undefined,
  });
  if (serverState && serverState.recovered && serverState.target) {
    Object.assign(target, serverState.target);
  }
  return serverState;
}

async function connectCommandTarget(
  parsed,
  profileOptions,
  { projectRoot, env, io, stdin, stderr, configureTlsClient },
) {
  const target = resolveCommandTarget(parsed, profileOptions);
  const tlsContext = configureTlsClient({
    caCert: target.caCert,
    fingerprint: target.fingerprint,
    insecure: parsed.insecure,
  });
  const serverState = await ensureTargetServerRunning(target, parsed, {
    projectRoot,
    env,
    profileOptions,
    io,
    stdin,
    stderr,
    httpsAgent: tlsContext.httpsAgent,
  });
  return { target, serverState, ...tlsContext };
}

async function runWithTransferAbortSignal(externalSignal, fn) {
  const abortController = new AbortController();
  const onSigInt = () => {
    abortController.abort();
  };
  const onExternalAbort = () => {
    abortController.abort();
  };
  let attachedExternalAbort = false;
  let attachedSigInt = false;

  if (externalSignal) {
    if (externalSignal.aborted) {
      abortController.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      attachedExternalAbort = true;
    }
  }

  if (!abortController.signal.aborted) {
    process.on('SIGINT', onSigInt);
    attachedSigInt = true;
  }

  try {
    return await fn(abortController.signal);
  } finally {
    if (attachedSigInt) {
      process.off('SIGINT', onSigInt);
    }
    if (attachedExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

function createWaitProgressHandler(stdout) {
  return (ev) => {
    if (ev.event === 'download_started') {
      stdout.write(
        `Download ${ev.downloadCount}/${ev.targetDownloads} started...\n`,
      );
    } else if (ev.event === 'download_completed') {
      stdout.write(
        `Download ${ev.completedDownloads}/${ev.targetDownloads} completed.\n`,
      );
    }
  };
}

function reportWaitReceipt(receipt, { parsed, stdout, stderr }) {
  if (receipt.status === 'completed') {
    if (!parsed.json) {
      const purgeNote = receipt.ephemeral
        ? ' Vault file(s) scheduled for automatic cleanup.'
        : '';
      stdout.write(
        `Transfer confirmed (${receipt.completedDownloads}/${receipt.targetDownloads} completed).${purgeNote}\n`,
      );
    }
    return 0;
  }

  if (receipt.status === 'aborted') {
    if (!parsed.json) {
      const revokeNote = receipt.revoked
        ? ' Share link revoked and ephemeral file(s) purged.'
        : receipt.ephemeral
          ? ' Warning: failed to revoke ephemeral share link; the link may still be active.'
          : '';
      stderr.write(`Aborted waiting for download.${revokeNote}\n`);
    }
    return 130;
  }

  if (receipt.status === 'timeout') {
    if (!parsed.json) {
      const durationLabel = parsed.waitTimeout || `${parsed.waitTimeoutMs}ms`;
      if (receipt.ephemeral) {
        const statusNote = receipt.revoked
          ? ' Share link revoked and ephemeral file(s) purged.'
          : ' Warning: failed to revoke ephemeral share link; the link may still be active.';
        stderr.write(
          `Timed out waiting for recipient download after ${durationLabel}.${statusNote}\n`,
        );
      } else {
        stderr.write(
          `Timed out waiting for recipient download after ${durationLabel}. Share link remains active.\n`,
        );
      }
    }
    return 124;
  }

  if (receipt.status === 'error') {
    if (!parsed.json) {
      const reason = receipt.error || 'unknown error';
      stderr.write(`Failed while waiting for recipient download: ${reason}\n`);
    }
    return 1;
  }

  if (!parsed.json) {
    stderr.write(
      `Share link ended with status "${receipt.status}" (${receipt.completedDownloads}/${receipt.targetDownloads} completed).\n`,
    );
  }
  return 1;
}

async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const env = io.env || process.env;
  const cwd = io.cwd || process.cwd();
  const projectRoot = io.projectRoot || path.resolve(__dirname, '..');
  const profileOptions = buildProfileOptions(io, env, cwd);

  let parsed;
  try {
    parsed = parseArgs(argv, env);
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    stderr.write('Run "airbridge --help" for usage information.\n');
    return 1;
  }

  if (parsed.help) {
    const helpCommand = parsed.invokedCommand || parsed.command;
    const helpAction =
      parsed.hostsAction ||
      parsed.serviceAction ||
      parsed.autostartAction ||
      parsed.contextMenuAction ||
      parsed.completionShell ||
      null;
    stdout.write(
      `${getHelpText(helpCommand, helpAction ? { action: helpAction } : undefined)}\n`,
    );
    return 0;
  }

  if (parsed.version) {
    stdout.write(`airbridge v${pkg.version}\n`);
    return 0;
  }

  if (!parsed.command) {
    const hasNonTtyStdin = Boolean(stdin && !stdin.isTTY);
    const hasFlags = Array.isArray(argv) && argv.length > 0;
    if (hasSendOnlyFlags(parsed) || (hasNonTtyStdin && hasFlags)) {
      stderr.write(
        'Error: No command or upload target specified. To upload piped stdin, use "airbridge send" or "airbridge -" (for example: "airbridge send --qr" or "airbridge - --qr").\n',
      );
      stderr.write('Run "airbridge --help" for usage information.\n');
      return 1;
    }
    stdout.write(`${getHelpText()}\n`);
    return 0;
  }

  let tlsClient = null;
  try {
    if (parsed.command === 'completions') {
      const { generateCompletionScript } = require('./lib/completions');
      const script = generateCompletionScript(parsed.completionShell);
      stdout.write(script);
      return 0;
    }

    if (parsed.command === 'service') {
      const action = parsed.serviceAction;
      if (action === 'port') {
        const { resolveConfiguredPort } = require('./lib/portConfig');
        const port =
          parsed.cliFlags.port !== null
            ? parsed.cliFlags.port
            : resolveConfiguredPort({
                env,
                appDataDir: io.appDataDir || undefined,
                homeDir: io.homeDir || undefined,
                platform: parsed.platform || io.platform || undefined,
              });
        if (parsed.json) {
          stdout.write(
            `${JSON.stringify({ port, httpPort: port }, null, 2)}\n`,
          );
        } else {
          stdout.write(`${port}\n`);
        }
        return 0;
      }

      const {
        installService,
        uninstallService,
      } = require('./lib/serviceControl');
      if (action === 'install') {
        const result = await installService({
          platform: parsed.platform || io.platform || undefined,
          homeDir: io.homeDir || undefined,
          appDataDir: io.appDataDir || undefined,
          xdgConfigHome: io.xdgConfigHome || undefined,
          xdgDataHome: io.xdgDataHome || undefined,
          projectRoot,
          env,
          port: parsed.cliFlags.port || undefined,
          portExplicit: parsed.cliFlags.port !== null,
          installContextMenu: parsed.contextMenu,
          execFileImpl: io.execFileImpl || undefined,
          probeImpl: io.probeImpl || undefined,
          enableAutostartImpl: io.enableAutostartImpl || undefined,
          installContextMenuImpl: io.installContextMenuImpl || undefined,
          startServerImpl: io.startServerImpl || undefined,
          start: io.startServiceServer,
        });
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          let contextMenuStatus;
          if (result.contextMenu && result.contextMenu.skipped) {
            contextMenuStatus = 'Skipped (--no-context-menu)';
          } else if (result.contextMenu && result.contextMenu.installed) {
            contextMenuStatus = `Installed (${result.contextMenu.label || result.contextMenu.path})`;
          } else {
            contextMenuStatus = `Failed (${(result.contextMenu && result.contextMenu.error) || 'run: node bin/airbridge.js install-context-menu'})`;
          }
          stdout.write('\n');
          stdout.write(
            '============================================================\n',
          );
          stdout.write(
            '   AirBridge: Background Auto-Start Service Installed!      \n',
          );
          stdout.write(
            '============================================================\n',
          );
          stdout.write('\n');
          stdout.write(`  Host (This Machine):     ${result.localUrl}\n`);
          stdout.write(`  Office / Mobile Devices: ${result.url}\n`);
          if (result.downloadsDir) {
            stdout.write(`  Save Directory:          ${result.downloadsDir}\n`);
          }
          if (result.autostart && result.autostart.path) {
            stdout.write(
              `  Auto-Start Service:      ${result.autostart.path}\n`,
            );
          }
          stdout.write(`  Context Menu:            ${contextMenuStatus}\n`);
          stdout.write('\n');
          stdout.write('  [Status] Running silently in the background 24/7.\n');
          stdout.write(
            '  AirBridge starts automatically whenever this machine boots.\n',
          );
          stdout.write(
            '============================================================\n',
          );
          stdout.write('\n');
        }
        return 0;
      }

      const result = await uninstallService({
        platform: parsed.platform || io.platform || undefined,
        homeDir: io.homeDir || undefined,
        appDataDir: io.appDataDir || undefined,
        xdgConfigHome: io.xdgConfigHome || undefined,
        xdgDataHome: io.xdgDataHome || undefined,
        projectRoot,
        env,
        port: parsed.cliFlags.port || undefined,
        portExplicit: parsed.cliFlags.port !== null,
        uninstallContextMenu: parsed.contextMenu,
        execFileImpl: io.execFileImpl || undefined,
        fetchImpl: io.fetchImpl || undefined,
        probeImpl: io.probeImpl || undefined,
        disableAutostartImpl: io.disableAutostartImpl || undefined,
        uninstallContextMenuImpl: io.uninstallContextMenuImpl || undefined,
        stopServerImpl: io.stopServerImpl || undefined,
        stop: io.stopServiceServer,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        if (result.autostart && result.autostart.removed) {
          stdout.write(
            `[OK] Removed background auto-start service (${result.autostart.path}).\n`,
          );
        } else {
          stdout.write(
            '[*] Background auto-start service was not installed.\n',
          );
        }
        if (result.contextMenu && result.contextMenu.skipped) {
          stdout.write(
            '[*] Skipped context menu removal (--no-context-menu).\n',
          );
        } else if (result.contextMenu && result.contextMenu.error) {
          stderr.write(
            `[WARN] Could not remove context menu: ${result.contextMenu.error}\n`,
          );
        } else if (result.contextMenu && result.contextMenu.removed) {
          stdout.write('[OK] Removed OS context menu integration.\n');
        }
        if (result.server && result.server.error) {
          stderr.write(
            `[WARN] Could not stop running AirBridge server: ${result.server.error}\n`,
          );
        } else if (result.server && result.server.stopped) {
          stdout.write(
            `[OK] Stopped AirBridge server (HTTP port ${result.server.httpPort}${result.server.pid ? `, PID ${result.server.pid}` : ''}).\n`,
          );
        }
        stdout.write(
          '[Status] AirBridge background service stopped and uninstalled.\n',
        );
      }
      return 0;
    }
    const configureTlsClient = (tlsConfig = {}) => {
      if (tlsClient && typeof tlsClient.destroy === 'function') {
        tlsClient.destroy();
        tlsClient = null;
      }
      const caCert = tlsConfig.caCert || null;
      const fingerprint = tlsConfig.fingerprint || null;
      const insecure = Boolean(tlsConfig.insecure);
      if (caCert || fingerprint || insecure) {
        const { createTlsClient } = require('./lib/tlsClient');
        tlsClient = createTlsClient({
          caCert,
          fingerprint,
          insecure,
          cwd,
        });
        if (tlsClient.insecureWarning) {
          stderr.write(tlsClient.insecureWarning);
        }
      }
      return {
        effectiveFetchImpl:
          io.fetchImpl || (tlsClient && tlsClient.fetchImpl) || undefined,
        httpsAgent: (tlsClient && tlsClient.httpsAgent) || undefined,
        wsTlsOptions: (tlsClient && tlsClient.wsTlsOptions) || undefined,
      };
    };

    const prepareServerControl = () => {
      const serverControl = require('./lib/serverControl');
      const target = serverControl.resolveCliConnectionTarget(parsed, {
        ...profileOptions,
        allowDefaultHost: false,
      });
      const { effectiveFetchImpl, httpsAgent } = configureTlsClient({
        caCert: target.caCert,
        fingerprint: target.fingerprint,
        insecure: parsed.insecure,
      });
      return {
        serverControl,
        effectiveFetchImpl,
        options: {
          baseUrl: target.baseUrl,
          host: target.host,
          port: target.port,
          portExplicit: target.portExplicit,
          url: target.url,
          hostAlias: target.hostAlias,
          targetSource: target.targetSource,
          env,
          appDataDir: io.appDataDir || undefined,
          homeDir: io.homeDir || undefined,
          probeImpl: io.probeImpl || undefined,
          httpsAgent,
        },
      };
    };

    if (parsed.command === 'autostart') {
      const {
        enableAutostart,
        disableAutostart,
        getAutostartStatus,
      } = require('./lib/autostart');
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

    if (parsed.command === 'discover') {
      const discoverFn =
        io.discoverHostsImpl ||
        require('./lib/mdnsDiscovery').discoverAirBridgeHosts;
      const result = await discoverFn({
        timeoutMs: parsed.timeout,
        probeImpl: io.probeImpl || undefined,
      });
      const hosts = Array.isArray(result && result.hosts) ? result.hosts : [];

      let rememberedHost = null;
      let rememberedHosts = [];
      let rememberSkippedReason = null;
      let suggestedCommands = [];

      if (parsed.remember) {
        if (hosts.length === 1) {
          const {
            deriveHostAlias,
            upsertHostProfile,
          } = require('./lib/hostProfiles');
          const onlyHost = hosts[0];
          const alias =
            typeof parsed.remember === 'string'
              ? parsed.remember
              : deriveHostAlias(
                  onlyHost.baseUrl,
                  onlyHost.hostname || onlyHost.displayName,
                );
          const saved = upsertHostProfile(
            {
              alias,
              baseUrl: onlyHost.baseUrl,
              hostname: onlyHost.hostname || undefined,
              pin: parsed.pin || undefined,
            },
            profileOptions,
          );
          rememberedHost = saved.redacted;
        } else if (hosts.length === 0) {
          rememberSkippedReason =
            'No AirBridge servers were discovered on the local network.';
        } else {
          const { isInteractiveTty } = require('./lib/serverControl');
          const usedAliases = new Set();
          suggestedCommands = hosts.map((host) =>
            buildHostsAddCommand(host, usedAliases),
          );
          const interactive = isInteractiveTty({
            stdin,
            stderr,
            json: parsed.json,
          });
          if (!interactive) {
            rememberSkippedReason = `Multiple AirBridge servers (${hosts.length}) were discovered; --remember requires a single host (skipping in ${parsed.json ? '--json' : 'non-interactive'} mode).`;
          }
        }
      }

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              hosts,
              count: hosts.length,
              timeoutMs: result.timeoutMs || parsed.timeout,
              ...(result.warning ? { warning: result.warning } : {}),
              ...(rememberedHost ? { rememberedHost } : {}),
              ...(rememberSkippedReason
                ? {
                    rememberSkipped: true,
                    rememberSkippedReason,
                    ...(suggestedCommands.length > 0
                      ? { suggestedCommands }
                      : {}),
                  }
                : {}),
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }

      if (hosts.length === 0) {
        if (result.warning) {
          stdout.write(`Note: ${result.warning}\n`);
        }
        stdout.write('No AirBridge servers discovered on the local network.\n');
        if (rememberSkippedReason) {
          stdout.write(`Skipped --remember: ${rememberSkippedReason}\n`);
        }
        stdout.write(
          'Tip: Connect directly with --url http://<ip>:5050 or save a host with "airbridge hosts add <alias> --url http://<ip>:5050".\n',
        );
        return 0;
      }

      const showNumbers = Boolean(parsed.remember && hosts.length >= 2);
      const headers = showNumbers
        ? ['#', 'NAME', 'LAN URL', 'HTTPS URL', 'HOSTNAME', 'STATUS']
        : ['NAME', 'LAN URL', 'HTTPS URL', 'HOSTNAME', 'STATUS'];
      const rows = hosts.map((host, idx) => {
        const cols = [
          host.displayName || 'AirBridge',
          host.baseUrl,
          host.httpsUrl || '-',
          host.hostname || '-',
          host.reachable === true
            ? 'reachable'
            : host.reachable === false
              ? 'unreachable'
              : '-',
        ];
        return showNumbers ? [String(idx + 1), ...cols] : cols;
      });
      stdout.write(`${formatTable(headers, rows)}\n`);

      if (parsed.remember && hosts.length >= 2 && !rememberSkippedReason) {
        const promptFn =
          io.promptLineImpl || require('./lib/serverControl').promptLine;
        const {
          deriveHostAlias,
          upsertHostProfile,
        } = require('./lib/hostProfiles');
        const answer = await promptFn(
          `\nSelect a host to save (1-${hosts.length}, "all", or press Enter to cancel): `,
          { stdin, stderr },
        );
        const trimmed = String(answer || '').trim();
        const lower = trimmed.toLowerCase();
        if (
          !trimmed ||
          lower === 'cancel' ||
          lower === 'q' ||
          lower === 'quit' ||
          lower === 'n' ||
          lower === 'no'
        ) {
          stdout.write('Cancelled; no host profiles were saved.\n');
          return 0;
        }
        if (lower === 'all') {
          const usedAliases = new Set();
          for (const host of hosts) {
            const baseAlias = deriveHostAlias(
              host.baseUrl,
              host.hostname || host.displayName,
            );
            const alias = allocateUniqueAlias(baseAlias, usedAliases);
            const saved = upsertHostProfile(
              {
                alias,
                baseUrl: host.baseUrl,
                hostname: host.hostname || undefined,
                pin: parsed.pin || undefined,
              },
              profileOptions,
            );
            rememberedHosts.push(saved.redacted);
          }
          for (const saved of rememberedHosts) {
            stdout.write(
              `Saved host profile "${saved.alias}" (${saved.baseUrl}).\n`,
            );
          }
          return 0;
        }

        const idx = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
        if (Number.isInteger(idx) && idx >= 1 && idx <= hosts.length) {
          const chosen = hosts[idx - 1];
          const alias =
            typeof parsed.remember === 'string'
              ? parsed.remember
              : deriveHostAlias(
                  chosen.baseUrl,
                  chosen.hostname || chosen.displayName,
                );
          const saved = upsertHostProfile(
            {
              alias,
              baseUrl: chosen.baseUrl,
              hostname: chosen.hostname || undefined,
              pin: parsed.pin || undefined,
            },
            profileOptions,
          );
          rememberedHost = saved.redacted;
          stdout.write(
            `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
          );
          return 0;
        }

        stderr.write(
          `Invalid selection "${trimmed}". Expected a number 1-${hosts.length}, "all", or Enter to cancel.\n`,
        );
        stdout.write('\nSave a specific host with:\n');
        for (const cmd of suggestedCommands) {
          stdout.write(`  ${cmd}\n`);
        }
        return 1;
      }

      if (rememberedHost) {
        stdout.write(
          `\nSaved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
        );
      } else if (rememberSkippedReason) {
        stdout.write(`\nSkipped --remember: ${rememberSkippedReason}\n`);
        stdout.write('Save a host explicitly with:\n');
        for (const cmd of suggestedCommands) {
          stdout.write(`  ${cmd}\n`);
        }
      } else {
        stdout.write(
          '\nSave a host for reuse: airbridge hosts add <alias> --url <lan-url>\n',
        );
      }
      return 0;
    }

    if (parsed.command === 'hosts') {
      const {
        getHostProfile,
        listHostProfiles,
        upsertHostProfile,
        removeHostProfile,
        setDefaultHostProfile,
      } = require('./lib/hostProfiles');
      const action = parsed.hostsAction || 'list';

      if (action === 'list') {
        const listed = listHostProfiles(profileOptions);
        if (parsed.json) {
          stdout.write(`${JSON.stringify(listed, null, 2)}\n`);
          return 0;
        }
        if (listed.hosts.length === 0) {
          stdout.write('No saved AirBridge host profiles.\n');
          stdout.write(
            'Add one with: airbridge hosts add <alias> --url http://<ip>:5050\n',
          );
          return 0;
        }
        const formatHostTlsMode = (host) => {
          const hasFp = Boolean(host && host.fingerprint);
          const hasCa = Boolean(host && host.caCert);
          if (hasFp && hasCa) return 'fingerprint+ca';
          if (hasFp) return 'fingerprint';
          if (hasCa) return 'ca-cert';
          return '-';
        };
        const rows = listed.hosts.map((host) => [
          host.isDefault ? '*' : '',
          host.alias,
          host.baseUrl,
          host.hostname || '-',
          host.hasPin ? '****' : '-',
          formatHostTlsMode(host),
        ]);
        stdout.write(
          `${formatTable(['DEFAULT', 'ALIAS', 'URL', 'HOSTNAME', 'PIN', 'TLS'], rows)}\n`,
        );
        return 0;
      }

      if (action === 'add') {
        const alias = parsed.paths[0];
        if (!alias) {
          throw new Error(
            'Host alias is required. Example: airbridge hosts add studio --url http://192.168.1.20:5050',
          );
        }

        let rawUrl =
          parsed.cliFlags.url ||
          parsed.paths[1] ||
          (parsed.cliFlags.host || parsed.cliFlags.port !== null
            ? parsed.baseUrl
            : null);
        if (!rawUrl && parsed.envConfig.url) {
          rawUrl = parsed.envConfig.url;
        }
        if (!rawUrl) {
          throw new Error(
            `Server URL is required. Example: airbridge hosts add ${alias} --url http://192.168.1.20:5050`,
          );
        }

        const existingProfile = getHostProfile(alias, profileOptions);
        let targetProtocol = null;
        try {
          targetProtocol = new URL(rawUrl).protocol;
        } catch {
          targetProtocol = null;
        }
        const isHttpTarget = targetProtocol === 'http:';

        const effectivePin =
          parsed.cliFlags.pin !== null
            ? parsed.cliFlags.pin
            : parsed.envConfig.pin !== null
              ? parsed.envConfig.pin
              : undefined;

        const hasExplicitFingerprint =
          parsed.cliFlags.fingerprint !== null ||
          parsed.envConfig.fingerprint !== null;
        const hasExplicitCaCert =
          parsed.cliFlags.caCert !== null || parsed.envConfig.caCert !== null;
        const hasExplicitTlsFlags = hasExplicitFingerprint || hasExplicitCaCert;

        const autoClearFingerprintForHttp = Boolean(
          isHttpTarget &&
          !hasExplicitTlsFlags &&
          !parsed.clearFingerprint &&
          existingProfile &&
          existingProfile.fingerprint,
        );
        const autoClearCaCertForHttp = Boolean(
          isHttpTarget &&
          !hasExplicitTlsFlags &&
          !parsed.clearCaCert &&
          existingProfile &&
          existingProfile.caCert,
        );
        const autoClearedTlsForHttp =
          autoClearFingerprintForHttp || autoClearCaCertForHttp;

        let upsertFingerprint;
        let probeFingerprint;
        if (parsed.clearFingerprint) {
          upsertFingerprint = null;
          probeFingerprint = null;
        } else if (parsed.cliFlags.fingerprint !== null) {
          upsertFingerprint = parsed.cliFlags.fingerprint;
          probeFingerprint = parsed.cliFlags.fingerprint;
        } else if (parsed.envConfig.fingerprint !== null) {
          upsertFingerprint = parsed.envConfig.fingerprint;
          probeFingerprint = parsed.envConfig.fingerprint;
        } else if (autoClearFingerprintForHttp) {
          upsertFingerprint = null;
          probeFingerprint = null;
        } else {
          upsertFingerprint = undefined;
          probeFingerprint =
            (existingProfile && existingProfile.fingerprint) || undefined;
        }

        let upsertCaCert;
        let probeCaCert;
        if (parsed.clearCaCert) {
          upsertCaCert = null;
          probeCaCert = null;
        } else if (parsed.cliFlags.caCert !== null) {
          upsertCaCert = parsed.cliFlags.caCert;
          probeCaCert = parsed.cliFlags.caCert;
        } else if (parsed.envConfig.caCert !== null) {
          upsertCaCert = parsed.envConfig.caCert;
          probeCaCert = parsed.envConfig.caCert;
        } else if (autoClearCaCertForHttp) {
          upsertCaCert = null;
          probeCaCert = null;
        } else {
          upsertCaCert = undefined;
          probeCaCert =
            (existingProfile && existingProfile.caCert) || undefined;
        }

        const { httpsAgent } = configureTlsClient({
          caCert: probeCaCert,
          fingerprint: probeFingerprint,
          insecure: parsed.insecure,
        });

        const probeFn =
          io.probeImpl || require('./lib/serverControl').probeAirBridge;
        let probe = null;
        try {
          probe = await probeFn(
            rawUrl,
            1000,
            httpsAgent ? { agent: httpsAgent } : undefined,
          );
        } catch {
          probe = { status: 'unreachable' };
        }
        const probeStatus = (probe && probe.status) || 'unreachable';
        const reachable = probeStatus === 'ready';
        const probedHostname =
          reachable &&
          probe.info &&
          typeof probe.info.hostname === 'string' &&
          probe.info.hostname.trim()
            ? probe.info.hostname.trim()
            : null;

        const saved = upsertHostProfile(
          {
            alias,
            baseUrl: rawUrl,
            hostname: parsed.hostname || probedHostname || undefined,
            pin: effectivePin,
            fingerprint: upsertFingerprint,
            caCert: upsertCaCert,
            setDefault: parsed.setDefault,
          },
          profileOptions,
        );

        let tlsError = null;
        if (probeStatus === 'tls_error') {
          const { formatTlsErrorHint } = require('./lib/tlsClient');
          const tlsCode =
            probe.code ||
            (probe.error && typeof probe.error.code === 'string'
              ? probe.error.code
              : null);
          const tlsMessage =
            probe.error && typeof probe.error.message === 'string'
              ? probe.error.message
              : typeof probe.error === 'string'
                ? probe.error
                : 'TLS certificate verification failed.';
          const tlsHint =
            (probe.error &&
              formatTlsErrorHint(probe.error, {
                hostAlias: saved.redacted.alias,
                baseUrl: saved.redacted.baseUrl,
              })) ||
            probe.hint ||
            null;
          tlsError = {
            code: tlsCode,
            message: tlsMessage,
            hint: tlsHint,
          };
        }

        if (parsed.json) {
          const jsonPayload = {
            host: saved.redacted,
            defaultHost: saved.defaultHost,
            reachable,
            probeStatus,
            path: saved.path,
          };
          if (tlsError) {
            jsonPayload.tlsError = tlsError;
          }
          stdout.write(`${JSON.stringify(jsonPayload, null, 2)}\n`);
        } else {
          stdout.write(
            `Saved host profile "${saved.redacted.alias}" (${saved.redacted.baseUrl})${saved.redacted.isDefault ? ' [default]' : ''}.\n`,
          );
          if (saved.redacted.hasPin) {
            stdout.write('  PIN:        saved (****)\n');
          }
          if (saved.redacted.hostname) {
            stdout.write(`  Hostname:   ${saved.redacted.hostname}\n`);
          }
          if (saved.redacted.fingerprint) {
            stdout.write(`  Fingerprint: ${saved.redacted.fingerprint}\n`);
          }
          if (saved.redacted.caCert) {
            stdout.write(`  CA Cert:     ${saved.redacted.caCert}\n`);
          }
          if (autoClearedTlsForHttp) {
            stdout.write(
              '  Notice:     cleared saved TLS settings after switching to http://\n',
            );
          }
          if (reachable) {
            stdout.write('  Status:     reachable\n');
          } else if (probeStatus === 'tls_error' && tlsError) {
            stdout.write(
              `  Status:     not reachable right now: TLS verification failed${tlsError.code ? ` (${tlsError.code})` : ''} (saved anyway)\n`,
            );
            if (tlsError.message) {
              stdout.write(`  TLS Error:  ${tlsError.message}\n`);
            }
            if (tlsError.hint) {
              stdout.write(`  Hint:       ${tlsError.hint}\n`);
            }
          } else {
            stdout.write(
              '  Status:     not reachable right now (saved anyway)\n',
            );
          }
        }
        return 0;
      }

      if (action === 'remove') {
        const alias = parsed.paths[0];
        if (!alias) {
          throw new Error(
            'Host alias is required. Example: airbridge hosts remove studio',
          );
        }
        const result = removeHostProfile(alias, profileOptions);
        if (!result.removed) {
          throw new Error(`Host profile "${alias}" not found.`);
        }
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          stdout.write(`Removed host profile "${result.alias}".\n`);
          if (result.clearedDefault) {
            stdout.write(
              'Cleared default host (CLI will fall back to local 127.0.0.1:5050).\n',
            );
          }
        }
        return 0;
      }

      if (action === 'default') {
        const targetArg = parsed.paths[0];
        if (
          parsed.clearDefault ||
          (targetArg &&
            ['none', 'clear'].includes(String(targetArg).trim().toLowerCase()))
        ) {
          const result = setDefaultHostProfile(null, profileOptions);
          if (parsed.json) {
            stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          } else {
            stdout.write(
              'Cleared default host (CLI will fall back to local 127.0.0.1:5050).\n',
            );
          }
          return 0;
        }

        if (!targetArg) {
          const listed = listHostProfiles(profileOptions);
          const current = listed.hosts.find((h) => h.isDefault) || null;
          if (parsed.json) {
            stdout.write(
              `${JSON.stringify(
                {
                  defaultHost: listed.defaultHost,
                  profile: current,
                  path: listed.path,
                },
                null,
                2,
              )}\n`,
            );
          } else if (current) {
            stdout.write(
              `Default host: ${current.alias} (${current.baseUrl})\n`,
            );
          } else {
            stdout.write(
              'Default host: none (falling back to local 127.0.0.1:5050)\n',
            );
          }
          return 0;
        }

        const result = setDefaultHostProfile(targetArg, profileOptions);
        if (parsed.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          stdout.write(
            `Default host set to "${result.defaultHost}" (${result.profile.baseUrl}).\n`,
          );
        }
        return 0;
      }
    }

    if (parsed.command === 'status') {
      const { serverControl, options } = prepareServerControl();
      const status = await serverControl.getServerStatus(options);
      if (parsed.json) {
        stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      } else if (status.running) {
        stdout.write('AirBridge server: running\n');
        if (status.isRemote && status.hostAlias) {
          stdout.write(`  Host Alias: ${status.hostAlias}\n`);
        }
        if (status.version) {
          stdout.write(
            `  Version:    v${String(status.version).replace(/^v/, '')}\n`,
          );
        }
        const updateSummary = formatCliUpdateStatus(status.updateStatus);
        if (updateSummary) {
          stdout.write(`  Update:     ${updateSummary}\n`);
        }
        if (status.pid) {
          stdout.write(`  PID:        ${status.pid}\n`);
        }
        stdout.write(`  HTTP Port:  ${status.httpPort}\n`);
        stdout.write(
          `  HTTPS Port: ${status.httpsPort ? status.httpsPort : 'disabled'}\n`,
        );
        if (status.isRemote) {
          stdout.write(`  Target URL: ${status.targetUrl}\n`);
        } else {
          stdout.write(`  Local URL:  ${status.localUrl}\n`);
        }
        stdout.write(`  LAN URL:    ${status.url}\n`);
        if (status.httpsUrl) {
          stdout.write(`  HTTPS URL:  ${status.httpsUrl}\n`);
        }
      } else if (status.status === 'tls_error') {
        const targetLabel = status.hostAlias
          ? `"${status.hostAlias}" (${status.targetUrl})`
          : status.targetUrl;
        const codeSuffix = status.errorCode ? ` - ${status.errorCode}` : '';
        stdout.write(
          `AirBridge server: TLS verification failed (${targetLabel}${codeSuffix})\n`,
        );
        if (
          status.errorCode === 'ERR_TLS_FINGERPRINT_MISMATCH' &&
          status.errorMessage
        ) {
          stdout.write(`  ${status.errorMessage}\n`);
        }
        if (status.hint) {
          stdout.write(`  ${status.hint}\n`);
        }
      } else if (status.isRemote) {
        const targetLabel = status.hostAlias
          ? `"${status.hostAlias}" (${status.targetUrl})`
          : status.targetUrl;
        const reason =
          status.status === 'timeout'
            ? ' - timed out'
            : status.status === 'dns_error'
              ? ' - DNS lookup failed'
              : status.status === 'occupied'
                ? ' - non-AirBridge service responded'
                : '';
        stdout.write(
          `AirBridge server: unreachable (${targetLabel}${reason})\n`,
        );
      } else {
        stdout.write(
          `AirBridge server: stopped (configured HTTP port ${status.httpPort})\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'start') {
      const { serverControl, options } = prepareServerControl();
      const result = await serverControl.startServer({
        ...options,
        projectRoot,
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
      const { serverControl, effectiveFetchImpl, options } =
        prepareServerControl();
      const result = await serverControl.stopServer({
        ...options,
        fetchImpl: effectiveFetchImpl,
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
      const { serverControl, effectiveFetchImpl, options } =
        prepareServerControl();
      const result = await serverControl.restartServer({
        ...options,
        projectRoot,
        fetchImpl: effectiveFetchImpl,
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

    if (
      parsed.command === 'context-menu' ||
      parsed.command === 'install-context-menu' ||
      parsed.command === 'uninstall-context-menu'
    ) {
      const {
        installContextMenu,
        uninstallContextMenu,
        getContextMenuStatus,
      } = require('./lib/contextMenu');
      const action =
        parsed.command === 'install-context-menu'
          ? 'install'
          : parsed.command === 'uninstall-context-menu'
            ? 'uninstall'
            : parsed.contextMenuAction || 'status';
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

    if (parsed.command === 'ls') {
      const { listRemoteFiles } = require('./lib/receive');
      const { formatBytes } = require('./lib/progress');
      const { target, serverState, effectiveFetchImpl } =
        await connectCommandTarget(parsed, profileOptions, {
          projectRoot,
          env,
          io,
          stdin,
          stderr,
          configureTlsClient,
        });

      const { files } = await listRemoteFiles({
        baseUrl: target.baseUrl,
        pin: target.pin,
        fetchImpl: effectiveFetchImpl,
      });

      const rememberedHost = maybeRememberTarget(
        parsed,
        target,
        serverState,
        profileOptions,
      );

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              files,
              serverStarted: serverState.started,
              ...(rememberedHost ? { rememberedHost } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        if (files.length === 0) {
          stdout.write(`No shared files found at ${target.baseUrl}.\n`);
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
        if (rememberedHost) {
          stdout.write(
            `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
          );
        }
      }
      return 0;
    }

    if (parsed.command === 'get') {
      const { downloadTargets, parseShareLinkUrl } = require('./lib/receive');
      const { createProgressReporter, formatBytes } = require('./lib/progress');

      const parsedShareLinks = parsed.paths.map((t) => parseShareLinkUrl(t));
      const hasShareLinks = parsedShareLinks.some(Boolean);
      const hasNonShareTargets = parsedShareLinks.some((item) => !item);
      if (hasShareLinks && hasNonShareTargets) {
        throw new Error(
          'Cannot mix share-link URLs and vault paths in a single "get" command.',
        );
      }
      if (hasShareLinks && parsed.all) {
        throw new Error('Cannot specify both --all and share-link URLs.');
      }

      let target;
      let serverState;
      let effectiveFetchImpl;
      if (hasShareLinks) {
        target = {
          baseUrl: parsedShareLinks[0].baseUrl,
          host: parsedShareLinks[0].host,
          port: parsedShareLinks[0].port,
          hostAlias: null,
          hostname: null,
          pin: parsed.pin,
          fingerprint: parsed.fingerprint,
          caCert: parsed.caCert,
          targetSource: 'share-link',
          disableAutoStart: true,
        };
        ({ effectiveFetchImpl } = configureTlsClient({
          caCert: target.caCert,
          fingerprint: target.fingerprint,
          insecure: parsed.insecure,
        }));
        serverState = { started: false, info: null };
      } else {
        ({ target, serverState, effectiveFetchImpl } =
          await connectCommandTarget(parsed, profileOptions, {
            projectRoot,
            env,
            io,
            stdin,
            stderr,
            configureTlsClient,
          }));
      }

      const outDir = parsed.out ? path.resolve(cwd, parsed.out) : cwd;
      const progress = createProgressReporter({
        stderr,
        enabled: parsed.progress && !parsed.json && !parsed.stdout,
        ...io.progressOptions,
      });
      const result = await runWithTransferAbortSignal(io.signal, (signal) =>
        downloadTargets({
          baseUrl: target.baseUrl,
          targets: parsed.paths,
          outDir,
          toStdout: parsed.stdout,
          zip: parsed.zip,
          all: parsed.all,
          overwrite: parsed.overwrite,
          rename: parsed.rename,
          resume: parsed.resume,
          verify: !parsed.noVerify,
          concurrency: parsed.concurrency,
          throttleBytesPerSec: parsed.throttleBytesPerSec,
          archiveStream: parsed.archiveStream,
          pin: target.pin,
          sender: parsed.sender,
          decrypt: parsed.decrypt,
          keepEncrypted: parsed.keepEncrypted,
          passphrase: parsed.passphrase,
          passphraseEnv: parsed.passphraseEnv,
          passphraseFile: parsed.passphraseFile,
          env,
          cwd,
          stdin,
          stderr,
          stdout,
          json: parsed.json,
          promptPassphrase: io.promptPassphrase || undefined,
          promptPin: io.promptPin || undefined,
          approvalPollIntervalMs: io.approvalPollIntervalMs || undefined,
          approvalTimeoutMs: io.approvalTimeoutMs || undefined,
          fetchImpl: effectiveFetchImpl,
          progress,
          signal,
        }),
      );

      const rememberedHost = hasShareLinks
        ? null
        : maybeRememberTarget(parsed, target, serverState, profileOptions);

      if (parsed.stdout) {
        if (rememberedHost) {
          stderr.write(
            `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
          );
        }
        return 0;
      }

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              ...result,
              serverStarted: serverState.started,
              ...(rememberedHost ? { rememberedHost } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        if (result.files.length === 0) {
          stdout.write(`No shared files to download from ${target.baseUrl}.\n`);
        } else {
          let downloadedCount = 0;
          let resumedCount = 0;
          let skippedCount = 0;
          for (const file of result.files) {
            if (file.alreadyComplete) {
              skippedCount += 1;
            } else if (file.resumed) {
              resumedCount += 1;
            } else {
              downloadedCount += 1;
            }
          }

          if (resumedCount > 0 || skippedCount > 0) {
            const summaryParts = [];
            if (downloadedCount > 0) {
              summaryParts.push(`${downloadedCount} downloaded`);
            }
            if (resumedCount > 0) {
              summaryParts.push(`${resumedCount} resumed`);
            }
            if (skippedCount > 0) {
              summaryParts.push(`${skippedCount} already complete (skipped)`);
            }
            stdout.write(
              `Processed ${result.files.length} file(s) (${summaryParts.join(', ')}; ${formatBytes(result.totalBytes)}) in ${result.outDir}:\n`,
            );
          } else {
            stdout.write(
              `Downloaded ${result.files.length} file(s) (${formatBytes(result.totalBytes)}) to ${result.outDir}:\n`,
            );
          }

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
            const statusSuffix = file.alreadyComplete
              ? ', already complete'
              : file.resumed
                ? ', resumed'
                : file.decrypted
                  ? ', decrypted'
                  : '';
            stdout.write(
              `  - ${renamedLabel} (${formatBytes(file.size)}${statusSuffix})\n`,
            );
          }
        }
        if (rememberedHost) {
          stdout.write(
            `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
          );
        }
      }

      if (parsed.notify && result.files.length > 0) {
        const { sendDesktopNotification } = require('./lib/notify');
        const msg =
          result.files.length === 1
            ? `Received ${result.files[0].remotePath} (${formatBytes(result.totalBytes)})`
            : `Received ${result.files.length} files (${formatBytes(result.totalBytes)})`;
        await sendDesktopNotification('AirBridge', msg);
      }
      return 0;
    }

    if (parsed.command === 'watch') {
      const { watchFiles } = require('./lib/watch');
      const { formatBytes } = require('./lib/progress');
      const { target, serverState, effectiveFetchImpl, wsTlsOptions } =
        await connectCommandTarget(parsed, profileOptions, {
          projectRoot,
          env,
          io,
          stdin,
          stderr,
          configureTlsClient,
        });

      const outDir = parsed.out ? path.resolve(cwd, parsed.out) : cwd;

      if (!parsed.json && serverState.started) {
        stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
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

      let hasRemembered = false;
      try {
        await watchFiles({
          baseUrl: target.baseUrl,
          outDir,
          overwrite: parsed.overwrite,
          rename: parsed.rename,
          verify: !parsed.noVerify,
          concurrency: parsed.concurrency,
          pin: target.pin,
          name: parsed.sender || 'AirBridge CLI',
          decrypt: parsed.decrypt,
          keepEncrypted: parsed.keepEncrypted,
          passphrase: parsed.passphrase,
          passphraseEnv: parsed.passphraseEnv,
          passphraseFile: parsed.passphraseFile,
          env,
          cwd,
          stdin,
          stderr,
          promptPassphrase: io.promptPassphrase || undefined,
          fetchImpl: effectiveFetchImpl,
          WebSocketImpl: io.WebSocketImpl || undefined,
          tlsOptions: wsTlsOptions,
          signal: abortController.signal,
          initialReconnectDelayMs: io.initialReconnectDelayMs,
          maxReconnectDelayMs: io.maxReconnectDelayMs,
          onConnected: ({ clientId, reconnected }) => {
            let rememberedHost = null;
            if (!reconnected && !hasRemembered) {
              hasRemembered = true;
              rememberedHost = maybeRememberTarget(
                parsed,
                target,
                serverState,
                profileOptions,
              );
            }
            if (parsed.json) {
              stdout.write(
                `${JSON.stringify({
                  type: 'connected',
                  baseUrl: target.baseUrl,
                  outDir,
                  clientId,
                  reconnected,
                  serverStarted: serverState.started,
                  ...(rememberedHost ? { rememberedHost } : {}),
                })}\n`,
              );
            } else if (reconnected) {
              stderr.write(`Reconnected to ${target.baseUrl}\n`);
            } else {
              stdout.write(
                `Watching ${target.baseUrl} -> ${outDir} (Ctrl+C to stop)\n`,
              );
              if (rememberedHost) {
                stdout.write(
                  `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
                );
              }
            }
          },
          onFileReceived: ({
            remotePath,
            localPath,
            size,
            renamed,
            decrypted,
            sender,
            senderDeviceId,
            transport,
            pipeId,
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
                  ...(decrypted ? { decrypted: true } : {}),
                  ...(transport ? { transport } : {}),
                  ...(pipeId ? { pipeId } : {}),
                  sender,
                  senderDeviceId,
                })}\n`,
              );
            } else {
              const namePart =
                renamed || (decrypted && relLocal !== remotePath)
                  ? `${remotePath} -> ${relLocal}`
                  : remotePath;
              const statusSuffix = decrypted ? ', decrypted' : '';
              const fromPart = sender ? ` from ${sender}` : '';
              const transportSuffix = transport === 'direct' ? ' [direct]' : '';
              stdout.write(
                `Received ${namePart} (${formatBytes(size)}${statusSuffix})${fromPart}${transportSuffix}\n`,
              );
            }
            if (parsed.notify) {
              const { sendDesktopNotification } = require('./lib/notify');
              sendDesktopNotification(
                'AirBridge',
                `Received ${renamed || decrypted ? relLocal : remotePath} (${formatBytes(size)})`,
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

    if (parsed.command === 'wait') {
      const {
        resolveShareLinkForWait,
        waitForShareReceipts,
      } = require('./lib/shareWait');
      const { target, serverState, effectiveFetchImpl } =
        await connectCommandTarget(parsed, profileOptions, {
          projectRoot,
          env,
          io,
          stdin,
          stderr,
          configureTlsClient,
        });

      const identifier = parsed.paths[0];
      const shareLink = await resolveShareLinkForWait({
        baseUrl: target.baseUrl,
        identifier,
        pin: target.pin,
        fetchImpl: effectiveFetchImpl,
      });

      const targetDownloads =
        typeof parsed.qrMaxDownloads === 'number' && parsed.qrMaxDownloads > 0
          ? parsed.qrMaxDownloads
          : typeof shareLink.maxDownloads === 'number' &&
              shareLink.maxDownloads > 0
            ? shareLink.maxDownloads
            : 1;
      const ephemeral = Boolean(parsed.ephemeral || shareLink.ephemeral);

      if (!parsed.json) {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        const waitSuffix = parsed.waitTimeout
          ? ` (timeout: ${parsed.waitTimeout})`
          : '';
        stdout.write(
          `Waiting for ${targetDownloads === 1 ? 'recipient download' : `${targetDownloads} recipient downloads`}${waitSuffix}...\n`,
        );
      }

      const receipt = await waitForShareReceipts({
        baseUrl: target.baseUrl,
        shareLink,
        pin: target.pin,
        targetDownloads,
        waitTimeoutMs: parsed.waitTimeoutMs,
        ephemeral,
        fetchImpl: effectiveFetchImpl,
        signalTarget: io.signalTarget || process,
        pollIntervalMs:
          typeof io.waitPollIntervalMs === 'number'
            ? io.waitPollIntervalMs
            : 500,
        maxPollErrors:
          typeof io.waitMaxPollErrors === 'number'
            ? io.waitMaxPollErrors
            : undefined,
        maxPollBackoffMs:
          typeof io.waitMaxPollBackoffMs === 'number'
            ? io.waitMaxPollBackoffMs
            : undefined,
        revokeTimeoutMs:
          typeof io.waitRevokeTimeoutMs === 'number'
            ? io.waitRevokeTimeoutMs
            : undefined,
        onProgress: parsed.json ? null : createWaitProgressHandler(stdout),
      });

      const exitCode = reportWaitReceipt(receipt, { parsed, stdout, stderr });

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              ...receipt,
              shareLink: {
                id: shareLink.id || null,
                token: shareLink.token || null,
                maxDownloads:
                  typeof shareLink.maxDownloads === 'number'
                    ? shareLink.maxDownloads
                    : null,
                singleUse: Boolean(shareLink.singleUse),
                ephemeral,
              },
              serverStarted: serverState.started,
            },
            null,
            2,
          )}\n`,
        );
      }

      return exitCode;
    }

    if (parsed.command === 'dropbox') {
      const { createReceiveShareLink } = require('./lib/qr');
      const { target, serverState, effectiveFetchImpl } =
        await connectCommandTarget(parsed, profileOptions, {
          projectRoot,
          env,
          io,
          stdin,
          stderr,
          configureTlsClient,
        });

      const qrOptions = {
        baseUrl: target.baseUrl,
        name: parsed.name,
        pin: target.pin,
        qrPin: parsed.qrPin,
        qrExpire: parsed.qrExpire,
        qrMaxDownloads: parsed.qrMaxDownloads,
        qrSingleUse: parsed.qrSingleUse,
        fetchImpl: effectiveFetchImpl,
      };
      if (parsed.json) {
        qrOptions.qrModule = null;
      } else if (Object.hasOwn(io, 'qrModule')) {
        qrOptions.qrModule = io.qrModule;
      }

      const shareLink = await createReceiveShareLink(qrOptions);
      const rememberedHost = maybeRememberTarget(
        parsed,
        target,
        serverState,
        profileOptions,
      );

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              id: shareLink.id,
              token: shareLink.token,
              mode: shareLink.mode,
              name: shareLink.name,
              url: shareLink.shareUrl,
              sharePath: shareLink.sharePath,
              dropFolder: shareLink.dropFolder,
              expiresIn: shareLink.expiresIn,
              expiresAt: shareLink.expiresAt,
              requirePin: shareLink.requirePin,
              pin: shareLink.pin,
              maxDownloads: shareLink.maxDownloads,
              singleUse: shareLink.singleUse,
              ...(shareLink.autoAccept !== null
                ? { autoAccept: shareLink.autoAccept }
                : {}),
              serverStarted: serverState.started,
              ...(rememberedHost ? { rememberedHost } : {}),
            },
            null,
            2,
          )}\n`,
        );
        return 0;
      }

      if (serverState.started) {
        stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
      }
      stdout.write(`Dropbox link: ${shareLink.shareUrl}\n`);
      if (shareLink.name) {
        stdout.write(`Name:         ${shareLink.name}\n`);
      }
      if (shareLink.dropFolder) {
        stdout.write(`Drop folder:  ${shareLink.dropFolder}\n`);
      }
      if (shareLink.expiresIn) {
        stdout.write(`Expires in:   ${shareLink.expiresIn}\n`);
      }
      if (shareLink.singleUse || shareLink.maxDownloads === 1) {
        stdout.write('Uploads:      1 (single-use)\n');
      } else if (typeof shareLink.maxDownloads === 'number') {
        stdout.write(`Uploads:      max ${shareLink.maxDownloads}\n`);
      }
      if (shareLink.requirePin && shareLink.pin) {
        stdout.write(`Share PIN:    ${shareLink.pin}\n`);
      }
      if (shareLink.qrText) {
        stdout.write(`\n${shareLink.qrText}\n`);
      }
      const dropFolderArg =
        shareLink.dropFolder && /\s/.test(shareLink.dropFolder)
          ? `'${shareLink.dropFolder}'`
          : shareLink.dropFolder;
      const getCommand = dropFolderArg
        ? `airbridge get ${dropFolderArg}`
        : 'airbridge get';
      stdout.write(
        `Retrieve uploads later with "${getCommand}" or "airbridge watch".\n`,
      );
      if (rememberedHost) {
        stdout.write(
          `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
        );
      }
      return 0;
    }

    if (parsed.command === 'peers') {
      const { fetchPeers } = require('./lib/wsPeers');
      const { target, serverState, wsTlsOptions } = await connectCommandTarget(
        parsed,
        profileOptions,
        { projectRoot, env, io, stdin, stderr, configureTlsClient },
      );

      const result = await fetchPeers({
        baseUrl: target.baseUrl,
        pin: target.pin,
        timeoutMs: io.wsTimeoutMs || undefined,
        WebSocketImpl: io.WebSocketImpl || undefined,
        tlsOptions: wsTlsOptions,
      });

      const rememberedHost = maybeRememberTarget(
        parsed,
        target,
        serverState,
        profileOptions,
      );

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              peers: result.peers,
              clientId: result.clientId,
              serverStarted: serverState.started,
              ...(rememberedHost ? { rememberedHost } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        if (result.peers.length === 0) {
          stdout.write(
            `No other peers currently connected to ${target.baseUrl}.\n`,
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
        if (rememberedHost) {
          stdout.write(
            `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
          );
        }
      }
      return 0;
    }

    if (parsed.command === 'clipboard') {
      const {
        readStdinText,
        pushClipboardText,
        fetchClipboardHistory,
      } = require('./lib/clipboard');
      const target = resolveCommandTarget(parsed, profileOptions);
      const { effectiveFetchImpl, httpsAgent } = configureTlsClient({
        caCert: target.caCert,
        fingerprint: target.fingerprint,
        insecure: parsed.insecure,
      });

      if (parsed.get) {
        const serverState = await ensureTargetServerRunning(target, parsed, {
          projectRoot,
          env,
          profileOptions,
          io,
          stdin,
          stderr,
          httpsAgent,
        });

        const { items, latest } = await fetchClipboardHistory({
          baseUrl: target.baseUrl,
          pin: target.pin,
          fetchImpl: effectiveFetchImpl,
        });

        const rememberedHost = maybeRememberTarget(
          parsed,
          target,
          serverState,
          profileOptions,
        );

        if (parsed.json) {
          stdout.write(
            `${JSON.stringify(
              {
                items,
                latest,
                serverStarted: serverState.started,
                ...(rememberedHost ? { rememberedHost } : {}),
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
        if (rememberedHost) {
          stderr.write(
            `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
          );
        }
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

      const serverState = await ensureTargetServerRunning(target, parsed, {
        projectRoot,
        env,
        profileOptions,
        io,
        stdin,
        stderr,
        httpsAgent,
      });

      const response = await pushClipboardText({
        baseUrl: target.baseUrl,
        text,
        sender: parsed.sender || undefined,
        pin: target.pin,
        fetchImpl: effectiveFetchImpl,
      });

      const rememberedHost = maybeRememberTarget(
        parsed,
        target,
        serverState,
        profileOptions,
      );

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              ...response,
              serverStarted: serverState.started,
              ...(rememberedHost ? { rememberedHost } : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
        stdout.write(
          `Clipboard synced (${Buffer.byteLength(text, 'utf8')} B): ${preview.replace(/\r?\n/g, ' ')}\n`,
        );
        if (rememberedHost) {
          stdout.write(
            `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
          );
        }
      }

      if (parsed.notify) {
        const { sendDesktopNotification } = require('./lib/notify');
        await sendDesktopNotification(
          'AirBridge',
          'Clipboard text synced to connected devices.',
        );
      }
      return 0;
    }

    if (parsed.command === 'send') {
      const { isLoopbackHost } = require('./lib/serverControl');
      const {
        validateExcludePatterns,
        loadExcludePatternsFromFile,
      } = require('../server/lib/excludePatterns');
      const { createProgressReporter, formatBytes } = require('./lib/progress');
      const { uploadPathsStreaming, uploadStdin } = require('./lib/upload');
      const { readHostRuntimeToken, stageLocalPaths } = require('./lib/stage');
      const target = resolveCommandTarget(parsed, profileOptions);
      const { effectiveFetchImpl, httpsAgent } = configureTlsClient({
        caCert: target.caCert,
        fingerprint: target.fingerprint,
        insecure: parsed.insecure,
      });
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

      if (isStdinMode && parsed.resume) {
        throw new Error(
          'Cannot use --resume with piped stdin uploads (stdin has no stable file identity or seekable byte offsets). Save stdin to a regular file first, or omit --resume.',
        );
      }

      if (
        !isStdinMode &&
        (!Array.isArray(parsed.paths) || parsed.paths.length === 0)
      ) {
        throw new Error('At least one file or folder path is required.');
      }

      let encryptPassphrase = null;
      if (parsed.encrypt) {
        const hasNonInteractivePassphrase = Boolean(
          parsed.passphrase || parsed.passphraseEnv || parsed.passphraseFile,
        );
        if (isStdinMode && !hasNonInteractivePassphrase) {
          throw new Error(
            'Cannot prompt for an encryption passphrase when reading piped stdin. Provide --passphrase-env, --passphrase-file, or --passphrase.',
          );
        }
        const { resolvePassphrase } = require('./lib/e2ee');
        encryptPassphrase = await resolvePassphrase({
          passphrase: parsed.passphrase,
          passphraseEnv: parsed.passphraseEnv,
          passphraseFile: parsed.passphraseFile,
          env,
          cwd,
          promptPassphrase: io.promptPassphrase || undefined,
          stdin,
          stderr,
          signal: io.signal || null,
          allowInteractive: !parsed.json,
          promptLabel: 'Enter encryption passphrase: ',
          nonInteractiveError:
            'Passphrase required to encrypt with --encrypt in non-interactive mode. Provide --passphrase-env, --passphrase-file, or --passphrase.',
          emptyPassphraseError: 'Passphrase is required to encrypt',
        });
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

      const serverState = await ensureTargetServerRunning(target, parsed, {
        projectRoot,
        env,
        profileOptions,
        io,
        stdin,
        stderr,
        httpsAgent,
      });

      const progress = createProgressReporter({
        stderr,
        enabled: parsed.progress && !parsed.json && !parsed.stdout,
        ...io.progressOptions,
      });

      let response = null;
      let transport = 'vault';
      let fallbackReason = null;
      let skippedHidden = [];
      let skippedSymlinks = [];
      let skippedSymlinkDetails = [];
      let excludedCount = 0;

      const isSingleRecipient =
        Array.isArray(parsed.recipients) && parsed.recipients.length === 1;
      const shouldTryDirectPipe =
        parsed.directOnly ||
        (isSingleRecipient &&
          !parsed.vault &&
          !parsed.qr &&
          !parsed.wait &&
          !parsed.ephemeral &&
          !parsed.resume);

      try {
        await runWithTransferAbortSignal(io.signal, async (signal) => {
          if (shouldTryDirectPipe) {
            const {
              sendPathsDirectPipe,
              sendStdinDirectPipe,
              isDirectPipeFallbackError,
            } = require('./lib/directPipe');
            const directTimeoutMs =
              parsed.directTimeoutMs !== null
                ? parsed.directTimeoutMs
                : typeof io.directTimeoutMs === 'number'
                  ? io.directTimeoutMs
                  : undefined;

            try {
              if (isStdinMode) {
                response = await sendStdinDirectPipe({
                  baseUrl: target.baseUrl,
                  stdin,
                  filename: parsed.name,
                  targetId: parsed.recipients[0],
                  sender: parsed.sender || undefined,
                  pin: target.pin,
                  directTimeoutMs,
                  throttleBytesPerSec: parsed.throttleBytesPerSec,
                  encrypt: parsed.encrypt,
                  passphrase: encryptPassphrase,
                  ...(io.abencChunkSize !== undefined
                    ? { abencChunkSize: io.abencChunkSize }
                    : {}),
                  progress,
                  fetchImpl: effectiveFetchImpl,
                  signal,
                });
              } else {
                response = await sendPathsDirectPipe({
                  baseUrl: target.baseUrl,
                  inputPaths: parsed.paths,
                  cwd,
                  excludePatterns,
                  git: parsed.git,
                  ...(io.gitBin !== undefined ? { gitBin: io.gitBin } : {}),
                  env,
                  followSymlinks: parsed.followSymlinks,
                  targetId: parsed.recipients[0],
                  sender: parsed.sender || undefined,
                  pin: target.pin,
                  directTimeoutMs,
                  throttleBytesPerSec: parsed.throttleBytesPerSec,
                  encrypt: parsed.encrypt,
                  passphrase: encryptPassphrase,
                  ...(io.abencChunkSize !== undefined
                    ? { abencChunkSize: io.abencChunkSize }
                    : {}),
                  progress,
                  fetchImpl: effectiveFetchImpl,
                  signal,
                });
              }
              transport = 'direct';
              skippedHidden = Array.isArray(response && response.skippedHidden)
                ? response.skippedHidden
                : [];
              skippedSymlinks = Array.isArray(
                response && response.skippedSymlinks,
              )
                ? response.skippedSymlinks
                : [];
              skippedSymlinkDetails = Array.isArray(
                response && response.skippedSymlinkDetails,
              )
                ? response.skippedSymlinkDetails
                : skippedSymlinks.map((symlinkPath) => ({
                    path: symlinkPath,
                    reason: parsed.followSymlinks ? 'broken' : 'not_followed',
                  }));
              excludedCount = Number.isFinite(
                response && response.excludedCount,
              )
                ? response.excludedCount
                : 0;
            } catch (directErr) {
              if (!parsed.directOnly && isDirectPipeFallbackError(directErr)) {
                fallbackReason = directErr.fallbackReason || 'unavailable';
                response = null;
                progress.finish();
                if (!parsed.json) {
                  stderr.write(
                    `Direct pipe unavailable (${directErr.message}); falling back to Vault.\n`,
                  );
                }
              } else {
                throw directErr;
              }
            }
          }

          if (!response && isStdinMode) {
            transport = 'vault';
            response = await uploadStdin({
              baseUrl: target.baseUrl,
              stdin,
              filename: parsed.name,
              recipients: parsed.recipients,
              sender: parsed.sender || undefined,
              pin: target.pin,
              fetchImpl: effectiveFetchImpl,
              signal,
              progress,
              parallelThresholdBytes: io.parallelThresholdBytes,
              chunkSizeBytes: io.chunkSizeBytes,
              concurrency: parsed.concurrency,
              throttleBytesPerSec: parsed.throttleBytesPerSec,
              encrypt: parsed.encrypt,
              passphrase: encryptPassphrase,
              verify: !parsed.noVerify,
              ...(io.abencChunkSize !== undefined
                ? { abencChunkSize: io.abencChunkSize }
                : {}),
            });
          } else if (!response) {
            transport = 'vault';
            const resolvedPaths = parsed.paths.map((rawPath) =>
              path.resolve(cwd, rawPath),
            );
            const hostToken =
              !io.disableLocalStage &&
              !parsed.encrypt &&
              !parsed.throttleBytesPerSec &&
              !parsed.resume &&
              !parsed.git &&
              !parsed.followSymlinks &&
              isLoopbackHost(target.host)
                ? readHostRuntimeToken(target.port, env)
                : null;

            if (hostToken) {
              try {
                response = await stageLocalPaths({
                  baseUrl: target.baseUrl,
                  paths: resolvedPaths,
                  hostToken,
                  recipients: parsed.recipients,
                  excludePatterns,
                  sender: parsed.sender || undefined,
                  fetchImpl: effectiveFetchImpl,
                });
                skippedHidden = Array.isArray(
                  response && response.skippedHidden,
                )
                  ? response.skippedHidden
                  : [];
                skippedSymlinks = Array.isArray(
                  response && response.skippedSymlinks,
                )
                  ? response.skippedSymlinks
                  : [];
                skippedSymlinkDetails = Array.isArray(
                  response && response.skippedSymlinkDetails,
                )
                  ? response.skippedSymlinkDetails
                  : skippedSymlinks.map((symlinkPath) => ({
                      path: symlinkPath,
                      reason: 'not_followed',
                    }));
                excludedCount = Number.isFinite(
                  response && response.excludedCount,
                )
                  ? response.excludedCount
                  : 0;
              } catch (stageErr) {
                // Fall back to CLI-filtered HTTP upload if the host token is stale,
                // if the server does not implement /api/host/stage, or if an older
                // server does not recognize excludePatterns.
                if (
                  (stageErr &&
                    stageErr.statusCode === 403 &&
                    /verified host token/i.test(stageErr.message)) ||
                  (stageErr && stageErr.excludeUnsupported === true) ||
                  (stageErr && stageErr.stageUnsupported === true)
                ) {
                  response = null;
                } else {
                  throw stageErr;
                }
              }
            }

            if (!response) {
              response = await uploadPathsStreaming({
                baseUrl: target.baseUrl,
                inputPaths: parsed.paths,
                cwd,
                excludePatterns,
                git: parsed.git,
                ...(io.gitBin !== undefined ? { gitBin: io.gitBin } : {}),
                env,
                followSymlinks: parsed.followSymlinks,
                recipients: parsed.recipients,
                sender: parsed.sender || undefined,
                pin: target.pin,
                fetchImpl: effectiveFetchImpl,
                signal,
                progress,
                parallelThresholdBytes: io.parallelThresholdBytes,
                chunkSizeBytes: io.chunkSizeBytes,
                concurrency: parsed.concurrency,
                throttleBytesPerSec: parsed.throttleBytesPerSec,
                smallBatchMaxFiles: io.smallBatchMaxFiles,
                smallBatchMaxBytes: io.smallBatchMaxBytes,
                maxInflightSmallBatches: io.maxInflightSmallBatches,
                highWaterMark: io.highWaterMark,
                encrypt: parsed.encrypt,
                passphrase: encryptPassphrase,
                ...(io.abencChunkSize !== undefined
                  ? { abencChunkSize: io.abencChunkSize }
                  : {}),
                resume: parsed.resume,
                verify: !parsed.noVerify,
                ...(io.maxChunkRetries !== undefined
                  ? { maxChunkRetries: io.maxChunkRetries }
                  : {}),
                ...(io.retryBaseDelayMs !== undefined
                  ? { retryBaseDelayMs: io.retryBaseDelayMs }
                  : {}),
                ...(io.retryMaxDelayMs !== undefined
                  ? { retryMaxDelayMs: io.retryMaxDelayMs }
                  : {}),
              });
              skippedHidden = Array.isArray(response && response.skippedHidden)
                ? response.skippedHidden
                : [];
              skippedSymlinks = Array.isArray(
                response && response.skippedSymlinks,
              )
                ? response.skippedSymlinks
                : [];
              skippedSymlinkDetails = Array.isArray(
                response && response.skippedSymlinkDetails,
              )
                ? response.skippedSymlinkDetails
                : skippedSymlinks.map((symlinkPath) => ({
                    path: symlinkPath,
                    reason: parsed.followSymlinks ? 'broken' : 'not_followed',
                  }));
              excludedCount = Number.isFinite(
                response && response.excludedCount,
              )
                ? response.excludedCount
                : 0;
            }
          }
        });
      } catch (err) {
        if (err && err.resumablePaused && !parsed.json) {
          const pathArgs = Array.isArray(parsed.paths)
            ? parsed.paths.join(' ')
            : '';
          const resumeHint = pathArgs
            ? `airbridge send --resume ${pathArgs}`
            : 'airbridge send --resume <file>';
          stderr.write(
            `Partial upload paused on server. Re-run with "${resumeHint}" to continue.\n`,
          );
        }
        throw err;
      } finally {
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
        const { createShareLinkForUpload } = require('./lib/qr');
        const qrOptions = {
          baseUrl: target.baseUrl,
          uploadedFiles: uploaded,
          pin: target.pin,
          qrPin: parsed.qrPin,
          qrExpire: parsed.qrExpire,
          qrMaxDownloads: parsed.qrMaxDownloads,
          qrSingleUse: parsed.qrSingleUse,
          ephemeral: parsed.ephemeral,
          fetchImpl: effectiveFetchImpl,
        };
        if (Object.hasOwn(io, 'qrModule')) {
          qrOptions.qrModule = io.qrModule;
        }
        shareLink = await createShareLinkForUpload(qrOptions);
      }

      const rememberedHost = maybeRememberTarget(
        parsed,
        target,
        serverState,
        profileOptions,
      );

      const buildShareLinkJson = () =>
        shareLink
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
                maxDownloads: shareLink.maxDownloads,
                singleUse: shareLink.singleUse,
                ephemeral: Boolean(shareLink.ephemeral),
              },
            }
          : {};

      if (!parsed.json) {
        if (serverState.started) {
          stdout.write(`Started local AirBridge server at ${target.baseUrl}\n`);
        }
        if (transport === 'direct') {
          stderr.write(
            `Transport: direct (zero-disk stream to ${parsed.recipients[0]})\n`,
          );
          stdout.write(
            `Streamed ${uploaded.length} file(s) (${formatBytes(totalBytes)}) directly to ${parsed.recipients[0]} via ${target.baseUrl}:\n`,
          );
        } else {
          const verb = response && response.staged ? 'Staged' : 'Uploaded';
          stdout.write(
            `${verb} ${uploaded.length} file(s) (${formatBytes(totalBytes)}) to ${target.baseUrl}:\n`,
          );
        }
        for (const file of uploaded) {
          const suffix = file.resumed ? ', resumed' : '';
          stdout.write(
            `  - ${file.relativePath || file.name} (${formatBytes(file.size)}${suffix})\n`,
          );
        }
        if (skippedHidden.length > 0) {
          stdout.write(
            `Skipped ${skippedHidden.length} hidden dot-prefixed item(s).\n`,
          );
        }
        if (excludedCount > 0) {
          const ruleSource =
            parsed.git && excludePatterns.length > 0
              ? '.gitignore and --exclude'
              : parsed.git
                ? '.gitignore'
                : '--exclude';
          stdout.write(
            `Excluded ${excludedCount} item(s) by ${ruleSource} rules.\n`,
          );
        }
        if (skippedSymlinks.length > 0) {
          if (parsed.followSymlinks) {
            stdout.write(
              `Skipped ${skippedSymlinks.length} unsafe or broken symlink(s).\n`,
            );
          } else {
            stdout.write(
              `Skipped ${skippedSymlinks.length} symlink(s) (use --follow-symlinks to follow safe symlinks).\n`,
            );
          }
          const detailEntries =
            skippedSymlinkDetails.length > 0
              ? skippedSymlinkDetails
              : skippedSymlinks.map((symlinkPath) => ({
                  path: symlinkPath,
                  reason: parsed.followSymlinks ? 'broken' : 'not_followed',
                }));
          const displayed = detailEntries.slice(
            0,
            MAX_DISPLAYED_SKIPPED_SYMLINKS,
          );
          for (const entry of displayed) {
            stdout.write(
              `  - ${entry.path} (${formatSkippedSymlinkReason(entry.reason)})\n`,
            );
          }
          const remaining = detailEntries.length - displayed.length;
          if (remaining > 0) {
            stdout.write(`  ... and ${remaining} more\n`);
          }
        }
        if (shareLink) {
          stdout.write(`\nShare link: ${shareLink.shareUrl}\n`);
          if (shareLink.expiresIn) {
            stdout.write(`Expires in: ${shareLink.expiresIn}\n`);
          }
          if (shareLink.singleUse || shareLink.maxDownloads === 1) {
            stdout.write('Downloads:  1 (single-use)\n');
          } else if (typeof shareLink.maxDownloads === 'number') {
            stdout.write(`Downloads:  max ${shareLink.maxDownloads}\n`);
          }
          if (shareLink.ephemeral) {
            stdout.write('Ephemeral:  yes (auto-delete after completion)\n');
          }
          if (shareLink.requirePin && shareLink.pin) {
            stdout.write(`Share PIN:  ${shareLink.pin}\n`);
          }
          if (shareLink.qrText) {
            stdout.write(`\n${shareLink.qrText}\n`);
          }
        }
        if (rememberedHost) {
          stdout.write(
            `Saved host profile "${rememberedHost.alias}" (${rememberedHost.baseUrl}).\n`,
          );
        }
      }

      let receipt = null;
      let exitCode = 0;
      if (parsed.wait && shareLink) {
        const { waitForShareReceipts } = require('./lib/shareWait');
        const targetDownloads =
          typeof shareLink.maxDownloads === 'number' &&
          shareLink.maxDownloads > 0
            ? shareLink.maxDownloads
            : 1;
        if (!parsed.json) {
          const waitSuffix = parsed.waitTimeout
            ? ` (timeout: ${parsed.waitTimeout})`
            : '';
          stdout.write(
            `Waiting for ${targetDownloads === 1 ? 'recipient download' : `${targetDownloads} recipient downloads`}${waitSuffix}...\n`,
          );
        }
        receipt = await waitForShareReceipts({
          baseUrl: target.baseUrl,
          shareLink,
          pin: target.pin,
          targetDownloads,
          waitTimeoutMs: parsed.waitTimeoutMs,
          ephemeral: Boolean(shareLink.ephemeral || parsed.ephemeral),
          fetchImpl: effectiveFetchImpl,
          signalTarget: io.signalTarget || process,
          pollIntervalMs:
            typeof io.waitPollIntervalMs === 'number'
              ? io.waitPollIntervalMs
              : 500,
          maxPollErrors:
            typeof io.waitMaxPollErrors === 'number'
              ? io.waitMaxPollErrors
              : undefined,
          maxPollBackoffMs:
            typeof io.waitMaxPollBackoffMs === 'number'
              ? io.waitMaxPollBackoffMs
              : undefined,
          revokeTimeoutMs:
            typeof io.waitRevokeTimeoutMs === 'number'
              ? io.waitRevokeTimeoutMs
              : undefined,
          onProgress: parsed.json ? null : createWaitProgressHandler(stdout),
        });

        exitCode = reportWaitReceipt(receipt, { parsed, stdout, stderr });
      }

      if (parsed.json) {
        stdout.write(
          `${JSON.stringify(
            {
              ...response,
              transport,
              ...(fallbackReason ? { fallbackReason } : {}),
              skippedHidden,
              skippedSymlinks,
              skippedSymlinkDetails,
              excludedCount,
              serverStarted: serverState.started,
              ...(rememberedHost ? { rememberedHost } : {}),
              ...buildShareLinkJson(),
              ...(receipt ? { receipt } : {}),
            },
            null,
            2,
          )}\n`,
        );
      }

      if (parsed.notify && exitCode === 0) {
        const { sendDesktopNotification } = require('./lib/notify');
        const msg =
          uploaded.length === 1
            ? `Sent ${uploaded[0].relativePath || uploaded[0].name} (${formatBytes(totalBytes)})`
            : `Sent ${uploaded.length} files (${formatBytes(totalBytes)})`;
        await sendDesktopNotification('AirBridge', msg);
      }
      return exitCode;
    }

    throw new Error(`Unsupported command: ${parsed.command}`);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    stderr.write(`Error: ${message}\n`);
    if (parsed && parsed.notify) {
      const { sendDesktopNotification } = require('./lib/notify');
      await sendDesktopNotification('AirBridge Error', message);
    }
    return 1;
  } finally {
    if (tlsClient && typeof tlsClient.destroy === 'function') {
      tlsClient.destroy();
    }
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}

module.exports = { runCli };

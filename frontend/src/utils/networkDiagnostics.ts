import type { ConnectionState, DisconnectInfo } from '../hooks/useWebSocket.ts';
import { getAuthHeaders, getDeviceId, getDeviceName, getHostToken, getOfficePin, getSessionAuthToken } from './device.ts';
import {
  formatApiError,
  isCapabilitySupported,
  isFeatureUnavailableResponse,
  type ServerCapabilities,
} from './serverCapabilities.ts';
import { serverUrl } from './serverUrl.ts';

export type ProbeId = 'browser' | 'http_info' | 'host_diagnostics' | 'websocket';
export type ProbeStatus = 'pending' | 'running' | 'pass' | 'warn' | 'fail';
export type FirewallOsKey = 'macos' | 'windows' | 'linux';

export interface DiagnosticProbeResult {
  id: ProbeId;
  label: string;
  status: ProbeStatus;
  summary: string;
  detail?: string;
  latencyMs?: number;
  hint?: string;
}

export interface DiagnosticsInterface {
  interface: string;
  address: string;
  isWifi: boolean;
  isEthernet: boolean;
  isHotspot: boolean;
  isVirtual: boolean;
  isVpn: boolean;
  isPrimary: boolean;
}

export interface FirewallCommandEntry {
  label: string;
  command: string;
}

export interface HostClipboardStatus {
  platform: string;
  displayServer: string;
  status: 'ready' | 'partial' | 'unavailable';
  canRead: boolean;
  canWrite: boolean;
  canReadImage: boolean;
  canWriteImage: boolean;
  canWatch: boolean;
  readTool?: string;
  writeTool?: string;
  hint?: string;
}

export interface ServerDiagnosticsPayload {
  ok: boolean;
  timestamp: number;
  hostname: string;
  platform: string;
  os: string;
  isHost: boolean;
  ports: {
    http: number;
    https: number | null;
  };
  primaryIp: string;
  interfaces: DiagnosticsInterface[];
  websocket: {
    activeClients: number;
    uniqueDevices: number;
    maxClients: number;
  };
  officeSecurity: {
    enabled: boolean;
    requireApproval: boolean;
  };
  roomSettings: {
    maxParticipants: number;
  };
  firewall: {
    hostOs: FirewallOsKey;
    commands: Record<FirewallOsKey, FirewallCommandEntry[]>;
  };
  hostClipboard?: HostClipboardStatus;
}

export interface RunDiagnosticsOptions {
  isConnected: boolean;
  connectionState: ConnectionState;
  lastCloseEvent: DisconnectInfo | null;
  signal: AbortSignal;
  timeoutMs?: number;
  serverCapabilities?: ServerCapabilities | null;
  onUpdate?: (probes: DiagnosticProbeResult[], serverDiagnostics: ServerDiagnosticsPayload | null) => void;
  // Injectable for unit tests
  isBrowserOnline?: () => boolean;
  fetchImpl?: typeof fetch;
  createWebSocket?: (url: string) => WebSocket;
  resolveUrl?: (path: string) => string;
  getHeaders?: () => Record<string, string>;
}

export interface DiagnosticRunResult {
  probes: DiagnosticProbeResult[];
  serverDiagnostics: ServerDiagnosticsPayload | null;
  aborted: boolean;
  durationMs: number;
}

export interface DiagnosticLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  source: 'probe' | 'audit';
  message: string;
  detail?: string;
}

export interface DiagnosticReportInput {
  generatedAt?: number;
  isConnected: boolean;
  connectionState: ConnectionState;
  lastCloseEvent: DisconnectInfo | null;
  isHost?: boolean;
  httpPort?: number;
  httpsPort?: number | null;
  probes: DiagnosticProbeResult[];
  serverDiagnostics: ServerDiagnosticsPayload | null;
  interfaces?: DiagnosticsInterface[];
  selectedOs?: FirewallOsKey;
  logs?: DiagnosticLogEntry[];
  secretsToRedact?: string[];
}

const DEFAULT_PROBE_TIMEOUT_MS = 2000;

export function buildFallbackFirewallCommands(
  httpPort = 5050,
  httpsPort: number | null = null
): Record<FirewallOsKey, FirewallCommandEntry[]> {
  const safeHttp = Number.isInteger(httpPort) && httpPort > 0 && httpPort <= 65535 ? httpPort : 5050;
  const safeHttps = httpsPort && Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort <= 65535 ? httpsPort : null;

  return {
    macos: [
      {
        label: 'Allow Node.js through macOS Application Firewall',
        command: 'sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$(which node)" && sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$(which node)"',
      },
      {
        label: `Verify AirBridge is listening on port ${safeHttp}`,
        command: safeHttps
          ? `lsof -nP -iTCP:${safeHttp},${safeHttps} -sTCP:LISTEN`
          : `lsof -nP -iTCP:${safeHttp} -sTCP:LISTEN`,
      },
      {
        label: 'Verify mDNS (.local discovery) on UDP port 5353',
        command: 'lsof -nP -iUDP:5353',
      },
    ],
    windows: [
      {
        label: `Allow inbound HTTP port ${safeHttp} (PowerShell Admin)`,
        command: `New-NetFirewallRule -DisplayName "AirBridge HTTP (${safeHttp})" -Direction Inbound -Protocol TCP -LocalPort ${safeHttp} -Action Allow`,
      },
      ...(safeHttps
        ? [
            {
              label: `Allow inbound HTTPS port ${safeHttps} (PowerShell Admin)`,
              command: `New-NetFirewallRule -DisplayName "AirBridge HTTPS (${safeHttps})" -Direction Inbound -Protocol TCP -LocalPort ${safeHttps} -Action Allow`,
            },
          ]
        : []),
      {
        label: 'Allow inbound mDNS (.local discovery) UDP port 5353 (PowerShell Admin)',
        command: 'New-NetFirewallRule -DisplayName "AirBridge mDNS (5353)" -Direction Inbound -Protocol UDP -LocalPort 5353 -Action Allow',
      },
    ],
    linux: [
      {
        label: safeHttps
          ? `Allow ports ${safeHttp}, ${safeHttps}, and mDNS (5353/udp) with UFW`
          : `Allow port ${safeHttp} and mDNS (5353/udp) with UFW`,
        command: safeHttps
          ? `sudo ufw allow ${safeHttp}/tcp comment "AirBridge HTTP" && sudo ufw allow ${safeHttps}/tcp comment "AirBridge HTTPS" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`
          : `sudo ufw allow ${safeHttp}/tcp comment "AirBridge HTTP" && sudo ufw allow 5353/udp comment "AirBridge mDNS"`,
      },
      {
        label: safeHttps
          ? `Allow ports ${safeHttp}, ${safeHttps}, and mDNS (5353/udp) with firewalld`
          : `Allow port ${safeHttp} and mDNS (5353/udp) with firewalld`,
        command: safeHttps
          ? `sudo firewall-cmd --add-port=${safeHttp}/tcp --add-port=${safeHttps}/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`
          : `sudo firewall-cmd --add-port=${safeHttp}/tcp --add-port=5353/udp --permanent && sudo firewall-cmd --reload`,
      },
    ],
  };
}

export function sanitizeDiagnosticText(text: string, secretsToRedact: string[] = []): string {
  let out = String(text ?? '');
  if (!out) return '';

  // Redact explicit runtime secrets first (e.g. active PIN or auth tokens)
  for (const rawSecret of secretsToRedact) {
    const secret = typeof rawSecret === 'string' ? rawSecret.trim() : '';
    if (secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  // Redact query-string or key=value secret fields (linear-time patterns)
  out = out.replace(
    /\b(pin|hostToken|sessionToken|deviceToken|downloadToken|shortcutToken|authToken|token|secret|password|passphrase)\s*=\s*([^&\s,;]+)/gi,
    '$1=[REDACTED]'
  );

  // Redact sensitive HTTP header or labeled values
  out = out.replace(
    /\b(x-airbridge-(?:pin|host-token|session-token|device-token|download-token|shortcut-token)|authorization)\s*:\s*([^\r\n]+)/gi,
    '$1: [REDACTED]'
  );

  // Redact Bearer tokens
  out = out.replace(/\b(Bearer)\s+([^\s,;]+)/gi, '$1 [REDACTED]');

  return out;
}

function formatLogClock(timestamp: string | number): string {
  const date = typeof timestamp === 'number' ? new Date(timestamp) : new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return typeof timestamp === 'string' ? timestamp : '';
  }
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function buildProbeLogEntries(
  probes: DiagnosticProbeResult[],
  recordedAt = Date.now(),
  secretsToRedact: string[] = []
): DiagnosticLogEntry[] {
  const isoTimestamp = new Date(recordedAt).toISOString();
  return probes
    .filter((probe) => probe.status !== 'pending' && probe.status !== 'running')
    .map((probe) => {
      const level: DiagnosticLogEntry['level'] =
        probe.status === 'fail' ? 'error' : probe.status === 'warn' ? 'warn' : 'info';
      const latencyPart =
        probe.latencyMs !== undefined && !probe.summary.includes(`${probe.latencyMs}ms`)
          ? ` (${probe.latencyMs}ms)`
          : '';
      const message = sanitizeDiagnosticText(
        `${probe.label}: ${probe.summary}${latencyPart}`,
        secretsToRedact
      );
      const detail = probe.detail ? sanitizeDiagnosticText(probe.detail, secretsToRedact) : undefined;
      return {
        timestamp: isoTimestamp,
        level,
        source: 'probe',
        message,
        detail,
      };
    });
}

export function formatDiagnosticLogs(
  logs: DiagnosticLogEntry[],
  secretsToRedact: string[] = []
): string {
  return logs
    .map((entry) => {
      const timeLabel = formatLogClock(entry.timestamp);
      const levelLabel = entry.level.toUpperCase();
      const msg = sanitizeDiagnosticText(entry.message, secretsToRedact);
      const detail = entry.detail ? ` - ${sanitizeDiagnosticText(entry.detail, secretsToRedact)}` : '';
      return `[${timeLabel}] ${levelLabel} ${msg}${detail}`;
    })
    .join('\n');
}

export function buildDiagnosticReport(input: DiagnosticReportInput): string {
  const {
    generatedAt = Date.now(),
    isConnected,
    connectionState,
    lastCloseEvent,
    isHost,
    httpPort,
    httpsPort,
    probes,
    serverDiagnostics,
    interfaces,
    selectedOs,
    logs = [],
    secretsToRedact = [],
  } = input;

  const clean = (value: string) => sanitizeDiagnosticText(value, secretsToRedact);
  const resolvedHttpPort = serverDiagnostics?.ports?.http ?? httpPort ?? 5050;
  const resolvedHttpsPort = serverDiagnostics?.ports?.https ?? httpsPort ?? null;
  const resolvedInterfaces = serverDiagnostics?.interfaces ?? interfaces ?? [];
  const resolvedIsHost = serverDiagnostics ? serverDiagnostics.isHost : Boolean(isHost);
  const firewallOs: FirewallOsKey = selectedOs ?? serverDiagnostics?.firewall?.hostOs ?? 'macos';
  const firewallCommands =
    serverDiagnostics?.firewall?.commands ??
    buildFallbackFirewallCommands(resolvedHttpPort, resolvedHttpsPort);
  const osCommands = firewallCommands[firewallOs] || firewallCommands.macos;

  const lines: string[] = [
    'AirBridge Diagnostic Report',
    `Generated: ${new Date(generatedAt).toISOString()}`,
    '',
    '[Connection]',
    `Connected: ${isConnected ? 'yes' : 'no'}`,
    `State: ${connectionState}`,
    `Role: ${resolvedIsHost ? 'host' : 'peer'}`,
    `Ports: HTTP ${resolvedHttpPort}${resolvedHttpsPort ? `, HTTPS ${resolvedHttpsPort}` : ''}`,
  ];

  if (lastCloseEvent) {
    const closeReason = lastCloseEvent.reason ? ` (${clean(lastCloseEvent.reason)})` : '';
    lines.push(`Last Close Event: code ${lastCloseEvent.code}${closeReason}`);
  }

  if (serverDiagnostics) {
    lines.push(
      `Host OS: ${clean(serverDiagnostics.os)} (${serverDiagnostics.platform})`,
      `WebSocket Clients: ${serverDiagnostics.websocket.activeClients}/${serverDiagnostics.websocket.maxClients} (${serverDiagnostics.websocket.uniqueDevices} unique devices)`,
      `Office Security: ${serverDiagnostics.officeSecurity.enabled ? 'enabled' : 'disabled'}${serverDiagnostics.officeSecurity.requireApproval ? ' (approval required)' : ''}`
    );
    if (serverDiagnostics.hostClipboard) {
      const hc = serverDiagnostics.hostClipboard;
      const tools = [hc.readTool, hc.writeTool].filter(Boolean);
      const uniqueTools = Array.from(new Set(tools));
      const toolSuffix = uniqueTools.length > 0 ? `, tools=${uniqueTools.join('/')}` : '';
      lines.push(
        `Host Clipboard: ${hc.status} (displayServer=${clean(hc.displayServer)}, text=${hc.canRead || hc.canWrite ? 'yes' : 'no'}, images=${hc.canReadImage && hc.canWriteImage ? 'yes' : 'no'}${toolSuffix})`
      );
      if (hc.hint) {
        lines.push(`Host Clipboard Hint: ${clean(hc.hint)}`);
      }
    }
  } else {
    lines.push('Host Diagnostics: unavailable (offline or authentication required)');
  }

  lines.push('', '[Probes]');
  for (const probe of probes) {
    const latency =
      probe.latencyMs !== undefined && !probe.summary.includes(`${probe.latencyMs}ms`)
        ? ` (${probe.latencyMs}ms)`
        : '';
    lines.push(`- ${clean(probe.label)} [${probe.status.toUpperCase()}]${latency}: ${clean(probe.summary)}`);
    if (probe.detail) {
      lines.push(`  detail: ${clean(probe.detail)}`);
    }
    if (probe.hint) {
      lines.push(`  hint: ${clean(probe.hint)}`);
    }
  }

  if (resolvedInterfaces.length > 0) {
    lines.push('', '[Interfaces]');
    for (const iface of resolvedInterfaces) {
      const flags = [
        iface.isPrimary ? 'primary' : '',
        iface.isWifi ? 'wifi' : '',
        iface.isEthernet ? 'ethernet' : '',
        iface.isHotspot ? 'hotspot' : '',
        iface.isVpn ? 'vpn' : '',
        iface.isVirtual ? 'virtual' : '',
      ].filter(Boolean);
      const flagSuffix = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
      lines.push(`- ${clean(iface.interface)}: ${clean(iface.address)}${flagSuffix}`);
    }
  }

  lines.push('', `[Firewall Commands (${firewallOs})]`);
  for (const entry of osCommands) {
    lines.push(`- ${clean(entry.label)}: ${clean(entry.command)}`);
  }

  const effectiveLogs =
    logs.length > 0 ? logs : buildProbeLogEntries(probes, generatedAt, secretsToRedact);
  if (effectiveLogs.length > 0) {
    lines.push('', '[Recent Logs]');
    lines.push(formatDiagnosticLogs(effectiveLogs, secretsToRedact));
  }

  return lines.join('\n');
}

export function createInitialProbes(): DiagnosticProbeResult[] {
  return [
    { id: 'browser', label: 'Browser Network', status: 'pending', summary: 'Waiting to run...' },
    { id: 'http_info', label: 'HTTP Server (/api/info)', status: 'pending', summary: 'Waiting to run...' },
    { id: 'host_diagnostics', label: 'Host Diagnostics (/api/diagnostics)', status: 'pending', summary: 'Waiting to run...' },
    { id: 'websocket', label: 'WebSocket Handshake', status: 'pending', summary: 'Waiting to run...' },
  ];
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal: AbortSignal,
  fetchImpl: typeof fetch
): Promise<Response> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (outerSignal.aborted) {
    controller.abort();
  } else {
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    return await fetchImpl(url, {
      ...init,
      cache: 'no-store',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    outerSignal.removeEventListener('abort', onOuterAbort);
  }
}

function buildProbeWsUrl(resolveUrl: (path: string) => string): string {
  const endpoint = new URL(resolveUrl('/ws'));
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  const sessionToken = getSessionAuthToken();
  const hostToken = getHostToken();
  const pin = getOfficePin();
  const pinPart = !sessionToken && !hostToken && pin ? `&pin=${encodeURIComponent(pin)}` : '';
  const hostTokenPart = hostToken ? `&hostToken=${encodeURIComponent(hostToken)}` : '';
  return `${endpoint}?id=${encodeURIComponent(getDeviceId())}&name=${encodeURIComponent(getDeviceName())}${pinPart}${hostTokenPart}`;
}

function probeWebSocketHandshake(
  wsUrl: string,
  timeoutMs: number,
  outerSignal: AbortSignal,
  createWebSocket: (url: string) => WebSocket
): Promise<{ ok: boolean; code?: number; reason?: string; timedOut?: boolean; aborted?: boolean; latencyMs: number }> {
  return new Promise((resolve) => {
    if (outerSignal.aborted) {
      resolve({ ok: false, aborted: true, latencyMs: 0 });
      return;
    }

    const start = Date.now();
    let settled = false;
    let ws: WebSocket | null = null;

    const finish = (result: { ok: boolean; code?: number; reason?: string; timedOut?: boolean; aborted?: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outerSignal.removeEventListener('abort', onOuterAbort);
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close(1000, 'Diagnostics probe complete');
        } catch {}
      }
      resolve({ ...result, latencyMs: Date.now() - start });
    };

    const onOuterAbort = () => finish({ ok: false, aborted: true });
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });

    const timer = setTimeout(() => {
      finish({ ok: false, timedOut: true, reason: `Handshake timed out after ${timeoutMs}ms` });
    }, Math.max(100, timeoutMs));

    try {
      ws = createWebSocket(wsUrl);
      ws.onopen = () => {
        finish({ ok: true });
      };
      ws.onclose = (ev) => {
        finish({
          ok: false,
          code: ev?.code,
          reason: ev?.reason || (ev?.code ? `Closed with code ${ev.code}` : 'Handshake rejected'),
        });
      };
      ws.onerror = () => {
        finish({ ok: false, reason: 'WebSocket connection failed' });
      };
    } catch {
      finish({ ok: false, reason: 'Could not open WebSocket client' });
    }
  });
}

export async function runNetworkDiagnostics(options: RunDiagnosticsOptions): Promise<DiagnosticRunResult> {
  const {
    isConnected,
    connectionState,
    lastCloseEvent,
    signal,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    serverCapabilities,
    onUpdate,
    isBrowserOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
    fetchImpl = fetch,
    createWebSocket = (url: string) => new WebSocket(url),
    resolveUrl = serverUrl,
    getHeaders = () => getAuthHeaders(),
  } = options;

  const startedAt = Date.now();
  const probes = createInitialProbes();
  let serverDiagnostics: ServerDiagnosticsPayload | null = null;

  const setProbe = (id: ProbeId, patch: Partial<DiagnosticProbeResult>) => {
    const idx = probes.findIndex((p) => p.id === id);
    if (idx >= 0) {
      probes[idx] = { ...probes[idx], ...patch };
    }
    if (!signal.aborted) {
      onUpdate?.([...probes], serverDiagnostics);
    }
  };

  if (signal.aborted) {
    return { probes, serverDiagnostics, aborted: true, durationMs: 0 };
  }

  // 1. Browser Network State
  setProbe('browser', { status: 'running', summary: 'Checking browser network interface...' });
  const browserOnline = isBrowserOnline();
  if (!browserOnline) {
    setProbe('browser', {
      status: 'fail',
      summary: 'Browser reports offline',
      detail: 'navigator.onLine is false',
      hint: 'Reconnect to Wi-Fi, Personal Hotspot, or USB tethering, then re-run diagnostics.',
    });
    setProbe('http_info', {
      status: 'fail',
      summary: 'Skipped: browser is offline',
      hint: 'Restore local network connectivity before probing the AirBridge host.',
    });
    setProbe('host_diagnostics', {
      status: 'fail',
      summary: 'Skipped: browser is offline',
    });
    setProbe('websocket', {
      status: 'fail',
      summary: 'Skipped: browser is offline',
    });
    return { probes, serverDiagnostics, aborted: false, durationMs: Date.now() - startedAt };
  }

  setProbe('browser', {
    status: 'pass',
    summary: 'Browser is online',
    detail: 'Local network adapter active',
  });

  const isServerStopped = connectionState === 'server_stopped' || lastCloseEvent?.code === 4006;

  // 2. HTTP /api/info Reachability
  setProbe('http_info', { status: 'running', summary: 'Probing /api/info...' });
  const httpStart = Date.now();
  let httpReachable = false;
  let resolvedCapabilities: ServerCapabilities | null | undefined = serverCapabilities;
  try {
    const res = await fetchWithTimeout(resolveUrl('/api/info'), { headers: getHeaders() }, timeoutMs, signal, fetchImpl);
    const latencyMs = Date.now() - httpStart;
    if (signal.aborted) {
      return { probes, serverDiagnostics, aborted: true, durationMs: Date.now() - startedAt };
    }
    if (res.ok) {
      const info = await res.json().catch(() => null);
      if (info && typeof info === 'object') {
        httpReachable = true;
        if (info.capabilities && typeof info.capabilities === 'object') {
          resolvedCapabilities = info.capabilities as ServerCapabilities;
        }
        setProbe('http_info', {
          status: 'pass',
          summary: `Host reachable (${latencyMs}ms)`,
          detail: typeof info.primaryIp === 'string' && info.port ? `${info.primaryIp}:${info.port}` : undefined,
          latencyMs,
        });
      } else {
        setProbe('http_info', {
          status: 'fail',
          summary: 'Unexpected response from /api/info',
          latencyMs,
          hint: 'Confirm the AirBridge server is running on this port and not another local service.',
        });
      }
    } else {
      setProbe('http_info', {
        status: 'fail',
        summary: `HTTP ${res.status} from /api/info`,
        latencyMs,
        hint: 'Check that AirBridge is running and no proxy is intercepting local LAN traffic.',
      });
    }
  } catch {
    if (signal.aborted) {
      return { probes, serverDiagnostics, aborted: true, durationMs: Date.now() - startedAt };
    }
    const latencyMs = Date.now() - httpStart;
    setProbe('http_info', {
      status: 'fail',
      summary: isServerStopped
        ? 'Host server stopped (Code 4006)'
        : latencyMs >= timeoutMs - 50
          ? 'Timed out reaching host (>2s)'
          : 'Host unreachable over HTTP',
      latencyMs,
      hint: isServerStopped
        ? 'The AirBridge host server was intentionally stopped. Restart AirBridge on the host machine.'
        : 'Verify the host server is running, both devices share the same Wi-Fi subnet, and the host firewall allows AirBridge.',
    });
  }

  if (!httpReachable) {
    setProbe('host_diagnostics', {
      status: 'fail',
      summary: isServerStopped ? 'Unavailable: server stopped by host' : 'Unavailable: host unreachable over HTTP',
      hint: isServerStopped
        ? undefined
        : 'Run the offline firewall commands below, or connect both devices over a mobile hotspot or USB tethering and reload the host URL.',
    });
    if (isServerStopped) {
      setProbe('websocket', {
        status: 'fail',
        summary: 'Server stopped by host (Code 4006)',
        detail: lastCloseEvent?.reason || 'The AirBridge host server was stopped.',
        hint: 'Restart AirBridge on the host machine, then click Reconnect.',
      });
    } else if (connectionState === 'restarting' || lastCloseEvent?.code === 4005) {
      setProbe('websocket', {
        status: 'warn',
        summary: 'Server restarting (Code 4005)',
        detail: lastCloseEvent?.reason || 'The host server is rebinding to updated ports.',
        hint: 'Open the updated host address or click Reconnect once the restart completes.',
      });
    } else if (connectionState === 'kicked' || lastCloseEvent?.code === 4004) {
      setProbe('websocket', {
        status: 'fail',
        summary: 'Removed by host (Code 4004)',
        detail: lastCloseEvent?.reason || 'The room host removed this device from the session.',
        hint: 'Click Rejoin once the host is reachable again.',
      });
    } else if (connectionState === 'room_full' || lastCloseEvent?.code === 4003) {
      setProbe('websocket', {
        status: 'fail',
        summary: 'Room capacity reached (Code 4003)',
        detail: lastCloseEvent?.reason || 'The room reached its maximum participant limit.',
      });
    } else {
      setProbe('websocket', {
        status: 'fail',
        summary: 'Blocked: HTTP server unreachable',
        hint: 'Resolve HTTP reachability first; WebSocket upgrades run over the same host port.',
      });
    }
    return { probes, serverDiagnostics, aborted: false, durationMs: Date.now() - startedAt };
  }

  // 3. Host Diagnostics (/api/diagnostics)
  if (!isCapabilitySupported(resolvedCapabilities, 'hostDiagnostics')) {
    setProbe('host_diagnostics', {
      status: 'pass',
      summary: 'Skipped (host diagnostics not available on this server)',
      detail: 'Using /api/info network summary',
    });
  } else {
    setProbe('host_diagnostics', { status: 'running', summary: 'Reading host interfaces & ports...' });
    const diagStart = Date.now();
    try {
      const res = await fetchWithTimeout(resolveUrl('/api/diagnostics'), { headers: getHeaders() }, timeoutMs, signal, fetchImpl);
      const latencyMs = Date.now() - diagStart;
      if (signal.aborted) {
        return { probes, serverDiagnostics, aborted: true, durationMs: Date.now() - startedAt };
      }
      if (res.ok) {
        const payload = (await res.json().catch(() => null)) as ServerDiagnosticsPayload | null;
        if (payload && payload.ok) {
          serverDiagnostics = payload;
          const vpnCount = payload.interfaces.filter((i) => i.isVpn).length;
          setProbe('host_diagnostics', {
            status: vpnCount > 0 ? 'warn' : 'pass',
            summary: vpnCount > 0
              ? `Host ports active · ${vpnCount} VPN adapter${vpnCount > 1 ? 's' : ''} detected`
              : `Host ports active (HTTP ${payload.ports.http}${payload.ports.https ? `, HTTPS ${payload.ports.https}` : ''})`,
            detail: `${payload.websocket.activeClients} active WebSocket client${payload.websocket.activeClients === 1 ? '' : 's'}`,
            latencyMs,
            hint: vpnCount > 0 ? 'Active VPN adapters can block local LAN discovery. Pause VPN or pick a physical Wi-Fi IP below.' : undefined,
          });
        } else {
          setProbe('host_diagnostics', {
            status: 'warn',
            summary: 'Diagnostics response incomplete',
            latencyMs,
          });
        }
      } else if (res.status === 401 || res.status === 403) {
        setProbe('host_diagnostics', {
          status: 'warn',
          summary: 'Room PIN required for host diagnostics',
          detail: `HTTP ${res.status}`,
          latencyMs,
          hint: 'Unlock the room with the 4-digit PIN (or ask the host to approve this device) to inspect host interfaces.',
        });
      } else {
        const errBody = await res.json().catch(() => null);
        if (isFeatureUnavailableResponse(res.status, errBody)) {
          setProbe('host_diagnostics', {
            status: 'pass',
            summary: formatApiError({
              status: res.status,
              data: errBody,
              fallback: 'Host diagnostics not available on this server',
            }),
            latencyMs,
          });
        } else {
          setProbe('host_diagnostics', {
            status: 'warn',
            summary: `Diagnostics endpoint returned HTTP ${res.status}`,
            latencyMs,
          });
        }
      }
    } catch {
      if (signal.aborted) {
        return { probes, serverDiagnostics, aborted: true, durationMs: Date.now() - startedAt };
      }
      const latencyMs = Date.now() - diagStart;
      setProbe('host_diagnostics', {
        status: 'warn',
        summary: 'Could not read host diagnostics',
        latencyMs,
        hint: 'Host is reachable over HTTP, but /api/diagnostics timed out.',
      });
    }
  }

  // 4. WebSocket Handshake & Lockout Check
  setProbe('websocket', { status: 'running', summary: 'Checking WebSocket session...' });

  if (connectionState === 'server_stopped' || lastCloseEvent?.code === 4006) {
    setProbe('websocket', {
      status: 'fail',
      summary: 'Server stopped by host (Code 4006)',
      detail: lastCloseEvent?.reason || 'The AirBridge host server was stopped.',
      hint: 'Click Reconnect below once AirBridge is running again on the host.',
    });
    return { probes, serverDiagnostics, aborted: false, durationMs: Date.now() - startedAt };
  }

  if (connectionState === 'restarting' || lastCloseEvent?.code === 4005) {
    setProbe('websocket', {
      status: 'warn',
      summary: 'Server restarting (Code 4005)',
      detail: lastCloseEvent?.reason || 'The host server is rebinding to updated ports.',
      hint: 'Open the updated host address or click Reconnect below.',
    });
    return { probes, serverDiagnostics, aborted: false, durationMs: Date.now() - startedAt };
  }

  if (connectionState === 'kicked' || lastCloseEvent?.code === 4004) {
    setProbe('websocket', {
      status: 'fail',
      summary: 'Removed by host (Code 4004)',
      detail: lastCloseEvent?.reason || 'The room host removed this device from the session.',
      hint: 'Click Rejoin below to reconnect to the room.',
    });
    return { probes, serverDiagnostics, aborted: false, durationMs: Date.now() - startedAt };
  }

  if (connectionState === 'room_full' || lastCloseEvent?.code === 4003) {
    setProbe('websocket', {
      status: 'fail',
      summary: 'Room capacity reached (Code 4003)',
      detail: lastCloseEvent?.reason || 'The room has reached its maximum participant limit.',
      hint: 'Ask the host to increase the participant limit in Dynamic Island, then click Retry.',
    });
    return { probes, serverDiagnostics, aborted: false, durationMs: Date.now() - startedAt };
  }

  if (isConnected) {
    setProbe('websocket', {
      status: 'pass',
      summary: 'WebSocket connected',
      detail: 'Real-time sync channel is healthy',
    });
    return { probes, serverDiagnostics, aborted: false, durationMs: Date.now() - startedAt };
  }

  // Live short-timeout WebSocket probe when HTTP is reachable but main WS is disconnected
  const wsProbe = await probeWebSocketHandshake(buildProbeWsUrl(resolveUrl), timeoutMs, signal, createWebSocket);
  if (signal.aborted || wsProbe.aborted) {
    return { probes, serverDiagnostics, aborted: true, durationMs: Date.now() - startedAt };
  }

  if (wsProbe.ok) {
    setProbe('websocket', {
      status: 'pass',
      summary: `WebSocket handshake succeeded (${wsProbe.latencyMs}ms)`,
      detail: 'Server accepts upgrades. Click Reconnect to restore the live session.',
      latencyMs: wsProbe.latencyMs,
    });
  } else if (wsProbe.code === 4006) {
    setProbe('websocket', {
      status: 'fail',
      summary: 'Server stopped by host (Code 4006)',
      detail: wsProbe.reason,
      latencyMs: wsProbe.latencyMs,
      hint: 'Restart AirBridge on the host machine, then click Reconnect.',
    });
  } else if (wsProbe.code === 4005) {
    setProbe('websocket', {
      status: 'warn',
      summary: 'Server restarting (Code 4005)',
      detail: wsProbe.reason,
      latencyMs: wsProbe.latencyMs,
      hint: 'Open the updated host address or click Reconnect.',
    });
  } else if (wsProbe.code === 4004) {
    setProbe('websocket', {
      status: 'fail',
      summary: 'Removed by host (Code 4004)',
      detail: wsProbe.reason,
      latencyMs: wsProbe.latencyMs,
      hint: 'Click Rejoin to request a fresh session.',
    });
  } else if (wsProbe.code === 4003) {
    setProbe('websocket', {
      status: 'fail',
      summary: 'Room capacity reached (Code 4003)',
      detail: wsProbe.reason,
      latencyMs: wsProbe.latencyMs,
      hint: 'Ask the host to raise the participant limit in Dynamic Island.',
    });
  } else {
    setProbe('websocket', {
      status: 'fail',
      summary: wsProbe.timedOut ? 'WebSocket handshake timed out' : 'WebSocket handshake failed',
      detail: wsProbe.reason,
      latencyMs: wsProbe.latencyMs,
      hint: 'A firewall, corporate proxy, or missing Room PIN may be blocking WebSocket upgrades.',
    });
  }

  return { probes, serverDiagnostics, aborted: false, durationMs: Date.now() - startedAt };
}

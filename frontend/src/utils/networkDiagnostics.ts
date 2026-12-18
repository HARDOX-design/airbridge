import type { ConnectionState, DisconnectInfo } from '../hooks/useWebSocket';
import { getAuthHeaders, getDeviceId, getDeviceName, getHostToken, getOfficePin, getSessionAuthToken } from './device';
import { serverUrl } from './serverUrl';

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
}

export interface RunDiagnosticsOptions {
  isConnected: boolean;
  connectionState: ConnectionState;
  lastCloseEvent: DisconnectInfo | null;
  signal: AbortSignal;
  timeoutMs?: number;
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

export const DEFAULT_PROBE_TIMEOUT_MS = 2000;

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
    ],
    linux: [
      {
        label: safeHttps
          ? `Allow ports ${safeHttp} and ${safeHttps} with UFW`
          : `Allow port ${safeHttp} with UFW`,
        command: safeHttps
          ? `sudo ufw allow ${safeHttp}/tcp comment "AirBridge HTTP" && sudo ufw allow ${safeHttps}/tcp comment "AirBridge HTTPS"`
          : `sudo ufw allow ${safeHttp}/tcp comment "AirBridge HTTP"`,
      },
      {
        label: safeHttps
          ? `Allow ports ${safeHttp} and ${safeHttps} with firewalld`
          : `Allow port ${safeHttp} with firewalld`,
        command: safeHttps
          ? `sudo firewall-cmd --add-port=${safeHttp}/tcp --add-port=${safeHttps}/tcp --permanent && sudo firewall-cmd --reload`
          : `sudo firewall-cmd --add-port=${safeHttp}/tcp --permanent && sudo firewall-cmd --reload`,
      },
    ],
  };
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

  // 2. HTTP /api/info Reachability
  setProbe('http_info', { status: 'running', summary: 'Probing /api/info...' });
  const httpStart = Date.now();
  let httpReachable = false;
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
      summary: latencyMs >= timeoutMs - 50 ? 'Timed out reaching host (>2s)' : 'Host unreachable over HTTP',
      latencyMs,
      hint: 'Verify the host server is running, both devices share the same Wi-Fi subnet, and the host firewall allows AirBridge.',
    });
  }

  if (!httpReachable) {
    setProbe('host_diagnostics', {
      status: 'fail',
      summary: 'Unavailable: host unreachable over HTTP',
      hint: 'Use the offline firewall commands below or switch to Hotspot Mode / USB Cable.',
    });
    if (connectionState === 'kicked' || lastCloseEvent?.code === 4004) {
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
      setProbe('host_diagnostics', {
        status: 'warn',
        summary: `Diagnostics endpoint returned HTTP ${res.status}`,
        latencyMs,
      });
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

  // 4. WebSocket Handshake & Lockout Check
  setProbe('websocket', { status: 'running', summary: 'Checking WebSocket session...' });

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

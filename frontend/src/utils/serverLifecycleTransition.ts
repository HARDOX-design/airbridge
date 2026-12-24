export const WS_CLOSE_SERVER_RESTARTING = 4005;
export const WS_CLOSE_SERVER_STOPPING = 4006;

export interface RestartLocationLike {
  protocol: string;
  hostname: string;
  origin?: string;
  pathname: string;
  search: string;
  hash: string;
}

export interface ServerRestartPayload {
  httpPort?: number | string | null;
  httpsPort?: number | string | null;
  httpsEnabled?: boolean;
}

export interface ResolvedRestartTarget {
  httpPort: number;
  httpsPort: number | null;
  httpsEnabled: boolean;
  targetOrigin: string;
  targetUrl: string;
  fallbackHttpOrigin: string;
  fallbackHttpUrl: string;
  isHttpsTarget: boolean;
  isSameOrigin: boolean;
}

function normalizePort(value: number | string | null | undefined): number | null {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

function formatHostForUrl(hostname: string): string {
  const host = hostname || 'localhost';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export function resolveRestartTarget(
  location: RestartLocationLike,
  payload: ServerRestartPayload
): ResolvedRestartTarget {
  const httpPort = normalizePort(payload.httpPort) ?? 5050;
  const parsedHttpsPort = normalizePort(payload.httpsPort);
  const httpsEnabled = Boolean(payload.httpsEnabled && parsedHttpsPort);
  const httpsPort = httpsEnabled ? parsedHttpsPort : null;

  const formattedHost = formatHostForUrl(location.hostname);
  const pathSuffix = `${location.pathname || ''}${location.search || ''}${location.hash || ''}`;

  const fallbackHttpOrigin = `http://${formattedHost}:${httpPort}`;
  const fallbackHttpUrl = `${fallbackHttpOrigin}${pathSuffix}`;

  const isCurrentHttps = location.protocol === 'https:';
  const isHttpsTarget = Boolean(isCurrentHttps && httpsEnabled && httpsPort);
  const targetOrigin = isHttpsTarget ? `https://${formattedHost}:${httpsPort}` : fallbackHttpOrigin;
  const targetUrl = `${targetOrigin}${pathSuffix}`;

  const currentOrigin =
    location.origin ||
    `${location.protocol}//${formattedHost}`;

  return {
    httpPort,
    httpsPort,
    httpsEnabled,
    targetOrigin,
    targetUrl,
    fallbackHttpOrigin,
    fallbackHttpUrl,
    isHttpsTarget,
    isSameOrigin: currentOrigin === targetOrigin,
  };
}

export interface ProbeOriginOptions {
  timeoutMs?: number;
  intervalMs?: number;
  initialDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export async function probeTargetOriginReachable(
  origin: string,
  options: ProbeOriginOptions = {}
): Promise<boolean> {
  const {
    timeoutMs = 4500,
    intervalMs = 180,
    initialDelayMs = 0,
    fetchImpl = fetch,
  } = options;

  const deadline = Date.now() + Math.max(100, timeoutMs);
  if (initialDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, initialDelayMs));
  }

  while (Date.now() < deadline) {
    const remaining = Math.max(100, deadline - Date.now());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(1500, remaining));
    try {
      await fetchImpl(`${origin}/api/info`, {
        mode: 'no-cors',
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      return true;
    } catch {
      clearTimeout(timer);
      if (Date.now() + intervalMs >= deadline) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  return false;
}

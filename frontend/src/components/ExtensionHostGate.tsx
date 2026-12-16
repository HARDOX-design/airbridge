import { useEffect, useState, type ReactNode } from 'react';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { useTheme } from '../hooks/useTheme';
import { serverUrl } from '../utils/serverUrl';

type NativeRuntime = {
  sendNativeMessage: (host: string, message: { action: string }) => Promise<unknown>;
};
type NativeChrome = { runtime?: NativeRuntime };
type StartupIssue = 'setup' | 'start' | 'timeout' | 'disabled';
type StartupResult = { ready: true } | { ready: false; issue: StartupIssue; message?: string };

let startupPromise: Promise<StartupResult> | undefined;

async function isHostReady(timeout = 1200): Promise<boolean> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), Math.max(1, timeout));
  try {
    const response = await fetch(serverUrl('/api/info'), { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) return false;
    const info: unknown = await response.json();
    if (!info || typeof info !== 'object') return false;
    const details = info as Record<string, unknown>;
    return typeof details.hostname === 'string' && typeof details.platform === 'string' &&
      typeof details.downloadsDir === 'string' && details.isHost === true;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

async function launchHost(deadline: number): Promise<StartupResult> {
  const runtime = (globalThis as typeof globalThis & { chrome?: NativeChrome }).chrome?.runtime;
  if (!runtime?.sendNativeMessage) return { ready: false, issue: 'setup' };
  const timedOut = Symbol('timeout');
  let timer: number | undefined;
  try {
    const response = await Promise.race([
      runtime.sendNativeMessage('com.airbridge.host', { action: 'ensureServer' }),
      new Promise<typeof timedOut>(resolve => {
        timer = window.setTimeout(() => resolve(timedOut), Math.max(0, deadline - Date.now()));
      }),
    ]);
    if (response === timedOut) return { ready: false, issue: 'timeout' };
    const success = response && typeof response === 'object' && (response as Record<string, unknown>).ok === true;
    const message = response && typeof response === 'object' && typeof (response as Record<string, unknown>).error === 'string'
      ? String((response as Record<string, unknown>).error).slice(0, 300)
      : undefined;
    return success ? { ready: true } : { ready: false, issue: 'start', message };
  } catch (err) {
    const error = err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
      ? (err as { message: string }).message
      : typeof err === 'string'
      ? err
      : '';
    const setupRequired = !error || /not found|forbidden|not registered|not installed|native messaging host/i.test(error);
    return { ready: false, issue: setupRequired ? 'setup' : 'start' };
  } finally {
    window.clearTimeout(timer);
  }
}

async function startHost(): Promise<StartupResult> {
  const deadline = Date.now() + 25000;
  if (await isHostReady()) return { ready: true };
  const result = await launchHost(deadline);
  if (!result.ready) return result;
  while (Date.now() < deadline) {
    if (await isHostReady(Math.min(1200, deadline - Date.now()))) return { ready: true };
    await new Promise(resolve => window.setTimeout(resolve, Math.max(0, Math.min(250, deadline - Date.now()))));
  }
  return { ready: false, issue: 'timeout' };
}

function getStartup(): Promise<StartupResult> {
  try {
    if (localStorage.getItem('airbridge_server_enabled') === 'false') {
      return Promise.resolve({ ready: false, issue: 'disabled' });
    }
  } catch {}
  startupPromise ??= startHost();
  return startupPromise;
}

export function ExtensionHostGate({ children }: { children: ReactNode }) {
  useTheme();
  const [state, setState] = useState<StartupResult | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void getStartup().then(result => { if (active) setState(result); });
    return () => { active = false; };
  }, [attempt]);

  if (state?.ready) return children;

  const needsSetup = state && !state.ready && state.issue === 'setup';
  const isDisabled = state && !state.ready && state.issue === 'disabled';
  const retry = () => {
    try { localStorage.removeItem('airbridge_server_enabled'); } catch {}
    startupPromise = undefined;
    setState(null);
    setAttempt(value => value + 1);
  };

  return (
    <main className="min-h-screen flex items-center justify-center p-5" style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}>
      <section className="ab-card w-full max-w-md p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-7">
          <span className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ background: 'var(--text-primary)', color: 'var(--surface)' }}><AirBridgeEmblem className="w-5 h-5" /></span>
          <span className="text-lg font-bold">AirBridge</span>
        </div>
        {!state ? (
          <div role="status" className="flex items-start gap-3">
            <Loader2 className="w-5 h-5 animate-spin mt-0.5 shrink-0" style={{ color: 'var(--accent)' }} />
            <div>
              <h1 className="font-semibold text-base">Starting AirBridge</h1>
              <p className="text-sm mt-2 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>Preparing this computer for devices to connect.</p>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            <div>
              <div className="flex items-center gap-2.5">
                <AlertCircle className="w-5 h-5 shrink-0" style={{ color: 'var(--accent)' }} />
                <h1 className="font-semibold text-lg">{needsSetup ? 'Finish AirBridge setup' : isDisabled ? 'AirBridge is turned off' : 'AirBridge could not start'}</h1>
              </div>
              <p className="text-sm mt-3 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {needsSetup
                  ? 'Complete this one-time setup on the computer sharing AirBridge. Other devices can join from their browser.'
                  : isDisabled
                  ? 'The local server is stopped. Turn it on from the AirBridge extension menu when you want to share files again.'
                  : state.ready === false && state.message
                  ? state.message
                  : 'The local service is taking longer to respond. Try connecting again.'}
              </p>
            </div>
            {needsSetup && <ol className="list-decimal pl-5 text-sm space-y-2.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              <li>Open the AirBridge extension folder.</li>
              <li>In Terminal, run <span className="font-mono text-xs break-all" style={{ color: 'var(--text-primary)' }}>bash extension/install-host-macos.command {(globalThis as typeof globalThis & { chrome?: { runtime?: { id?: string } } }).chrome?.runtime?.id || 'YOUR_EXTENSION_ID'}</span> from the AirBridge project folder.</li>
              <li>Return here and retry the connection.</li>
            </ol>}
            <button className="ab-btn ab-btn-primary w-full" onClick={retry}><RefreshCw className="w-4 h-4" />{isDisabled ? 'Start AirBridge' : 'Retry connection'}</button>
          </div>
        )}
      </section>
    </main>
  );
}

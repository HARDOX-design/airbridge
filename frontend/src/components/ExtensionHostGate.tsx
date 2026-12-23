import { useEffect, useState, type SubmitEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  Laptop,
  Loader2,
  RefreshCw,
  Wifi,
} from 'lucide-react';
import { AirBridgeEmblem } from './AirBridgeLogo';
import { LiveStatusRegion } from './LiveStatusRegion';
import { useTabList } from '../hooks/useTabList';
import { useTheme } from '../hooks/useTheme';
import { copyToClipboard } from '../utils/clipboard';
import { serverUrl } from '../utils/serverUrl';
import { useTranslation } from '../i18n';

type NativeRuntime = {
  id?: string;
  sendNativeMessage: (host: string, message: { action: string }) => Promise<unknown>;
};
type NativeTabs = {
  create?: (options: { url: string }) => Promise<unknown> | void;
};
type NativeChrome = { runtime?: NativeRuntime; tabs?: NativeTabs };
type StartupIssue = 'setup' | 'start' | 'timeout' | 'disabled';
type StartupResult = { ready: true } | { ready: false; issue: StartupIssue; message?: string };
type SetupPath = 'host' | 'join';
type DesktopOs = 'macos' | 'windows' | 'linux';
const SETUP_PATH_TABS: readonly SetupPath[] = ['host', 'join'];

let startupPromise: Promise<StartupResult> | undefined;

function detectDesktopOs(): DesktopOs {
  if (typeof navigator === 'undefined') return 'macos';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = (nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
  if (raw.includes('win')) return 'windows';
  if (raw.includes('mac') || raw.includes('darwin')) return 'macos';
  return 'linux';
}

function normalizeLanHostUrl(rawInput: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter the AirBridge address shown on the host computer (for example, http://192.168.1.42:5050).' };
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, error: 'Enter a valid local URL such as http://192.168.1.42:5050.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// local addresses are supported.' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Enter a valid host IP address or hostname.' };
  }
  return { ok: true, url: parsed.toString() };
}

function getOsSetupSteps(os: DesktopOs, extensionId: string): {
  label: string;
  shellName: string;
  command: string;
  steps: string[];
} {
  if (os === 'windows') {
    const command = `node native-host\\install.cjs ${extensionId}`;
    return {
      label: 'Windows',
      shellName: 'PowerShell or Command Prompt',
      command,
      steps: [
        'Install Node.js 20+ and run npm run setup once inside the AirBridge folder.',
        'Open PowerShell or Command Prompt in the AirBridge folder and run the command below to register the Chrome native host.',
        'Return here and click Retry connection.',
      ],
    };
  }
  if (os === 'linux') {
    const command = `node native-host/install.cjs ${extensionId}`;
    return {
      label: 'Linux',
      shellName: 'Terminal',
      command,
      steps: [
        'Install Node.js 20+ and run npm run setup once inside the AirBridge folder.',
        'Open Terminal in the AirBridge folder and run the command below to register the native messaging host.',
        'Return here and click Retry connection.',
      ],
    };
  }
  const command = `node native-host/install.cjs ${extensionId}`;
  return {
    label: 'macOS',
    shellName: 'Terminal',
    command,
    steps: [
      'Install Node.js 20+ and run npm run setup once inside the AirBridge folder.',
      'Open Terminal in the AirBridge folder and run the command below (or bash extension/install-host-macos.command).',
      'Return here and click Retry connection.',
    ],
  };
}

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
  const { t } = useTranslation();
  useTheme();
  const [state, setState] = useState<StartupResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [setupPath, setSetupPath] = useState<SetupPath>('host');
  const [selectedOs, setSelectedOs] = useState<DesktopOs>(detectDesktopOs);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [lanHostInput, setLanHostInput] = useState('');
  const [lanHostError, setLanHostError] = useState('');

  const {
    getTabListProps: getSetupTabListProps,
    getTabProps: getSetupTabProps,
    getTabPanelProps: getSetupTabPanelProps,
  } = useTabList<SetupPath>({
    tabs: SETUP_PATH_TABS,
    activeTab: setupPath,
    onChange: setSetupPath,
    labelKey: 'extensionGate.setupModeAria',
    panelMode: 'per-tab',
  });

  useEffect(() => {
    let active = true;
    void getStartup().then(result => { if (active) setState(result); });
    return () => { active = false; };
  }, [attempt]);

  if (state?.ready) return children;

  const needsSetup = state && !state.ready && state.issue === 'setup';
  const isDisabled = state && !state.ready && state.issue === 'disabled';
  const extensionId =
    (globalThis as typeof globalThis & { chrome?: NativeChrome }).chrome?.runtime?.id || 'YOUR_EXTENSION_ID';
  const osGuide = getOsSetupSteps(selectedOs, extensionId);

  const retry = () => {
    try { localStorage.removeItem('airbridge_server_enabled'); } catch {}
    startupPromise = undefined;
    setState(null);
    setAttempt(value => value + 1);
  };

  const handleCopyCommand = async () => {
    const ok = await copyToClipboard(osGuide.command);
    if (ok) {
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    }
  };

  const handleOpenLanHost = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const normalized = normalizeLanHostUrl(lanHostInput);
    if (!normalized.ok) {
      setLanHostError(normalized.error);
      return;
    }
    setLanHostError('');
    const tabs = (globalThis as typeof globalThis & { chrome?: NativeChrome }).chrome?.tabs;
    if (tabs?.create) {
      void tabs.create({ url: normalized.url });
    } else {
      window.open(normalized.url, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <main className="min-h-screen flex items-center justify-center p-5" style={{ background: 'var(--surface)', color: 'var(--text-primary)' }}>
      <section className="ab-card w-full max-w-lg p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-6">
          <span className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ background: 'var(--text-primary)', color: 'var(--surface)' }}>
            <AirBridgeEmblem className="w-5 h-5" />
          </span>
          <span className="text-lg font-bold">{t('header.brand')}</span>
        </div>

        {!state ? (
          <div role="status" className="flex items-start gap-3">
            <Loader2 className="w-5 h-5 animate-spin mt-0.5 shrink-0" style={{ color: 'var(--accent)' }} />
            <div>
              <h1 className="font-semibold text-base">{t('extensionGate.title')}</h1>
              <p className="text-sm mt-2 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {t('extensionGate.starting')}
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            <div>
              <div className="flex items-center gap-2.5">
                <AlertCircle className="w-5 h-5 shrink-0" style={{ color: 'var(--accent)' }} />
                <h1 className="font-semibold text-lg">
                  {needsSetup
                    ? t('extensionGate.title')
                    : isDisabled
                      ? t('extensionGate.offline')
                      : t('extensionGate.offline')}
                </h1>
              </div>
              <p className="text-sm mt-2 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {needsSetup
                  ? 'Host AirBridge on this computer or join another computer already sharing on your Wi-Fi.'
                  : isDisabled
                    ? 'The local server is stopped. Turn it on from the AirBridge extension menu when you want to share files again.'
                    : state.ready === false && state.message
                      ? state.message
                      : 'The local service is taking longer to respond. Try connecting again.'}
              </p>
            </div>

            {needsSetup ? (
              <div className="space-y-4">
                {/* Two-path selector */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5" {...getSetupTabListProps()}>
                  <button
                    {...getSetupTabProps('host')}
                    className="apple-press text-start p-3.5 rounded-xl border transition-all duration-200 hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                    style={{
                      background: setupPath === 'host' ? 'var(--accent-soft)' : 'var(--surface-alt)',
                      borderColor: setupPath === 'host' ? 'var(--accent)' : 'var(--border)',
                    }}
                  >
                    <div className="flex items-center gap-2 font-semibold text-sm" style={{ color: 'var(--text-primary)' }}>
                      <Laptop className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} aria-hidden="true" />
                      <span>Host on this computer</span>
                    </div>
                    <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
                      Install the native host helper on macOS, Windows, or Linux.
                    </p>
                  </button>

                  <button
                    {...getSetupTabProps('join')}
                    className="apple-press text-start p-3.5 rounded-xl border transition-all duration-200 hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                    style={{
                      background: setupPath === 'join' ? 'var(--accent-soft)' : 'var(--surface-alt)',
                      borderColor: setupPath === 'join' ? 'var(--accent)' : 'var(--border)',
                    }}
                  >
                    <div className="flex items-center gap-2 font-semibold text-sm" style={{ color: 'var(--text-primary)' }}>
                      <Wifi className="w-4 h-4 shrink-0" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
                      <span>Join a LAN host</span>
                    </div>
                    <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
                      Open another computer&apos;s AirBridge address in a browser tab.
                    </p>
                  </button>
                </div>

                {setupPath === 'host' ? (
                  <div {...getSetupTabPanelProps('host')} className="space-y-4">
                    {/* OS Switcher */}
                    <div
                      className="inline-flex items-center p-1 rounded-xl gap-1"
                      style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                      role="group"
                      aria-label={t('extensionGate.operatingSystemAria')}
                    >
                      {(['macos', 'windows', 'linux'] as DesktopOs[]).map((os) => {
                        const active = selectedOs === os;
                        const label = os === 'macos' ? 'macOS' : os === 'windows' ? 'Windows' : 'Linux';
                        return (
                          <button
                            key={os}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setSelectedOs(os)}
                            className="apple-press px-3 py-1 rounded-lg text-xs font-semibold transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0071E3]"
                            style={
                              active
                                ? { background: 'var(--text-primary)', color: 'var(--surface)' }
                                : { color: 'var(--text-secondary)' }
                            }
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>

                    <ol className="list-decimal ps-5 text-sm space-y-2 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                      {osGuide.steps.map((step, index) => (
                        <li key={index}>{step}</li>
                      ))}
                    </ol>

                    <div
                      className="p-3 rounded-xl flex items-center justify-between gap-2"
                      style={{ background: 'var(--surface-alt)', border: '1px solid var(--border)' }}
                    >
                      <code className="font-mono text-xs break-all select-all" style={{ color: 'var(--text-primary)' }}>
                        {osGuide.command}
                      </code>
                      <button
                        type="button"
                        onClick={handleCopyCommand}
                        className="ab-btn ab-btn-ghost h-8 px-2.5 text-xs shrink-0"
                        aria-label={t('extensionGate.copySetupCommandAria', { os: osGuide.label })}
                      >
                        {copiedCmd ? (
                          <>
                            <Check className="w-3.5 h-3.5" style={{ color: 'var(--status-success-text)' }} aria-hidden="true" />
                            <span style={{ color: 'var(--status-success-text)' }}>{t('common.copied')}</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>{t('common.copy')}</span>
                          </>
                        )}
                      </button>
                      <span
                        role="status"
                        aria-live="polite"
                        aria-atomic="true"
                        className="sr-only"
                        data-testid="extension-copy-status"
                      >
                        {copiedCmd ? t('extensionGate.copiedSetupCommand', { os: osGuide.label }) : ''}
                      </span>
                    </div>

                    <button type="button" className="ab-btn ab-btn-primary w-full" onClick={retry}>
                      <RefreshCw className="w-4 h-4" aria-hidden="true" />
                      <span>{t('extensionGate.retry')}</span>
                    </button>
                  </div>
                ) : (
                  <form {...getSetupTabPanelProps('join')} onSubmit={handleOpenLanHost} className="space-y-3">
                    <div className="space-y-1.5">
                      <label htmlFor="lan-host-url" className="block text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                        Host AirBridge URL on Wi-Fi
                      </label>
                      <input
                        id="lan-host-url"
                        type="text"
                        value={lanHostInput}
                        onChange={(e) => {
                          setLanHostInput(e.target.value);
                          if (lanHostError) setLanHostError('');
                        }}
                        placeholder="http://192.168.1.42:5050"
                        className="ab-input h-10 text-sm font-mono"
                      />
                      <LiveStatusRegion
                        politeness="assertive"
                        active={Boolean(lanHostError)}
                        data-testid="extension-lan-host-error"
                        className="text-xs"
                        style={{ color: 'var(--status-danger-text)' }}
                      >
                        {lanHostError}
                      </LiveStatusRegion>
                      <p className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                        Opens the host dashboard in a normal browser tab. No extra extension permissions required.
                      </p>
                    </div>

                    <button type="submit" className="ab-btn ab-btn-primary w-full">
                      <span>Open LAN host in browser tab</span>
                      <ExternalLink className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </form>
                )}
              </div>
            ) : (
              <button type="button" className="ab-btn ab-btn-primary w-full" onClick={retry}>
                <RefreshCw className="w-4 h-4" aria-hidden="true" />
                <span>{t('extensionGate.retry')}</span>
              </button>
            )}
          </div>
        )}
      </section>
    </main>
  );
}

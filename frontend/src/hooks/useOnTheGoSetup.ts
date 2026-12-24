import { useState, useEffect, useCallback } from 'react';

export type DesktopOs = 'macos' | 'windows' | 'linux';
export type MobileOs = 'android' | 'ios';
export type OnTheGoMode = 'install' | 'hotspot' | 'usb';
export type OnTheGoTab = OnTheGoMode;
export type WizardStep = 1 | 2;

export type PwaInstallStatus =
  | 'installed'
  | 'installable'
  | 'manual-ios'
  | 'manual-android';

export interface OnTheGoWizardState {
  desktopOs: DesktopOs;
  mobileOs: MobileOs;
  mode: OnTheGoMode;
  step: WizardStep;
  hasConfirmedPair: boolean;
  checkedSteps: Record<string, boolean>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface NavigatorLike {
  userAgent?: string;
  platform?: string;
  userAgentData?: { platform?: string };
  standalone?: boolean;
}

export interface ChecklistStepItem {
  id: string;
  text: string;
}

export interface DesktopBinaryInfo {
  os: DesktopOs;
  label: string;
  shortLabel: string;
  buttonLabel: string;
  archiveName: string;
  sizeLabel: string;
  releaseUrl: string;
}

export interface PairChecklist {
  mode: OnTheGoMode;
  desktopOs: DesktopOs;
  mobileOs: MobileOs;
  summaryText: string;
  modeLabel: string;
  binary: DesktopBinaryInfo;
  steps: ChecklistStepItem[];
}

export const ON_THE_GO_STORAGE_KEY = 'airbridge_on_the_go_wizard';
export const RELEASES_LATEST_URL = 'https://github.com/ursishant/airbridge/releases/latest';

export const DESKTOP_OS_OPTIONS: readonly { id: DesktopOs; label: string; shortLabel: string }[] = [
  { id: 'macos', label: 'macOS', shortLabel: 'Mac' },
  { id: 'windows', label: 'Windows', shortLabel: 'Windows PC' },
  { id: 'linux', label: 'Linux', shortLabel: 'Linux PC' },
];

export const MOBILE_OS_OPTIONS: readonly { id: MobileOs; label: string; shortLabel: string }[] = [
  { id: 'android', label: 'Android', shortLabel: 'Android' },
  { id: 'ios', label: 'iPhone (iOS)', shortLabel: 'iPhone' },
];

export const MODE_OPTIONS: readonly {
  id: OnTheGoMode;
  label: string;
  summaryLabel: string;
  description: string;
}[] = [
  {
    id: 'install',
    label: 'Install App',
    summaryLabel: 'Install & Offline Setup',
    description: 'Host binary + phone web app',
  },
  {
    id: 'hotspot',
    label: 'Hotspot Mode',
    summaryLabel: 'Hotspot Mode',
    description: 'Direct Wi-Fi without a router',
  },
  {
    id: 'usb',
    label: 'USB Cable',
    summaryLabel: 'USB Cable',
    description: 'Airplane / zero Wi-Fi tethering',
  },
];

export const DESKTOP_BINARY_INFO: Record<DesktopOs, DesktopBinaryInfo> = {
  macos: {
    os: 'macos',
    label: 'macOS',
    shortLabel: 'Mac',
    buttonLabel: 'Download macOS Binary (~19 MB)',
    archiveName: 'AirBridge-v1.1.0-macos-arm64.tar.xz',
    sizeLabel: '~19 MB',
    releaseUrl: RELEASES_LATEST_URL,
  },
  windows: {
    os: 'windows',
    label: 'Windows',
    shortLabel: 'Windows PC',
    buttonLabel: 'Download Windows Binary (~26 MB)',
    archiveName: 'AirBridge-v1.1.0-windows-x64.zip',
    sizeLabel: '~26 MB',
    releaseUrl: RELEASES_LATEST_URL,
  },
  linux: {
    os: 'linux',
    label: 'Linux',
    shortLabel: 'Linux PC',
    buttonLabel: 'Download Linux Binary (~23 MB)',
    archiveName: 'AirBridge-v1.1.0-linux-x64.tar.xz',
    sizeLabel: '~23 MB',
    releaseUrl: RELEASES_LATEST_URL,
  },
};

const VALID_DESKTOP_OS = new Set<string>(['macos', 'windows', 'linux']);
const VALID_MOBILE_OS = new Set<string>(['android', 'ios']);
const VALID_MODES = new Set<string>(['install', 'hotspot', 'usb']);

export function detectDevicePair(nav?: NavigatorLike): {
  desktopOs: DesktopOs;
  mobileOs: MobileOs;
  detectedPlatform: 'desktop' | 'mobile' | 'unknown';
} {
  const source =
    nav ?? (typeof navigator !== 'undefined' ? (navigator as NavigatorLike) : undefined);

  if (!source) {
    return { desktopOs: 'macos', mobileOs: 'android', detectedPlatform: 'unknown' };
  }

  const ua = (source.userAgent || '').toLowerCase();
  const raw = (source.userAgentData?.platform || source.platform || source.userAgent || '').toLowerCase();

  const isIos = /iphone|ipad|ipod/.test(ua) || /iphone|ipad|ipod/.test(raw);
  const isAndroid = /android/.test(ua) || /android/.test(raw);

  let desktopOs: DesktopOs = 'macos';
  let detectedPlatform: 'desktop' | 'mobile' | 'unknown' = 'unknown';

  if (isIos) {
    detectedPlatform = 'mobile';
    return { desktopOs: 'macos', mobileOs: 'ios', detectedPlatform };
  }
  if (isAndroid) {
    detectedPlatform = 'mobile';
    return { desktopOs: 'windows', mobileOs: 'android', detectedPlatform };
  }

  if (raw.includes('win') || ua.includes('windows')) {
    desktopOs = 'windows';
    detectedPlatform = 'desktop';
  } else if (raw.includes('mac') || raw.includes('darwin') || ua.includes('mac os x')) {
    desktopOs = 'macos';
    detectedPlatform = 'desktop';
  } else if (raw.includes('linux') || ua.includes('linux')) {
    desktopOs = 'linux';
    detectedPlatform = 'desktop';
  }

  return {
    desktopOs,
    mobileOs: desktopOs === 'macos' ? 'ios' : 'android',
    detectedPlatform,
  };
}

export function createDefaultWizardState(
  nav?: NavigatorLike,
  initialMode?: OnTheGoMode
): OnTheGoWizardState {
  const detected = detectDevicePair(nav);
  return {
    desktopOs: detected.desktopOs,
    mobileOs: detected.mobileOs,
    mode: initialMode && VALID_MODES.has(initialMode) ? initialMode : 'install',
    step: 1,
    hasConfirmedPair: false,
    checkedSteps: {},
  };
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadOnTheGoWizardState(
  storage?: StorageLike | null,
  nav?: NavigatorLike,
  initialMode?: OnTheGoMode
): OnTheGoWizardState {
  const fallback = createDefaultWizardState(nav, initialMode);
  const store = storage === undefined ? getDefaultStorage() : storage;

  if (!store) {
    return fallback;
  }

  try {
    const raw = store.getItem(ON_THE_GO_STORAGE_KEY);
    if (!raw) {
      return fallback;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fallback;
    }
    const record = parsed as Record<string, unknown>;
    const desktopOs: DesktopOs =
      typeof record.desktopOs === 'string' && VALID_DESKTOP_OS.has(record.desktopOs)
        ? (record.desktopOs as DesktopOs)
        : fallback.desktopOs;
    const mobileOs: MobileOs =
      typeof record.mobileOs === 'string' && VALID_MOBILE_OS.has(record.mobileOs)
        ? (record.mobileOs as MobileOs)
        : fallback.mobileOs;
    const storedMode: OnTheGoMode =
      typeof record.mode === 'string' && VALID_MODES.has(record.mode)
        ? (record.mode as OnTheGoMode)
        : fallback.mode;
    const hasConfirmedPair = Boolean(record.hasConfirmedPair);
    const step: WizardStep = hasConfirmedPair ? 2 : record.step === 2 ? 2 : 1;

    const checkedSteps: Record<string, boolean> = {};
    if (record.checkedSteps && typeof record.checkedSteps === 'object' && !Array.isArray(record.checkedSteps)) {
      for (const [key, val] of Object.entries(record.checkedSteps as Record<string, unknown>)) {
        if (val === true) {
          checkedSteps[key] = true;
        }
      }
    }

    const mode: OnTheGoMode =
      initialMode && VALID_MODES.has(initialMode) ? initialMode : storedMode;

    return {
      desktopOs,
      mobileOs,
      mode,
      step,
      hasConfirmedPair,
      checkedSteps,
    };
  } catch {
    return fallback;
  }
}

export function saveOnTheGoWizardState(
  state: OnTheGoWizardState,
  storage?: StorageLike | null
): boolean {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) {
    return false;
  }
  try {
    store.setItem(ON_THE_GO_STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function applyInitialMode(
  state: OnTheGoWizardState,
  initialMode?: OnTheGoMode
): OnTheGoWizardState {
  if (!initialMode || !VALID_MODES.has(initialMode) || state.mode === initialMode) {
    return state;
  }
  return {
    ...state,
    mode: initialMode,
  };
}

export function getPairStepPrefix(
  desktopOs: DesktopOs,
  mobileOs: MobileOs,
  mode: OnTheGoMode
): string {
  return `${desktopOs}:${mobileOs}:${mode}:`;
}

export function resetProgressForCurrentPair(state: OnTheGoWizardState): OnTheGoWizardState {
  const prefix = getPairStepPrefix(state.desktopOs, state.mobileOs, state.mode);
  const nextChecked: Record<string, boolean> = {};
  for (const [key, val] of Object.entries(state.checkedSteps)) {
    if (val && !key.startsWith(prefix)) {
      nextChecked[key] = true;
    }
  }
  return {
    ...state,
    checkedSteps: nextChecked,
  };
}

export function resolvePwaInstallStatus(options: {
  deferredPrompt: unknown;
  isInstalled: boolean;
  mobileOs: MobileOs;
}): PwaInstallStatus {
  if (options.isInstalled) {
    return 'installed';
  }
  if (options.deferredPrompt) {
    return 'installable';
  }
  return options.mobileOs === 'ios' ? 'manual-ios' : 'manual-android';
}

export function detectStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) {
      return true;
    }
  } catch {
    // Ignore matchMedia errors in non-standard environments
  }
  const nav = typeof navigator !== 'undefined' ? (navigator as NavigatorLike) : undefined;
  return nav?.standalone === true;
}

function getDesktopShortLabel(desktopOs: DesktopOs): string {
  return DESKTOP_BINARY_INFO[desktopOs].shortLabel;
}

function getMobileShortLabel(mobileOs: MobileOs): string {
  return mobileOs === 'ios' ? 'iPhone' : 'Android';
}

function getModeSummaryLabel(mode: OnTheGoMode): string {
  const found = MODE_OPTIONS.find((item) => item.id === mode);
  return found ? found.summaryLabel : 'Install & Offline Setup';
}

function buildInstallSteps(desktopOs: DesktopOs, mobileOs: MobileOs): string[] {
  const desktopSteps: Record<DesktopOs, [string, string]> = {
    macos: [
      'Download AirBridge-v1.1.0-macos-arm64.tar.xz (Apple Silicon) or x64 (Intel) for macOS.',
      'Extract and right-click AirBridge-macos-arm64 (or x64) -> Open, then confirm if macOS Gatekeeper prompts.',
    ],
    windows: [
      'Download AirBridge-v1.1.0-windows-x64.zip for Windows.',
      'Extract and launch AirBridge (click More info -> Run anyway if SmartScreen prompts).',
    ],
    linux: [
      'Download AirBridge-v1.1.0-linux-x64.tar.xz for Linux.',
      'Extract and run chmod +x AirBridge-linux-x64 && ./AirBridge-linux-x64 in your terminal.',
    ],
  };

  const mobileSteps: Record<MobileOs, [string, string]> = {
    android: [
      'Open the displayed LAN URL in Chrome or Samsung Internet on your Android phone.',
      'Tap the browser menu (⋮) -> Install app or Add to Home screen for Share Sheet access.',
    ],
    ios: [
      'Open the displayed LAN URL in Safari on your iPhone.',
      'Tap Share -> Add to Home Screen for one-tap access.',
    ],
  };

  return [...desktopSteps[desktopOs], ...mobileSteps[mobileOs]];
}

function buildHotspotSteps(desktopOs: DesktopOs, mobileOs: MobileOs): string[] {
  const mobileHotspotStep =
    mobileOs === 'ios'
      ? 'On your iPhone, open Settings -> Personal Hotspot and turn on Allow Others to Join.'
      : 'On your Android phone, open Settings -> Network & internet -> Hotspot & tethering and turn on Wi-Fi hotspot.';

  const desktopConnectStep: Record<DesktopOs, string> = {
    macos: "Connect your Mac to your phone's hotspot from the macOS Wi-Fi menu bar.",
    windows: "Connect your Windows PC to your phone's hotspot from Windows Quick Settings (Wi-Fi).",
    linux: "Connect your Linux PC to your phone's hotspot from Linux Network Settings.",
  };

  const launchHostStep: Record<DesktopOs, string> = {
    macos: 'Launch the standalone AirBridge binary on your Mac to display your local hotspot URL.',
    windows: 'Launch the standalone AirBridge binary on your Windows PC to display your local hotspot URL.',
    linux: 'Launch the standalone AirBridge binary on your Linux PC to display your local hotspot URL.',
  };

  const mobileOpenStep =
    mobileOs === 'ios'
      ? 'Open the displayed URL (or scan the QR code) in Safari on your iPhone — works with zero cellular data.'
      : 'Open the displayed URL (or scan the QR code) in Chrome on your Android phone — works with zero cellular data.';

  return [mobileHotspotStep, desktopConnectStep[desktopOs], launchHostStep[desktopOs], mobileOpenStep];
}

function buildUsbSteps(desktopOs: DesktopOs, mobileOs: MobileOs): string[] {
  if (mobileOs === 'android') {
    const cableStep: Record<DesktopOs, string> = {
      macos: 'Connect your Android phone to your Mac with a USB-C data cable.',
      windows: 'Connect your Android phone to your Windows PC with a USB data cable.',
      linux: 'Connect your Android phone to your Linux PC with a USB data cable.',
    };
    const hostNetworkStep: Record<DesktopOs, string> = {
      macos: 'Launch AirBridge on your Mac (macOS creates a direct USB network link automatically).',
      windows: 'Launch AirBridge on your Windows PC (Windows configures the USB RNDIS network adapter automatically).',
      linux: 'Launch AirBridge on your Linux PC (NetworkManager brings up the USB Ethernet interface automatically).',
    };
    return [
      cableStep[desktopOs],
      'On your Android phone, open Settings -> Network & internet -> Hotspot & tethering and toggle USB tethering ON.',
      hostNetworkStep[desktopOs],
      'Open the displayed LAN URL in Chrome on your Android phone for direct offline transfers.',
    ];
  }

  // iOS USB tethering
  const iosCableStep: Record<DesktopOs, string> = {
    macos: 'Connect your iPhone to your Mac with a USB-C or Lightning cable and tap Trust This Computer if prompted.',
    windows: 'Connect your iPhone to your Windows PC with a USB cable (with Apple Devices or iTunes drivers) and tap Trust This Computer.',
    linux: 'Connect your iPhone to your Linux PC with a USB cable (with usbmuxd / ipheth installed) and tap Trust This Computer.',
  };
  const iosHostStep: Record<DesktopOs, string> = {
    macos: 'Launch AirBridge on your Mac once the iPhone USB network interface appears.',
    windows: 'Launch AirBridge on your Windows PC once the Apple Mobile Device Ethernet adapter connects.',
    linux: 'Launch AirBridge on your Linux PC once NetworkManager detects the iPhone USB Ethernet interface.',
  };
  return [
    iosCableStep[desktopOs],
    'On your iPhone, open Settings -> Personal Hotspot and turn on Allow Others to Join (choose USB Only if prompted).',
    iosHostStep[desktopOs],
    'Open the displayed LAN URL in Safari on your iPhone for direct offline transfers.',
  ];
}

export function getPairChecklist(
  desktopOs: DesktopOs,
  mobileOs: MobileOs,
  mode: OnTheGoMode
): PairChecklist {
  const prefix = getPairStepPrefix(desktopOs, mobileOs, mode);
  const rawSteps =
    mode === 'install'
      ? buildInstallSteps(desktopOs, mobileOs)
      : mode === 'hotspot'
        ? buildHotspotSteps(desktopOs, mobileOs)
        : buildUsbSteps(desktopOs, mobileOs);

  const steps: ChecklistStepItem[] = rawSteps.map((text, index) => ({
    id: `${prefix}${index + 1}`,
    text,
  }));

  const modeLabel = getModeSummaryLabel(mode);
  const summaryText = `${getDesktopShortLabel(desktopOs)} <-> ${getMobileShortLabel(mobileOs)} · ${modeLabel}`;

  return {
    mode,
    desktopOs,
    mobileOs,
    summaryText,
    modeLabel,
    binary: DESKTOP_BINARY_INFO[desktopOs],
    steps,
  };
}

export interface UseOnTheGoSetupOptions {
  initialMode?: OnTheGoMode;
  deferredPrompt: unknown;
}

export function useOnTheGoSetup({ initialMode, deferredPrompt }: UseOnTheGoSetupOptions) {
  const [detectedDefaults] = useState(() => detectDevicePair());
  const [state, setState] = useState<OnTheGoWizardState>(() =>
    loadOnTheGoWizardState(undefined, undefined, initialMode)
  );
  const [syncedInitialMode, setSyncedInitialMode] = useState<OnTheGoMode | undefined>(initialMode);
  const [isPwaInstalled, setIsPwaInstalled] = useState<boolean>(() => detectStandalonePwa());

  // Render-phase sync if caller changes initialTab/initialMode while modal stays mounted
  if (initialMode !== syncedInitialMode) {
    setSyncedInitialMode(initialMode);
    if (initialMode) {
      setState((prev) => applyInitialMode(prev, initialMode));
    }
  }

  // Persist wizard state whenever it changes
  useEffect(() => {
    saveOnTheGoWizardState(state);
  }, [state]);

  // Track live standalone display-mode and appinstalled event
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleAppInstalled = () => {
      setIsPwaInstalled(true);
    };

    window.addEventListener('appinstalled', handleAppInstalled);

    let mql: MediaQueryList | null = null;
    const handleDisplayModeChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setIsPwaInstalled(true);
      }
    };

    try {
      if (window.matchMedia) {
        mql = window.matchMedia('(display-mode: standalone)');
        mql.addEventListener?.('change', handleDisplayModeChange);
      }
    } catch {
      mql = null;
    }

    return () => {
      window.removeEventListener('appinstalled', handleAppInstalled);
      mql?.removeEventListener?.('change', handleDisplayModeChange);
    };
  }, []);

  const setDesktopOs = useCallback((desktopOs: DesktopOs) => {
    setState((prev) => (prev.desktopOs === desktopOs ? prev : { ...prev, desktopOs }));
  }, []);

  const setMobileOs = useCallback((mobileOs: MobileOs) => {
    setState((prev) => (prev.mobileOs === mobileOs ? prev : { ...prev, mobileOs }));
  }, []);

  const setMode = useCallback((mode: OnTheGoMode) => {
    setState((prev) => (prev.mode === mode ? prev : { ...prev, mode }));
  }, []);

  const confirmDevicesAndContinue = useCallback(() => {
    setState((prev) => ({
      ...prev,
      hasConfirmedPair: true,
      step: 2,
    }));
  }, []);

  const goToDeviceSelection = useCallback(() => {
    setState((prev) => ({
      ...prev,
      step: 1,
    }));
  }, []);

  const toggleStep = useCallback((stepId: string) => {
    setState((prev) => ({
      ...prev,
      checkedSteps: {
        ...prev.checkedSteps,
        [stepId]: !prev.checkedSteps[stepId],
      },
    }));
  }, []);

  const resetCurrentProgress = useCallback(() => {
    setState((prev) => resetProgressForCurrentPair(prev));
  }, []);

  const checklist = getPairChecklist(state.desktopOs, state.mobileOs, state.mode);
  const completedCount = checklist.steps.filter((item) => Boolean(state.checkedSteps[item.id])).length;
  const totalCount = checklist.steps.length;
  const progressPercent = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  const pwaStatus = resolvePwaInstallStatus({
    deferredPrompt,
    isInstalled: isPwaInstalled,
    mobileOs: state.mobileOs,
  });

  return {
    state,
    detectedDefaults,
    checklist,
    completedCount,
    totalCount,
    progressPercent,
    pwaStatus,
    setDesktopOs,
    setMobileOs,
    setMode,
    confirmDevicesAndContinue,
    goToDeviceSelection,
    toggleStep,
    resetCurrentProgress,
  };
}

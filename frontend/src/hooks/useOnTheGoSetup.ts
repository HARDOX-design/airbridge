import { useState, useEffect, useCallback } from 'react';
import type { TranslationKey, TranslationParams } from '../i18n/types.ts';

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
  textKey: TranslationKey;
  textParams?: TranslationParams;
}

export interface DesktopBinaryInfo {
  os: DesktopOs;
  label: string;
  shortLabel: string;
  buttonLabelKey: TranslationKey;
  buttonLabelParams: TranslationParams;
  archiveName: string;
  sizeLabel: string;
  releaseUrl: string;
}

export interface PairChecklist {
  mode: OnTheGoMode;
  desktopOs: DesktopOs;
  mobileOs: MobileOs;
  modeLabelKey: TranslationKey;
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
  labelKey: TranslationKey;
  summaryLabelKey: TranslationKey;
  descriptionKey: TranslationKey;
}[] = [
  {
    id: 'install',
    labelKey: 'onTheGo.installTab',
    summaryLabelKey: 'onTheGo.modeInstallSummary',
    descriptionKey: 'onTheGo.modeInstallDesc',
  },
  {
    id: 'hotspot',
    labelKey: 'onTheGo.hotspotTab',
    summaryLabelKey: 'onTheGo.hotspotTab',
    descriptionKey: 'onTheGo.modeHotspotDesc',
  },
  {
    id: 'usb',
    labelKey: 'onTheGo.usbTab',
    summaryLabelKey: 'onTheGo.usbTab',
    descriptionKey: 'onTheGo.modeUsbDesc',
  },
];

export const DESKTOP_BINARY_INFO: Record<DesktopOs, DesktopBinaryInfo> = {
  macos: {
    os: 'macos',
    label: 'macOS',
    shortLabel: 'Mac',
    buttonLabelKey: 'onTheGo.downloadBinary',
    buttonLabelParams: { os: 'macOS', size: '~19 MB' },
    archiveName: 'AirBridge-v1.1.0-macos-arm64.tar.xz',
    sizeLabel: '~19 MB',
    releaseUrl: RELEASES_LATEST_URL,
  },
  windows: {
    os: 'windows',
    label: 'Windows',
    shortLabel: 'Windows PC',
    buttonLabelKey: 'onTheGo.downloadBinary',
    buttonLabelParams: { os: 'Windows', size: '~26 MB' },
    archiveName: 'AirBridge-v1.1.0-windows-x64.zip',
    sizeLabel: '~26 MB',
    releaseUrl: RELEASES_LATEST_URL,
  },
  linux: {
    os: 'linux',
    label: 'Linux',
    shortLabel: 'Linux PC',
    buttonLabelKey: 'onTheGo.downloadBinary',
    buttonLabelParams: { os: 'Linux', size: '~23 MB' },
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

interface StepDescriptor {
  textKey: TranslationKey;
  textParams?: TranslationParams;
}

function getDesktopShortLabel(desktopOs: DesktopOs): string {
  return DESKTOP_BINARY_INFO[desktopOs].shortLabel;
}

function getModeSummaryLabelKey(mode: OnTheGoMode): TranslationKey {
  const found = MODE_OPTIONS.find((item) => item.id === mode);
  return found ? found.summaryLabelKey : 'onTheGo.modeInstallSummary';
}

function buildInstallSteps(desktopOs: DesktopOs, mobileOs: MobileOs): StepDescriptor[] {
  const archive = DESKTOP_BINARY_INFO[desktopOs].archiveName;
  const desktopSteps: Record<DesktopOs, [StepDescriptor, StepDescriptor]> = {
    macos: [
      { textKey: 'onTheGo.stepInstallMac1', textParams: { archive } },
      { textKey: 'onTheGo.stepInstallMac2' },
    ],
    windows: [
      { textKey: 'onTheGo.stepInstallWin1', textParams: { archive } },
      { textKey: 'onTheGo.stepInstallWin2' },
    ],
    linux: [
      { textKey: 'onTheGo.stepInstallLinux1', textParams: { archive } },
      { textKey: 'onTheGo.stepInstallLinux2' },
    ],
  };

  const mobileSteps: Record<MobileOs, [StepDescriptor, StepDescriptor]> = {
    android: [
      { textKey: 'onTheGo.stepInstallAndroid1' },
      { textKey: 'onTheGo.stepInstallAndroid2' },
    ],
    ios: [
      { textKey: 'onTheGo.stepInstallIos1' },
      { textKey: 'onTheGo.stepInstallIos2' },
    ],
  };

  return [...desktopSteps[desktopOs], ...mobileSteps[mobileOs]];
}

function buildHotspotSteps(desktopOs: DesktopOs, mobileOs: MobileOs): StepDescriptor[] {
  const mobileHotspotStep: StepDescriptor =
    mobileOs === 'ios'
      ? { textKey: 'onTheGo.stepHotspotIos1' }
      : { textKey: 'onTheGo.stepHotspotAndroid1' };

  const desktopConnectStep: Record<DesktopOs, StepDescriptor> = {
    macos: { textKey: 'onTheGo.stepHotspotConnectMac' },
    windows: { textKey: 'onTheGo.stepHotspotConnectWin' },
    linux: { textKey: 'onTheGo.stepHotspotConnectLinux' },
  };

  const launchHostStep: StepDescriptor = {
    textKey: 'onTheGo.stepHotspotLaunchHost',
    textParams: { device: getDesktopShortLabel(desktopOs) },
  };

  const mobileOpenStep: StepDescriptor =
    mobileOs === 'ios'
      ? { textKey: 'onTheGo.stepHotspotOpenIos' }
      : { textKey: 'onTheGo.stepHotspotOpenAndroid' };

  return [mobileHotspotStep, desktopConnectStep[desktopOs], launchHostStep, mobileOpenStep];
}

function buildUsbSteps(desktopOs: DesktopOs, mobileOs: MobileOs): StepDescriptor[] {
  if (mobileOs === 'android') {
    const cableStep: StepDescriptor =
      desktopOs === 'macos'
        ? { textKey: 'onTheGo.stepUsbAndroidCableMac' }
        : {
            textKey: 'onTheGo.stepUsbAndroidCablePc',
            textParams: { device: getDesktopShortLabel(desktopOs) },
          };
    const hostNetworkStep: Record<DesktopOs, StepDescriptor> = {
      macos: { textKey: 'onTheGo.stepUsbAndroidHostMac' },
      windows: { textKey: 'onTheGo.stepUsbAndroidHostWin' },
      linux: { textKey: 'onTheGo.stepUsbAndroidHostLinux' },
    };
    return [
      cableStep,
      { textKey: 'onTheGo.stepUsbAndroidEnable' },
      hostNetworkStep[desktopOs],
      { textKey: 'onTheGo.stepUsbAndroidOpen' },
    ];
  }

  // iOS USB tethering
  const iosCableStep: Record<DesktopOs, StepDescriptor> = {
    macos: { textKey: 'onTheGo.stepUsbIosCableMac' },
    windows: { textKey: 'onTheGo.stepUsbIosCableWin' },
    linux: { textKey: 'onTheGo.stepUsbIosCableLinux' },
  };
  const iosHostStep: Record<DesktopOs, StepDescriptor> = {
    macos: { textKey: 'onTheGo.stepUsbIosHostMac' },
    windows: { textKey: 'onTheGo.stepUsbIosHostWin' },
    linux: { textKey: 'onTheGo.stepUsbIosHostLinux' },
  };
  return [
    iosCableStep[desktopOs],
    { textKey: 'onTheGo.stepUsbIosEnable' },
    iosHostStep[desktopOs],
    { textKey: 'onTheGo.stepUsbIosOpen' },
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

  const steps: ChecklistStepItem[] = rawSteps.map((step, index) => ({
    id: `${prefix}${index + 1}`,
    textKey: step.textKey,
    textParams: step.textParams,
  }));

  const modeLabelKey = getModeSummaryLabelKey(mode);

  return {
    mode,
    desktopOs,
    mobileOs,
    modeLabelKey,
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

import React, { useState, useId } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { 
  X, 
  Smartphone, 
  Laptop, 
  Cable, 
  Download, 
  Plane,
  Radio
} from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { useTabList } from '../hooks/useTabList';
import { useTranslation } from '../i18n';

export type OnTheGoTab = 'install' | 'hotspot' | 'usb';
const ON_THE_GO_TABS: readonly OnTheGoTab[] = ['install', 'hotspot', 'usb'];

interface OnTheGoModalProps {
  isOpen: boolean;
  onClose: () => void;
  deferredPrompt: any;
  onInstallPwa: () => void;
  initialTab?: OnTheGoTab;
}

export const OnTheGoModal: React.FC<OnTheGoModalProps> = ({
  isOpen,
  onClose,
  deferredPrompt,
  onInstallPwa,
  initialTab = 'install',
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const [activeSubTab, setActiveSubTab] = useState<OnTheGoTab>(initialTab);

  const {
    getTabListProps: getSubTabListProps,
    getTabProps: getSubTabProps,
    getTabPanelProps: getSubTabPanelProps,
  } = useTabList<OnTheGoTab>({
    tabs: ON_THE_GO_TABS,
    activeTab: activeSubTab,
    onChange: setActiveSubTab,
    label: 'On The Go connection modes',
    panelMode: 'per-tab',
  });

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-x-hidden overflow-y-auto"
      className="max-w-xl p-6 sm:p-7 max-h-[90vh] overflow-y-auto transition-colors"
      panelInitial={{ opacity: 0, scale: 0.96, filter: 'blur(4px)', y: 6 }}
      panelAnimate={{ opacity: 1, scale: 1, filter: 'blur(0px)', y: 0 }}
      panelExit={{ opacity: 0, scale: 0.97, filter: 'blur(3px)', y: 4 }}
    >
      {/* Close Button */}
      <button
        type="button"
        onClick={onClose}
        className="apple-press absolute top-4 end-4 w-8 h-8 rounded-full bg-black/[0.05] dark:bg-white/[0.08] hover:bg-black/[0.1] dark:hover:bg-white/[0.14] text-ab-textSecondary flex items-center justify-center transition-colors"
        aria-label={t('common.close')}
      >
        <X className="w-4 h-4" />
      </button>

      {/* Modal Header */}
      <div className="text-center mb-6">
        <div className="inline-flex p-3 rounded-2xl bg-[#0071E3]/15 text-[#0071E3] dark:text-[#38BDF8] mb-2 shadow-sm">
          <Plane className="w-6 h-6" />
        </div>
        <h2 id={titleId} className="font-display text-xl font-extrabold tracking-tight text-[#0F1115] dark:text-[#F3F4F6]">
          {t('onTheGo.title')}
        </h2>
              <p className="text-xs text-ab-textSecondary mt-1">
                {t('onTheGo.subtitle')}
              </p>
            </div>

            {/* Segmented Control */}
            <div
              {...getSubTabListProps()}
              className="grid grid-cols-3 gap-1 bg-[#EEF1F5] dark:bg-[#141821] p-1 rounded-xl mb-6 text-xs font-medium border border-[#E2E8F0] dark:border-white/[0.08]"
            >
              <button
                {...getSubTabProps('install')}
                className={`apple-press relative py-2 px-3 rounded-lg transition-colors flex items-center justify-center gap-1.5 ${
                  activeSubTab === 'install'
                    ? 'bg-[#111827] text-white dark:bg-[#F8FAFC] dark:text-[#0B0D11] font-semibold'
                    : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                <Download className="w-3.5 h-3.5" />
                <span className="font-display">{t('onTheGo.installTab')}</span>
              </button>

              <button
                {...getSubTabProps('hotspot')}
                className={`apple-press relative py-2 px-3 rounded-lg transition-colors flex items-center justify-center gap-1.5 ${
                  activeSubTab === 'hotspot'
                    ? 'bg-[#111827] text-white dark:bg-[#F8FAFC] dark:text-[#0B0D11] font-semibold'
                    : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                <Radio className="w-3.5 h-3.5" />
                <span className="font-display">Hotspot Mode</span>
              </button>

              <button
                {...getSubTabProps('usb')}
                className={`apple-press relative py-2 px-3 rounded-lg transition-colors flex items-center justify-center gap-1.5 ${
                  activeSubTab === 'usb'
                    ? 'bg-[#111827] text-white dark:bg-[#F8FAFC] dark:text-[#0B0D11] font-semibold'
                    : 'text-ab-textSecondary hover:text-[#0F172A] dark:hover:text-white'
                }`}
              >
                <Cable className="w-3.5 h-3.5" />
                <span className="font-display">USB Cable</span>
              </button>
            </div>

            {/* Sub Tab Views */}
            <AnimatePresence mode="wait">
              {activeSubTab === 'install' && (
                <motion.div
                  {...getSubTabPanelProps('install')}
                  key="install-view"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18 }}
                  className="space-y-4"
                >
                  {/* Android Card */}
                  <div className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2.5">
                        <div className="p-2 rounded-xl bg-[#10B981]/15 text-ab-statusSuccess">
                          <Smartphone className="w-5 h-5" />
                        </div>
                        <div>
                          <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-[#F3F4F6]">Android App (PWA)</h4>
                          <p className="text-xs text-ab-textSecondary">Add to home screen & Share Sheet</p>
                        </div>
                      </div>

                      {deferredPrompt ? (
                        <button
                          onClick={onInstallPwa}
                          className="apple-press flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold ab-btn-success shadow-sm transition-colors"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>{t('onTheGo.installButton')}</span>
                        </button>
                      ) : (
                        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full ab-badge-success">
                          Ready
                        </span>
                      )}
                    </div>

                    <div className="text-xs text-[#0F1115] dark:text-[#F3F4F6] space-y-1.5 bg-white dark:bg-[#181A22] p-3.5 rounded-xl border border-black/[0.05] dark:border-white/[0.06] shadow-sm">
                      <p className="font-semibold text-ab-statusSuccess">How to install on Android:</p>
                      <p>1. Open Chrome or Samsung Internet on Android.</p>
                      <p>2. Tap the <strong>⋮ (three dots menu)</strong>.</p>
                      <p>3. Tap <strong>"Install app"</strong> or <strong>"Add to Home screen"</strong>.</p>
                      <p className="text-ab-textSecondary text-[11px] mt-1">
                        Automatically appears in your Android <strong>Share Sheet</strong>! Beam photos directly from Gallery.
                      </p>
                    </div>
                  </div>

                  {/* Mac Card */}
                  <div className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2.5">
                        <div className="p-2 rounded-xl bg-[#0071E3]/15 dark:bg-[#38BDF8]/15 text-ab-accent">
                          <Laptop className="w-5 h-5" />
                        </div>
                        <div>
                          <h4 className="font-display text-sm font-bold text-[#0F1115] dark:text-[#F3F4F6]">macOS Desktop App</h4>
                          <p className="text-xs text-ab-textSecondary">AirBridge.app bundle in your folder</p>
                        </div>
                      </div>

                      <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-[#0071E3]/10 dark:bg-[#38BDF8]/10 text-ab-accent">
                        Ready
                      </span>
                    </div>

                    <div className="text-xs text-[#0F1115] dark:text-[#F3F4F6] space-y-1.5 bg-white dark:bg-[#181A22] p-3.5 rounded-xl border border-black/[0.05] dark:border-white/[0.06] shadow-sm">
                      <p className="font-semibold text-ab-accent">How to use on Mac:</p>
                      <p>1. Double-click <strong>AirBridge.app</strong> in your project directory.</p>
                      <p>2. Drag it into your <strong>/Applications</strong> folder or Dock for 1-click launch anytime.</p>
                    </div>
                  </div>
                </motion.div>
              )}

              {activeSubTab === 'hotspot' && (
                <motion.div
                  {...getSubTabPanelProps('hotspot')}
                  key="hotspot-view"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18 }}
                  className="space-y-4"
                >
                  <div className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-3 text-xs text-[#0F1115] dark:text-[#F3F4F6]">
                    <div className="flex items-center gap-2 font-bold text-sm text-[#0F1115] dark:text-[#F3F4F6]">
                      <Radio className="w-4 h-4 text-[#0071E3] dark:text-[#38BDF8]" />
                      <span>Connect Anywhere (Trains, Flights, Parks, Cafes)</span>
                    </div>
                    <p className="text-ab-textSecondary">
                      You don't need a Wi-Fi router or home internet to connect Mac & Android.
                    </p>

                    <div className="space-y-2 mt-2">
                      <div className="p-4 rounded-xl bg-white dark:bg-[#181A22] border border-black/[0.05] dark:border-white/[0.06] shadow-sm space-y-1.5">
                        <p className="font-semibold text-ab-statusSuccess">Android Personal Hotspot (Recommended)</p>
                        <p>1. On your Android phone, turn on <strong>Personal Hotspot</strong>.</p>
                        <p>2. Connect your Mac to your phone's Wi-Fi network.</p>
                        <p>3. Open AirBridge: everything works at full speed, even with zero cellular data!</p>
                      </div>
                    </div>
                  </div>
                </motion.div>
              )}

              {activeSubTab === 'usb' && (
                <motion.div
                  {...getSubTabPanelProps('usb')}
                  key="usb-view"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18 }}
                  className="space-y-4"
                >
                  <div className="p-4 rounded-2xl bg-black/[0.02] dark:bg-white/[0.03] border border-black/[0.05] dark:border-white/[0.06] space-y-3 text-xs text-[#0F1115] dark:text-[#F3F4F6]">
                    <div className="flex items-center gap-2 font-bold text-sm text-ab-accentPurple">
                      <Cable className="w-4 h-4 text-ab-accentPurple" />
                      <span>Zero Wi-Fi USB-C Cable Mode</span>
                    </div>
                    <p className="text-ab-textSecondary">
                      When Wi-Fi is disabled (e.g., inside an airplane cabin):
                    </p>

                    <div className="p-4 rounded-xl bg-white dark:bg-[#181A22] border border-black/[0.05] dark:border-white/[0.06] shadow-sm space-y-1.5">
                      <p className="font-semibold text-ab-accentPurple">1-Toggle USB Tethering:</p>
                      <p>1. Connect your Android phone to your Mac with a USB-C cable.</p>
                      <p>2. On Android, go to <strong>Settings → Network → Hotspot &amp; tethering → USB tethering</strong> (toggle ON).</p>
                      <p>3. macOS instantly establishes a direct hardware network link at up to 10 Gbps speeds!</p>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Done Button */}
            <button
              type="button"
              onClick={onClose}
              className="bento-btn-primary mt-6 w-full py-3 px-4 text-xs sm:text-sm"
            >
              {t('common.done')}
            </button>
    </AccessibleModal>
  );
};

import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { m, AnimatePresence } from 'framer-motion';
import {
  Download,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { AccessibleRangeSlider } from './AccessibleRangeSlider';
import { AsyncStateNotice } from './AsyncStateNotice';
import { CompactButton } from './CompactButton';
import { DeferredEnglishText } from './DeferredEnglishText';
import { ScrollableRegion } from './ScrollableRegion';
import { isAbortError } from '../utils/abortError';
import { appendRetryNonce, preflightPreviewUrl } from '../utils/previewPreflight';
import type { PreviewKind } from '../utils/filePreview';
import { useTranslation } from '../i18n';
import { useAnnouncer } from '../hooks/useAnnouncer';
import { useScopedShortcuts } from '../hooks/useScopedShortcuts';
import { useStatusAnnouncement } from '../hooks/useStatusAnnouncement';

export interface MediaPreviewSurfaceProps {
  kind: PreviewKind;
  fileName: string;
  mediaUrl: string;
  zoomed: boolean;
  onToggleZoom: () => void;
  onDownload: () => void;
  codeLoading?: boolean;
  codeError?: string | null;
  codeErrorLang?: string;
  codeContent?: string | null;
  onRetryCode?: () => void;
  surfaceTone?: 'surface' | 'dark';
}

type SurfaceStatus = 'loading' | 'ready' | 'error';

const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

interface VideoPreviewPlayerProps {
  src: string;
  retryNonce: number;
  onReady: () => void;
  onError: () => void;
}

const SEEK_ANNOUNCE_DEBOUNCE_MS = 200;

const VideoPreviewPlayer: React.FC<VideoPreviewPlayerProps> = ({
  src,
  retryNonce,
  onReady,
  onError,
}) => {
  const { t } = useTranslation();
  const { announcePolite } = useAnnouncer();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const seekAnnounceTimerRef = useRef<number | null>(null);
  const onReadyRef = useRef(onReady);
  const onErrorRef = useRef(onError);
  const readySignaledRef = useRef(false);
  const didAutoStartRef = useRef(false);
  const isPipRef = useRef(false);
  const isFullscreenRef = useRef(false);

  useEffect(() => {
    onReadyRef.current = onReady;
    onErrorRef.current = onError;
  });

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [loop, setLoop] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pulseState, setPulseState] = useState<'play' | 'pause' | null>(null);

  const canPip =
    typeof document !== 'undefined' &&
    'pictureInPictureEnabled' in document &&
    Boolean((document as Document & { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled);

  const flashPulse = useCallback((state: 'play' | 'pause') => {
    setPulseState(state);
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = window.setTimeout(() => {
      setPulseState(null);
      pulseTimerRef.current = null;
    }, 450);
  }, []);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
      }
      if (seekAnnounceTimerRef.current !== null) {
        window.clearTimeout(seekAnnounceTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    const vid = videoRef.current;
    return () => {
      if (!vid) return;
      try {
        if (!vid.paused) vid.pause();
      } catch {
        // Ignore teardown errors on detached media elements
      }
    };
  }, [src, retryNonce]);

  useEffect(() => {
    const vid = videoRef.current;
    return () => {
      if (!vid) return;
      try {
        if (!vid.paused) vid.pause();
        if (!vid.isConnected) {
          vid.muted = true;
          vid.removeAttribute('src');
          vid.load();
        }
      } catch {
        // Ignore teardown errors on detached media elements
      }
    };
  }, [src, retryNonce]);

  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement);
      if (active !== isFullscreenRef.current) {
        isFullscreenRef.current = active;
        setIsFullscreen(active);
        announcePolite(
          active
            ? t('filePreview.statusFullscreenEntered')
            : t('filePreview.statusFullscreenExited')
        );
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, [announcePolite, t]);

  const togglePlay = useCallback(() => {
    const vid = videoRef.current;
    if (!vid) return;
    didAutoStartRef.current = true;
    if (vid.paused || vid.ended) {
      void vid.play().catch(() => {});
      flashPulse('play');
      announcePolite(t('filePreview.statusPlaying'));
    } else {
      vid.pause();
      flashPulse('pause');
      announcePolite(t('filePreview.statusPaused'));
    }
  }, [announcePolite, flashPulse, t]);

  const seekBy = useCallback(
    (delta: number) => {
      const vid = videoRef.current;
      if (!vid) return;
      const max = Number.isFinite(vid.duration) ? vid.duration : 0;
      const next = Math.max(0, Math.min(max, vid.currentTime + delta));
      vid.currentTime = next;
      setCurrentTime(next);
      if (seekAnnounceTimerRef.current !== null) {
        window.clearTimeout(seekAnnounceTimerRef.current);
      }
      seekAnnounceTimerRef.current = window.setTimeout(() => {
        announcePolite(t('filePreview.statusSeeked', { time: formatMediaTime(next) }));
        seekAnnounceTimerRef.current = null;
      }, SEEK_ANNOUNCE_DEBOUNCE_MS);
    },
    [announcePolite, t]
  );

  const toggleMute = useCallback(() => {
    const vid = videoRef.current;
    if (!vid) return;
    const next = !vid.muted;
    vid.muted = next;
    setIsMuted(next);
    if (!next && vid.volume === 0) {
      vid.volume = 0.7;
      setVolume(0.7);
    }
    announcePolite(next ? t('filePreview.statusMuted') : t('filePreview.statusUnmuted'));
  }, [announcePolite, t]);

  const handleVolumeChange = (nextVal: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.volume = nextVal;
    vid.muted = nextVal === 0;
    setVolume(nextVal);
    setIsMuted(nextVal === 0);
  };

  const handleSeek = (nextTime: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.currentTime = nextTime;
    setCurrentTime(nextTime);
  };

  const cycleSpeed = () => {
    const vid = videoRef.current;
    if (!vid) return;
    const idx = PLAYBACK_RATES.indexOf(playbackRate as (typeof PLAYBACK_RATES)[number]);
    const nextRate = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length];
    vid.playbackRate = nextRate;
    setPlaybackRate(nextRate);
    announcePolite(t('filePreview.statusSpeed', { rate: `${nextRate}x` }));
  };

  const toggleLoop = () => {
    const vid = videoRef.current;
    if (!vid) return;
    const next = !loop;
    vid.loop = next;
    setLoop(next);
    announcePolite(next ? t('filePreview.statusLoopOn') : t('filePreview.statusLoopOff'));
  };

  const togglePip = async () => {
    const vid = videoRef.current as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null;
    if (!vid || typeof vid.requestPictureInPicture !== 'function') return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        if (isPipRef.current) {
          isPipRef.current = false;
          setIsPip(false);
          announcePolite(t('filePreview.statusPipExited'));
        }
      } else {
        await vid.requestPictureInPicture();
        if (!isPipRef.current) {
          isPipRef.current = true;
          setIsPip(true);
          announcePolite(t('filePreview.statusPipEntered'));
        }
      }
    } catch {
      // Ignore PiP rejection if browser disallows it
    }
  };

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        if (isFullscreenRef.current) {
          isFullscreenRef.current = false;
          setIsFullscreen(false);
          announcePolite(t('filePreview.statusFullscreenExited'));
        }
      } else if (typeof el.requestFullscreen === 'function') {
        await el.requestFullscreen();
        if (!isFullscreenRef.current) {
          isFullscreenRef.current = true;
          setIsFullscreen(true);
          announcePolite(t('filePreview.statusFullscreenEntered'));
        }
      }
    } catch {
      // Ignore fullscreen rejection
    }
  }, [announcePolite, t]);

  useScopedShortcuts({
    containerRef,
    shortcuts: {
      ' ': (e) => {
        const target = e.target;
        if (
          target instanceof HTMLElement &&
          (target.tagName === 'BUTTON' || Boolean(target.closest('button')))
        ) {
          return;
        }
        e.preventDefault();
        togglePlay();
      },
      k: (e) => {
        e.preventDefault();
        togglePlay();
      },
      m: (e) => {
        e.preventDefault();
        toggleMute();
      },
      f: (e) => {
        e.preventDefault();
        void toggleFullscreen();
      },
      j: (e) => {
        e.preventDefault();
        seekBy(-10);
      },
      l: (e) => {
        e.preventDefault();
        seekBy(10);
      },
    },
  });

  const syncDuration = useCallback((vid: HTMLVideoElement | null) => {
    if (!vid) return;
    if (Number.isFinite(vid.duration) && vid.duration > 0) {
      setDuration(vid.duration);
    }
  }, []);

  const updateBuffered = useCallback(() => {
    const vid = videoRef.current;
    if (!vid || vid.buffered.length === 0) return;
    try {
      setBufferedEnd(vid.buffered.end(vid.buffered.length - 1));
    } catch {
      // Ignore range errors
    }
  }, []);

  useEffect(() => {
    readySignaledRef.current = false;
    didAutoStartRef.current = false;
    const vid = videoRef.current;
    if (!vid) return;

    const signalReady = () => {
      syncDuration(vid);
      updateBuffered();
      setIsPlaying(!vid.paused && !vid.ended);
      setIsMuted(vid.muted);
      setVolume(vid.volume);
      if (vid.currentTime > 0) {
        setCurrentTime(vid.currentTime);
      }
      if (!readySignaledRef.current) {
        readySignaledRef.current = true;
        onReadyRef.current();
      }
      // Start playback only once a real video frame is decoded so audio never plays behind a hidden/black stage.
      if (!didAutoStartRef.current && vid.readyState >= 2) {
        didAutoStartRef.current = true;
        if (vid.paused) {
          void vid.play().catch(() => {});
        }
      }
    };

    const handleTimeUpdate = () => {
      setCurrentTime(vid.currentTime);
      syncDuration(vid);
      if (!readySignaledRef.current) {
        signalReady();
      }
    };

    const handlePlay = () => {
      setIsPlaying(true);
      if (!readySignaledRef.current) {
        signalReady();
      }
    };

    const handlePause = () => setIsPlaying(false);
    const handleEnded = () => setIsPlaying(false);
    const handleVolume = () => {
      setIsMuted(vid.muted);
      setVolume(vid.volume);
    };
    const handleError = () => {
      onErrorRef.current();
    };
    const handleEnterPip = () => {
      if (!isPipRef.current) {
        isPipRef.current = true;
        setIsPip(true);
        announcePolite(t('filePreview.statusPipEntered'));
      }
    };
    const handleLeavePip = () => {
      if (isPipRef.current) {
        isPipRef.current = false;
        setIsPip(false);
        announcePolite(t('filePreview.statusPipExited'));
      }
    };

    const readyEvents = [
      'loadedmetadata',
      'durationchange',
      'loadeddata',
      'canplay',
      'canplaythrough',
      'playing',
    ] as const;
    for (const evt of readyEvents) {
      vid.addEventListener(evt, signalReady);
    }
    vid.addEventListener('timeupdate', handleTimeUpdate);
    vid.addEventListener('play', handlePlay);
    vid.addEventListener('pause', handlePause);
    vid.addEventListener('ended', handleEnded);
    vid.addEventListener('progress', updateBuffered);
    vid.addEventListener('volumechange', handleVolume);
    vid.addEventListener('error', handleError);
    vid.addEventListener('enterpictureinpicture', handleEnterPip);
    vid.addEventListener('leavepictureinpicture', handleLeavePip);

    // Close the cached/fast-autoplay race where metadata or playback already started before effect commit
    if (vid.readyState >= 1 || vid.currentTime > 0 || (!vid.paused && !vid.ended)) {
      queueMicrotask(signalReady);
    }

    return () => {
      for (const evt of readyEvents) {
        vid.removeEventListener(evt, signalReady);
      }
      vid.removeEventListener('timeupdate', handleTimeUpdate);
      vid.removeEventListener('play', handlePlay);
      vid.removeEventListener('pause', handlePause);
      vid.removeEventListener('ended', handleEnded);
      vid.removeEventListener('progress', updateBuffered);
      vid.removeEventListener('volumechange', handleVolume);
      vid.removeEventListener('error', handleError);
      vid.removeEventListener('enterpictureinpicture', handleEnterPip);
      vid.removeEventListener('leavepictureinpicture', handleLeavePip);
    };
  }, [src, retryNonce, syncDuration, updateBuffered, announcePolite, t]);

  const bufferedPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;
  const wholeCurrentSeconds = Math.floor(Math.max(0, currentTime));
  const wholeDurationSeconds = Math.floor(Math.max(0, duration));
  const timelineValueText = t('filePreview.seekValueText', {
    current: formatMediaTime(wholeCurrentSeconds),
    total: formatMediaTime(wholeDurationSeconds),
  });
  const effectiveVolume = isMuted ? 0 : volume;
  const volumeValueText = t('filePreview.volumeValueText', {
    percent: Math.round(effectiveVolume * 100),
  });
  const rateText = `${playbackRate}x`;

  return (
    <div
      ref={containerRef}
      role="region"
      aria-label={t('filePreview.videoPlayerRegion')}
      tabIndex={-1}
      data-testid="video-preview-player"
      className={`w-full h-full flex flex-col items-center justify-center gap-3 focus:outline-none ab-focus-inset ${
        isFullscreen ? 'ab-preview-dark bg-black p-4' : 'p-3 sm:p-4'
      }`}
    >
      {/* Clean unobstructed video frame (no native overlay covering subtitles) */}
      <div className="relative flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden">
        <video
          key={`video:${retryNonce}`}
          ref={videoRef}
          src={src}
          playsInline
          preload="auto"
          onClick={() => {
            containerRef.current?.focus({ preventScroll: true });
            togglePlay();
          }}
          onDoubleClick={() => void toggleFullscreen()}
          onLoadedMetadata={(e) => {
            const vid = e.currentTarget;
            vid.playbackRate = playbackRate;
            vid.loop = loop;
            syncDuration(vid);
            updateBuffered();
            setIsMuted(vid.muted);
            setVolume(vid.volume);
            if (!readySignaledRef.current) {
              readySignaledRef.current = true;
              onReady();
            }
          }}
          onPlay={() => {
            setIsPlaying(true);
            if (!readySignaledRef.current) {
              readySignaledRef.current = true;
              onReady();
            }
          }}
          onTimeUpdate={(e) => {
            syncDuration(e.currentTarget);
            setCurrentTime(e.currentTarget.currentTime);
            if (!readySignaledRef.current) {
              readySignaledRef.current = true;
              onReady();
            }
          }}
          className="max-w-full max-h-full w-auto h-auto rounded-2xl bg-black border border-white/10 shadow-2xl object-contain cursor-pointer"
        />

        <AnimatePresence>
          {pulseState && (
            <m.div
              key={pulseState}
              initial={{ opacity: 0.9, scale: 0.8 }}
              animate={{ opacity: 0, scale: 1.25 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
              aria-hidden="true"
            >
              <span className="w-14 h-14 rounded-full bg-black/65 border border-white/15 flex items-center justify-center text-white">
                {pulseState === 'play' ? (
                  <Play className="w-6 h-6 fill-white translate-x-0.5" />
                ) : (
                  <Pause className="w-6 h-6 fill-white" />
                )}
              </span>
            </m.div>
          )}
        </AnimatePresence>
      </div>

      {/* Dedicated control dock below the video frame */}
      <div className="w-full max-w-2xl shrink-0 rounded-2xl bg-[var(--preview-dock)] border border-[var(--preview-border)] px-3.5 py-2.5 space-y-2 shadow-xl">
        {/* Interactive timeline scrubber */}
        <AccessibleRangeSlider
          min={0}
          max={duration > 0 ? duration : 0}
          step={0.1}
          value={Math.min(currentTime, duration > 0 ? duration : 0)}
          bufferedPercent={bufferedPct}
          onChange={handleSeek}
          aria-label={t('filePreview.seekVideo')}
          aria-valuetext={timelineValueText}
          data-testid="video-timeline-slider"
          className="w-full"
        />

        {/* Transport buttons & metadata */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <CompactButton
              variant="icon"
              insetFocus
              onClick={togglePlay}
              aria-label={isPlaying ? t('filePreview.pause') : t('filePreview.play')}
              title={isPlaying ? t('filePreview.pause') : t('filePreview.play')}
              className="apple-press w-8 h-8 !rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] transition-colors shrink-0"
            >
              {isPlaying ? (
                <Pause className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 translate-x-[1px]" aria-hidden="true" />
              )}
            </CompactButton>

            <CompactButton
              variant="icon"
              insetFocus
              onClick={() => seekBy(-10)}
              aria-label={t('filePreview.skipBack')}
              title={t('filePreview.skipBack')}
              className="apple-press w-7 h-7 !rounded-full text-[var(--preview-text-muted)] hover:text-[var(--preview-text)] hover:bg-[var(--preview-btn-bg)] transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            </CompactButton>

            <CompactButton
              variant="icon"
              insetFocus
              onClick={() => seekBy(10)}
              aria-label={t('filePreview.skipForward')}
              title={t('filePreview.skipForward')}
              className="apple-press w-7 h-7 !rounded-full text-[var(--preview-text-muted)] hover:text-[var(--preview-text)] hover:bg-[var(--preview-btn-bg)] transition-colors"
            >
              <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
            </CompactButton>

            <CompactButton
              variant="icon"
              insetFocus
              onClick={toggleMute}
              aria-label={isMuted || volume === 0 ? t('filePreview.unmute') : t('filePreview.mute')}
              title={isMuted || volume === 0 ? t('filePreview.unmute') : t('filePreview.mute')}
              className="apple-press w-7 h-7 !rounded-full text-[var(--preview-text-muted)] hover:text-[var(--preview-text)] hover:bg-[var(--preview-btn-bg)] transition-colors"
            >
              {isMuted || volume === 0 ? (
                <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </CompactButton>

            <AccessibleRangeSlider
              min={0}
              max={1}
              step={0.05}
              value={effectiveVolume}
              onChange={handleVolumeChange}
              aria-label={t('filePreview.volume')}
              aria-valuetext={volumeValueText}
              trackHeightClassName="h-1"
              thumbSize="sm"
              data-testid="video-volume-slider"
              className="hidden sm:flex w-16"
            />

            <span className="ms-1 font-mono text-[11px] tabular-nums text-[var(--preview-text)] whitespace-nowrap">
              {formatMediaTime(currentTime)} <span className="text-[var(--preview-text-muted)]">/</span> {formatMediaTime(duration)}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <CompactButton
              variant="pill"
              insetFocus
              onClick={cycleSpeed}
              aria-label={t('filePreview.speedAriaLabel', { rate: rateText })}
              title={t('filePreview.speed')}
              className="apple-press h-7 px-2 !rounded-full text-[11px] font-mono font-semibold tabular-nums text-[var(--preview-text)] bg-[var(--preview-btn-bg)] hover:bg-[var(--preview-btn-hover)] border border-[var(--preview-border)] transition-colors"
            >
              {rateText}
            </CompactButton>

            <CompactButton
              variant="icon"
              insetFocus
              onClick={toggleLoop}
              aria-pressed={loop}
              aria-label={t('filePreview.loop')}
              title={t('filePreview.loop')}
              className={`apple-press w-7 h-7 !rounded-full transition-colors ${
                loop
                  ? 'bg-[var(--preview-btn-hover)] text-[var(--preview-slider-fill)]'
                  : 'text-[var(--preview-text-muted)] hover:text-[var(--preview-text)] hover:bg-[var(--preview-btn-bg)]'
              }`}
            >
              <Repeat className="w-3.5 h-3.5" aria-hidden="true" />
            </CompactButton>

            {canPip && (
              <CompactButton
                variant="icon"
                insetFocus
                onClick={() => void togglePip()}
                aria-pressed={isPip}
                aria-label={t('filePreview.pip')}
                title={t('filePreview.pip')}
                className={`apple-press w-7 h-7 !rounded-full transition-colors ${
                  isPip
                    ? 'bg-[var(--preview-btn-hover)] text-[var(--preview-slider-fill)]'
                    : 'text-[var(--preview-text-muted)] hover:text-[var(--preview-text)] hover:bg-[var(--preview-btn-bg)]'
                }`}
              >
                <PictureInPicture2 className="w-3.5 h-3.5" aria-hidden="true" />
              </CompactButton>
            )}

            <CompactButton
              variant="icon"
              insetFocus
              onClick={() => void toggleFullscreen()}
              aria-label={isFullscreen ? t('filePreview.exitFullscreen') : t('filePreview.fullscreen')}
              title={isFullscreen ? t('filePreview.exitFullscreen') : t('filePreview.fullscreen')}
              className="apple-press w-7 h-7 !rounded-full text-[var(--preview-text-muted)] hover:text-[var(--preview-text)] hover:bg-[var(--preview-btn-bg)] transition-colors"
            >
              {isFullscreen ? (
                <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </CompactButton>
          </div>
        </div>
      </div>
    </div>
  );
};

export const MediaPreviewSurface: React.FC<MediaPreviewSurfaceProps> = ({
  kind,
  fileName,
  mediaUrl,
  zoomed,
  onToggleZoom,
  onDownload,
  codeLoading = false,
  codeError = null,
  codeErrorLang,
  codeContent = null,
  onRetryCode,
  surfaceTone = 'surface',
}) => {
  const { t } = useTranslation();
  const [retryNonce, setRetryNonce] = useState(0);
  const [mediaStatus, setMediaStatus] = useState<SurfaceStatus>(() =>
    kind === 'code' || kind === 'unknown' ? 'ready' : 'loading'
  );
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [pdfPreflightPassed, setPdfPreflightPassed] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const effectiveMediaUrl = appendRetryNonce(mediaUrl, retryNonce);
  const isPreviewLoading = kind === 'code' ? Boolean(codeLoading) : mediaStatus === 'loading';
  useStatusAnnouncement(isPreviewLoading ? t('filePreview.loadingMedia') : null, 'polite');

  useLayoutEffect(() => {
    if (kind !== 'audio') return;
    const audio = audioRef.current;
    return () => {
      if (!audio) return;
      try {
        if (!audio.paused) audio.pause();
      } catch {
        // Ignore teardown errors on detached media elements
      }
    };
  }, [kind, effectiveMediaUrl, retryNonce]);

  useEffect(() => {
    if (kind !== 'audio') return;
    const audio = audioRef.current;
    return () => {
      if (!audio) return;
      try {
        if (!audio.paused) audio.pause();
        if (!audio.isConnected) {
          audio.muted = true;
          audio.removeAttribute('src');
          audio.load();
        }
      } catch {
        // Ignore teardown errors on detached media elements
      }
    };
  }, [kind, effectiveMediaUrl, retryNonce]);

  useEffect(() => {
    if (kind !== 'image') return;
    const imgEl = imgRef.current;
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) {
          setMediaStatus('ready');
          setMediaError(null);
        }
      });
      return () => {
        cancelled = true;
      };
    }
  }, [effectiveMediaUrl, kind]);

  // Authenticated HEAD / bounded preflight check for PDFs before mounting <iframe>
  useEffect(() => {
    if (kind !== 'pdf' || !effectiveMediaUrl) return;

    let cancelled = false;
    const controller = new AbortController();

    preflightPreviewUrl(effectiveMediaUrl, { signal: controller.signal })
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setPdfPreflightPassed(true);
          setMediaError(null);
        } else {
          setPdfPreflightPassed(false);
          setMediaStatus('error');
          setMediaError(result.error || t('filePreview.loadError'));
        }
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        setPdfPreflightPassed(false);
        setMediaStatus('error');
        setMediaError(err instanceof Error && err.message ? err.message : t('filePreview.loadError'));
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [effectiveMediaUrl, kind, t]);

  const handleRetryMedia = () => {
    setMediaError(null);
    setMediaStatus('loading');
    if (kind === 'pdf') {
      setPdfPreflightPassed(false);
    }
    setRetryNonce((prev) => prev + 1);
  };

  const downloadAction = {
    label: t('filePreview.download'),
    onClick: onDownload,
    icon: <Download className="w-3.5 h-3.5" />,
    testId: 'preview-error-download-btn',
  };

  if (kind === 'code') {
    return (
      <ScrollableRegion
        role="region"
        aria-label={t('filePreview.regionAriaLabel', { name: fileName })}
        className="w-full h-[76vh] overflow-auto rounded-3xl p-4 sm:p-6 font-mono text-xs text-[var(--preview-code-text)] leading-relaxed text-left"
      >
        {codeLoading ? (
          <div
            data-testid="preview-loading-overlay"
            className="h-full flex items-center justify-center gap-2 text-[var(--preview-text-muted)]"
          >
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            <span>{t('filePreview.loadingMedia')}</span>
          </div>
        ) : codeError ? (
          <div className="h-full flex items-center justify-center">
            <AsyncStateNotice
              variant="error"
              tone={surfaceTone}
              title={t('filePreview.loadError')}
              description={t('filePreview.mediaUnavailableHint')}
              detail={codeError}
              detailLang={codeErrorLang}
              onRetry={onRetryCode}
              secondaryAction={downloadAction}
              className="w-full max-w-md"
              testId="preview-error-fallback"
            />
          </div>
        ) : (
          <pre className="whitespace-pre-wrap break-words">{codeContent}</pre>
        )}
      </ScrollableRegion>
    );
  }

  if (mediaStatus === 'error') {
    return (
      <div className="w-full h-full min-h-[280px] p-6 flex items-center justify-center">
        <AsyncStateNotice
          variant="error"
          tone={surfaceTone}
          title={t('filePreview.loadError')}
          description={t('filePreview.mediaUnavailableHint')}
          detail={mediaError}
          onRetry={handleRetryMedia}
          secondaryAction={downloadAction}
          className="w-full max-w-md"
          testId="preview-error-fallback"
        />
      </div>
    );
  }

  const showLoadingOverlay = mediaStatus === 'loading';

  return (
    <div className="relative w-full h-full flex items-center justify-center">
      {showLoadingOverlay && (
        <div
          data-testid="preview-loading-overlay"
          className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-[var(--preview-overlay)] text-[var(--preview-text)]"
        >
          <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--preview-slider-fill)' }} aria-hidden="true" />
          <span className="text-xs font-medium">{t('filePreview.loadingMedia')}</span>
        </div>
      )}

      {kind === 'image' && (
        <div className={`w-full h-full flex p-3 ${zoomed ? 'overflow-auto' : 'items-center justify-center'}`}>
          <button
            type="button"
            onClick={onToggleZoom}
            aria-pressed={zoomed}
            aria-label={zoomed ? `${t('filePreview.zoomOut')} ${fileName}` : `${t('filePreview.zoomIn')} ${fileName}`}
            className={`flex items-center justify-center bg-transparent border-0 p-0 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--preview-stage)] ${
              zoomed ? 'm-auto shrink-0 cursor-zoom-out' : 'w-full h-full cursor-zoom-in'
            }`}
          >
            <img
              ref={imgRef}
              key={`image:${retryNonce}`}
              src={effectiveMediaUrl}
              alt={fileName}
              onLoad={() => {
                setMediaStatus('ready');
                setMediaError(null);
              }}
              onError={() => {
                setMediaStatus('error');
                setMediaError(t('filePreview.loadError'));
              }}
              className={
                zoomed
                  ? 'w-[150%] max-w-none h-auto block rounded-xl'
                  : 'max-w-full max-h-full object-contain block rounded-xl'
              }
            />
          </button>
        </div>
      )}

      {kind === 'video' && (
        <VideoPreviewPlayer
          src={effectiveMediaUrl}
          retryNonce={retryNonce}
          onReady={() => {
            setMediaStatus('ready');
            setMediaError(null);
          }}
          onError={() => {
            setMediaStatus('error');
            setMediaError(t('filePreview.loadError'));
          }}
        />
      )}

      {kind === 'audio' && (
        <div className="w-full max-w-md p-8 text-center space-y-6">
          <div className="mx-auto w-24 h-24 rounded-2xl bg-[var(--preview-btn-bg)] border border-[var(--preview-border)] flex items-center justify-center">
            <div className="flex items-end gap-1.5 h-10">
              <span className="w-1.5 h-8 bg-[var(--preview-text)] rounded-full animate-eq-bar" style={{ animationDelay: '0ms' }} />
              <span className="w-1.5 h-10 bg-[var(--preview-text)] rounded-full animate-eq-bar" style={{ animationDelay: '180ms' }} />
              <span className="w-1.5 h-6 bg-[var(--preview-text)] rounded-full animate-eq-bar" style={{ animationDelay: '340ms' }} />
              <span className="w-1.5 h-9 bg-[var(--preview-text)] rounded-full animate-eq-bar" style={{ animationDelay: '120ms' }} />
            </div>
          </div>
          <div>
            <h4 className="font-display text-base font-bold text-[var(--preview-text)] truncate">{fileName}</h4>
            <DeferredEnglishText as="p" className="font-mono text-xs text-[var(--preview-text-muted)] mt-1">
              Streaming directly over local Wi-Fi
            </DeferredEnglishText>
          </div>
          <audio
            ref={audioRef}
            key={`audio:${retryNonce}`}
            src={effectiveMediaUrl}
            controls
            autoPlay
            preload="metadata"
            onLoadedMetadata={() => {
              setMediaStatus('ready');
              setMediaError(null);
            }}
            onLoadedData={() => {
              setMediaStatus('ready');
              setMediaError(null);
            }}
            onCanPlay={() => {
              setMediaStatus('ready');
              setMediaError(null);
            }}
            onPlaying={() => {
              setMediaStatus('ready');
              setMediaError(null);
            }}
            onError={() => {
              setMediaStatus('error');
              setMediaError(t('filePreview.loadError'));
            }}
            className="w-full"
          />
        </div>
      )}

      {kind === 'pdf' && pdfPreflightPassed && (
        <iframe
          key={`pdf:${retryNonce}`}
          src={effectiveMediaUrl}
          title={fileName}
          onLoad={() => {
            setMediaStatus('ready');
            setMediaError(null);
          }}
          onError={() => {
            setMediaStatus('error');
            setMediaError(t('filePreview.loadError'));
          }}
          className="w-full h-[76vh] bg-white border-0"
        />
      )}
    </div>
  );
};

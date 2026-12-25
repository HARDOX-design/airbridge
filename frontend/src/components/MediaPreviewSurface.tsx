import React, { useState, useEffect, useRef, useCallback } from 'react';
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
import { AsyncStateNotice } from './AsyncStateNotice';
import { ScrollableRegion } from './ScrollableRegion';
import { appendRetryNonce, preflightPreviewUrl } from '../utils/previewPreflight';
import type { PreviewKind } from '../utils/filePreview';
import { useTranslation } from '../i18n';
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
  codeContent?: string | null;
  onRetryCode?: () => void;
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

const VideoPreviewPlayer: React.FC<VideoPreviewPlayerProps> = ({
  src,
  retryNonce,
  onReady,
  onError,
}) => {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const onReadyRef = useRef(onReady);
  const onErrorRef = useRef(onError);
  const readySignaledRef = useRef(false);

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
    };
  }, []);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const togglePlay = useCallback(() => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused || vid.ended) {
      void vid.play().catch(() => {});
      flashPulse('play');
    } else {
      vid.pause();
      flashPulse('pause');
    }
  }, [flashPulse]);

  const seekBy = useCallback((delta: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    const max = Number.isFinite(vid.duration) ? vid.duration : 0;
    const next = Math.max(0, Math.min(max, vid.currentTime + delta));
    vid.currentTime = next;
    setCurrentTime(next);
  }, []);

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
  }, []);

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
  };

  const toggleLoop = () => {
    const vid = videoRef.current;
    if (!vid) return;
    const next = !loop;
    vid.loop = next;
    setLoop(next);
  };

  const togglePip = async () => {
    const vid = videoRef.current as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null;
    if (!vid || typeof vid.requestPictureInPicture !== 'function') return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await vid.requestPictureInPicture();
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
      } else if (typeof el.requestFullscreen === 'function') {
        await el.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen rejection
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === ' ' || key === 'k') {
        if (key === ' ' && target instanceof HTMLButtonElement) return;
        e.preventDefault();
        togglePlay();
      } else if (key === 'm') {
        e.preventDefault();
        toggleMute();
      } else if (key === 'f') {
        e.preventDefault();
        void toggleFullscreen();
      } else if (key === 'j') {
        e.preventDefault();
        seekBy(-10);
      } else if (key === 'l') {
        e.preventDefault();
        seekBy(10);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [seekBy, toggleFullscreen, toggleMute, togglePlay]);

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
    };
  }, [src, retryNonce, syncDuration, updateBuffered]);

  const playedPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;

  return (
    <div
      ref={containerRef}
      className={`w-full h-full flex flex-col items-center justify-center gap-3 ${
        isFullscreen ? 'bg-black p-4' : 'p-3 sm:p-4'
      }`}
    >
      {/* Clean unobstructed video frame (no native overlay covering subtitles) */}
      <div className="relative flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden">
        <video
          key={`video:${retryNonce}`}
          ref={videoRef}
          src={src}
          autoPlay
          playsInline
          preload="metadata"
          onClick={togglePlay}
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
              <span className="w-14 h-14 rounded-full bg-black/65 border border-white/15 backdrop-blur-md flex items-center justify-center text-white">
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
      <div className="w-full max-w-2xl shrink-0 rounded-2xl bg-[#16161A]/95 border border-white/10 px-3.5 py-2.5 space-y-2 shadow-xl">
        {/* Interactive timeline scrubber */}
        <div className="relative h-4 flex items-center group">
          <div className="relative w-full h-1.5 rounded-full bg-white/15 overflow-hidden pointer-events-none">
            <div
              className="absolute left-0 top-0 h-full rounded-full bg-white/25 transition-[width] duration-150"
              style={{ width: `${bufferedPct}%` }}
            />
            <div
              className="absolute left-0 top-0 h-full rounded-full"
              style={{ width: `${playedPct}%`, background: 'var(--accent)' }}
            />
          </div>
          <span
            className="pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full shadow-md transition-transform group-hover:scale-125"
            style={{ left: `${playedPct}%`, background: 'var(--accent)' }}
            aria-hidden="true"
          />
          <input
            type="range"
            min={0}
            max={duration > 0 ? duration : 0}
            step={0.1}
            value={Math.min(currentTime, duration > 0 ? duration : 0)}
            onChange={(e) => handleSeek(Number(e.target.value))}
            aria-label={t('filePreview.seekVideo')}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          />
        </div>

        {/* Transport buttons & metadata */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={togglePlay}
              aria-label={isPlaying ? t('filePreview.pause') : t('filePreview.play')}
              title={isPlaying ? t('filePreview.pause') : t('filePreview.play')}
              className="apple-press w-8 h-8 rounded-full flex items-center justify-center bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] transition-colors shrink-0"
            >
              {isPlaying ? (
                <Pause className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 translate-x-[1px]" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              onClick={() => seekBy(-10)}
              aria-label={t('filePreview.skipBack')}
              title={t('filePreview.skipBack')}
              className="apple-press w-7 h-7 rounded-full flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/10 transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => seekBy(10)}
              aria-label={t('filePreview.skipForward')}
              title={t('filePreview.skipForward')}
              className="apple-press w-7 h-7 rounded-full flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/10 transition-colors"
            >
              <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={toggleMute}
              aria-label={isMuted || volume === 0 ? t('filePreview.unmute') : t('filePreview.mute')}
              title={isMuted || volume === 0 ? t('filePreview.unmute') : t('filePreview.mute')}
              className="apple-press w-7 h-7 rounded-full flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/10 transition-colors"
            >
              {isMuted || volume === 0 ? (
                <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>

            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={isMuted ? 0 : volume}
              onChange={(e) => handleVolumeChange(Number(e.target.value))}
              aria-label={t('filePreview.volume')}
              className="hidden sm:block w-14 h-1 accent-[var(--accent)] cursor-pointer"
            />

            <span className="ms-1 font-mono text-[11px] tabular-nums text-zinc-300 whitespace-nowrap">
              {formatMediaTime(currentTime)} <span className="text-zinc-500">/</span> {formatMediaTime(duration)}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={cycleSpeed}
              aria-label={t('filePreview.speed')}
              title={t('filePreview.speed')}
              className="apple-press h-7 px-2 rounded-full text-[11px] font-mono font-semibold tabular-nums text-zinc-200 bg-white/[0.06] hover:bg-white/15 border border-white/10 transition-colors"
            >
              {playbackRate}x
            </button>

            <button
              type="button"
              onClick={toggleLoop}
              aria-pressed={loop}
              aria-label={t('filePreview.loop')}
              title={t('filePreview.loop')}
              className={`apple-press w-7 h-7 rounded-full flex items-center justify-center transition-colors ${
                loop
                  ? 'bg-white/15 text-[var(--accent)]'
                  : 'text-zinc-300 hover:text-white hover:bg-white/10'
              }`}
            >
              <Repeat className="w-3.5 h-3.5" aria-hidden="true" />
            </button>

            {canPip && (
              <button
                type="button"
                onClick={() => void togglePip()}
                aria-label={t('filePreview.pip')}
                title={t('filePreview.pip')}
                className="apple-press w-7 h-7 rounded-full flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/10 transition-colors"
              >
                <PictureInPicture2 className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-label={isFullscreen ? t('filePreview.exitFullscreen') : t('filePreview.fullscreen')}
              title={isFullscreen ? t('filePreview.exitFullscreen') : t('filePreview.fullscreen')}
              className="apple-press w-7 h-7 rounded-full flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/10 transition-colors"
            >
              {isFullscreen ? (
                <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>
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
  codeContent = null,
  onRetryCode,
}) => {
  const { t } = useTranslation();
  const [retryNonce, setRetryNonce] = useState(0);
  const [mediaStatus, setMediaStatus] = useState<SurfaceStatus>(() =>
    kind === 'code' || kind === 'unknown' ? 'ready' : 'loading'
  );
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [pdfPreflightPassed, setPdfPreflightPassed] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const effectiveMediaUrl = appendRetryNonce(mediaUrl, retryNonce);
  const isPreviewLoading = kind === 'code' ? Boolean(codeLoading) : mediaStatus === 'loading';
  useStatusAnnouncement(isPreviewLoading ? t('filePreview.loadingMedia') : null, 'polite');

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
        if (cancelled || (err instanceof Error && err.name === 'AbortError')) return;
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
        className="w-full h-[76vh] overflow-auto rounded-3xl p-4 sm:p-6 font-mono text-xs text-slate-200 leading-relaxed text-left"
      >
        {codeLoading ? (
          <div
            data-testid="preview-loading-overlay"
            className="h-full flex items-center justify-center gap-2 text-slate-300"
          >
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            <span>{t('filePreview.loadingMedia')}</span>
          </div>
        ) : codeError ? (
          <div className="h-full flex items-center justify-center">
            <AsyncStateNotice
              variant="error"
              tone="dark"
              title={t('filePreview.loadError')}
              description={t('filePreview.mediaUnavailableHint')}
              detail={codeError}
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
          tone="dark"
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
          className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-[#0C0C0E]/85 backdrop-blur-sm text-zinc-200"
        >
          <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--accent)' }} aria-hidden="true" />
          <span className="text-xs font-medium">{t('filePreview.loadingMedia')}</span>
        </div>
      )}

      {kind === 'image' && (
        <div className={`w-full h-full flex ${zoomed ? 'overflow-auto p-3' : 'items-center justify-center'}`}>
          <button
            type="button"
            onClick={onToggleZoom}
            aria-pressed={zoomed}
            aria-label={zoomed ? `${t('filePreview.zoomOut')} ${fileName}` : `${t('filePreview.zoomIn')} ${fileName}`}
            className={`flex items-center justify-center bg-transparent border-0 p-0 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-inset ${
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
                  : 'max-w-full max-h-[76vh] object-contain block'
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
          <div className="mx-auto w-24 h-24 rounded-2xl bg-white/[0.06] border border-white/10 flex items-center justify-center">
            <div className="flex items-end gap-1.5 h-10">
              <span className="w-1.5 h-8 bg-zinc-200 rounded-full animate-eq-bar" style={{ animationDelay: '0ms' }} />
              <span className="w-1.5 h-10 bg-zinc-200 rounded-full animate-eq-bar" style={{ animationDelay: '180ms' }} />
              <span className="w-1.5 h-6 bg-zinc-200 rounded-full animate-eq-bar" style={{ animationDelay: '340ms' }} />
              <span className="w-1.5 h-9 bg-zinc-200 rounded-full animate-eq-bar" style={{ animationDelay: '120ms' }} />
            </div>
          </div>
          <div>
            <h4 className="font-display text-base font-bold text-white truncate">{fileName}</h4>
            <p className="font-mono text-xs text-zinc-400 mt-1">Streaming directly over local Wi-Fi</p>
          </div>
          <audio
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

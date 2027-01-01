import { serverUrl } from '../utils/serverUrl';
import React, { useState, useEffect, useId, useRef, useCallback } from 'react';
import { m } from 'framer-motion';
import { AccessibleModal } from './AccessibleModal';
import {
  AB_MODAL_BACKDROP_TRANSITION,
  AB_MODAL_PANEL_TRANSITION,
} from '../utils/motion';
import { MediaPreviewSurface } from './MediaPreviewSurface';
import {
  X,
  Download,
  ExternalLink,
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  Copy,
  Check,
  Music,
  Film,
  FileCode2,
  FileText,
  Image as ImageIcon,
} from 'lucide-react';
import type { UploadedFileItem } from '../hooks/useWebSocket';
import { isAbortError } from '../utils/abortError';
import { appendAuthQueryParams, getAuthHeaders } from '../utils/device';
import { copyToClipboard } from '../utils/clipboard';
import { formatByteCount } from '../utils/formatDuration';
import { fetchBoundedTextPreview, getPreviewKind, isPreviewableFile } from '../utils/filePreview';
import { getDeferredEnglishLang, useTranslation } from '../i18n';
import { useFocusTransition } from '../hooks/useFocusTransition';

export interface PreviewableFileItem extends UploadedFileItem {
  isDirectory?: boolean;
  fileCount?: number;
}

interface FilePreviewModalProps {
  file: PreviewableFileItem | null;
  files: PreviewableFileItem[];
  onSelectFile: (file: PreviewableFileItem) => void;
  onDownload: (file: PreviewableFileItem) => void;
  onClose: () => void;
  showToast: (msg: string) => void;
}

function toRawPreviewPath(filePath: string): string {
  return filePath.replace(/\/api\/files(?:-ranged)?\//, '/api/files-raw/');
}

function buildRawMediaUrl(filePath: string): string {
  const rawPath = serverUrl(toRawPreviewPath(filePath));
  return appendAuthQueryParams(rawPath);
}

export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  file,
  files,
  onSelectFile,
  onDownload,
  onClose,
  showToast,
}) => {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const [zoomed, setZoomed] = useState(false);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [codeRetryNonce, setCodeRetryNonce] = useState(0);
  const [copiedText, setCopiedText] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const prevButtonRef = useRef<HTMLButtonElement | null>(null);
  const nextButtonRef = useRef<HTMLButtonElement | null>(null);
  const { scheduleFocus } = useFocusTransition();

  const previewableList = files.filter((f) => isPreviewableFile(f.name, f.isDirectory));
  const currentIdx = file
    ? (() => {
        const byPath = previewableList.findIndex((f) => f.path === file.path);
        if (byPath >= 0) return byPath;
        return previewableList.findIndex((f) => f.name === file.name);
      })()
    : -1;
  const prevFile = currentIdx > 0 ? previewableList[currentIdx - 1] : null;
  const nextFile = currentIdx >= 0 && currentIdx < previewableList.length - 1 ? previewableList[currentIdx + 1] : null;

  const kind = file ? getPreviewKind(file.name) : 'unknown';
  const fileName = file?.name ?? null;
  const filePath = file?.path ?? null;
  const fileSize = file?.size ?? 0;
  const fileKey = fileName && filePath ? `${fileName}:${filePath}:${fileSize}:${kind}` : null;
  const [textLoading, setTextLoading] = useState(() => Boolean(filePath && kind === 'code'));

  const [prevFileKey, setPrevFileKey] = useState<string | null>(fileKey);
  if (prevFileKey !== fileKey) {
    setPrevFileKey(fileKey);
    setZoomed(false);
    setCopiedText(false);
    setTextContent(null);
    setTextError(null);
    setCodeRetryNonce(0);
    setTextLoading(Boolean(filePath && kind === 'code'));
  }

  useEffect(() => {
    if (!filePath || kind !== 'code') return;

    let cancelled = false;
    const controller = new AbortController();
    const rawUrl = toRawPreviewPath(filePath);

    fetchBoundedTextPreview(serverUrl(rawUrl), {
      headers: getAuthHeaders(),
      signal: controller.signal,
      expectedFileSize: fileSize,
      includeRangeHeader: fileSize > 0,
    })
      .then((content) => {
        if (!cancelled) setTextContent(content);
      })
      .catch((err) => {
        if (cancelled || isAbortError(err)) return;
        setTextError(err?.message || 'Unable to load preview');
      })
      .finally(() => {
        if (!cancelled) setTextLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [codeRetryNonce, filePath, fileSize, kind]);

  const handleRetryCode = () => {
    setTextError(null);
    setTextContent(null);
    setTextLoading(true);
    setCodeRetryNonce((prev) => prev + 1);
  };

  const handleSelectPrev = useCallback(() => {
    if (!prevFile) return;
    const willHitStartBoundary = currentIdx - 1 <= 0;
    onSelectFile(prevFile);
    if (willHitStartBoundary) {
      scheduleFocus(() => nextButtonRef.current, {
        fallback: () => closeButtonRef.current,
      });
    }
  }, [currentIdx, onSelectFile, prevFile, scheduleFocus]);

  const handleSelectNext = useCallback(() => {
    if (!nextFile) return;
    const willHitEndBoundary = currentIdx + 1 >= previewableList.length - 1;
    onSelectFile(nextFile);
    if (willHitEndBoundary) {
      scheduleFocus(() => prevButtonRef.current, {
        fallback: () => closeButtonRef.current,
      });
    }
  }, [currentIdx, nextFile, onSelectFile, previewableList.length, scheduleFocus]);

  useEffect(() => {
    if (!file) return;
    const handleKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.key === 'ArrowLeft' && prevFile) {
        handleSelectPrev();
      } else if (e.key === 'ArrowRight' && nextFile) {
        handleSelectNext();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [file, prevFile, nextFile, handleSelectPrev, handleSelectNext]);

  const handleCopySnippet = async () => {
    if (!textContent) return;
    const ok = await copyToClipboard(textContent);
    if (ok) {
      setCopiedText(true);
      showToast(t('clipboard.copied'));
      setTimeout(() => setCopiedText(false), 2000);
    }
  };

  const mediaUrl = file ? buildRawMediaUrl(file.path) : '';

  return (
    <AccessibleModal
      isOpen={Boolean(file)}
      onClose={onClose}
      role="dialog"
      ariaLabelledBy={titleId}
      barePanel
      wrapperClassName="fixed inset-0 z-50 flex flex-col items-center justify-center p-3 sm:p-6"
      backdropClassName="!bg-[var(--preview-backdrop)] !backdrop-blur-none"
      className="w-full h-full flex flex-col items-center justify-center"
      panelInitial={{ opacity: 0 }}
      panelAnimate={{ opacity: 1 }}
      panelExit={{ opacity: 0 }}
      panelTransition={AB_MODAL_PANEL_TRANSITION}
      backdropTransition={AB_MODAL_BACKDROP_TRANSITION}
    >
      {file && (
        <>
          {/* Top HUD Bar */}
          <m.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-5xl flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 px-4 py-3 mb-3 rounded-2xl bg-[var(--preview-surface)] border border-[var(--preview-border)] text-[var(--preview-text)] shadow-2xl"
          >
            <div className="flex items-center gap-3 min-w-0 flex-1 basis-40">
              <div className="w-9 h-9 rounded-xl bg-[var(--preview-btn-bg)] border border-[var(--preview-border)] flex items-center justify-center shrink-0 text-[var(--preview-text)]">
                {kind === 'image' && <ImageIcon className="w-4 h-4" />}
                {kind === 'video' && <Film className="w-4 h-4" />}
                {kind === 'audio' && <Music className="w-4 h-4" />}
                {kind === 'code' && <FileCode2 className="w-4 h-4" />}
                {(kind === 'pdf' || kind === 'unknown') && <FileText className="w-4 h-4" />}
              </div>
              <div className="min-w-0">
                <p id={titleId} className="font-display text-xs sm:text-sm font-bold truncate text-[var(--preview-text)]">
                  {file.name}
                </p>
                <p className="font-mono text-[10px] text-[var(--preview-text-muted)]">
                  {formatByteCount(file.size)}
                  {previewableList.length > 1 && ` · ${currentIdx + 1}/${previewableList.length}`}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 shrink-0 ms-auto max-w-full">
              {kind === 'pdf' && (
                <a
                  href={mediaUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[var(--preview-btn-bg)] hover:bg-[var(--preview-btn-hover)] text-xs font-semibold text-[var(--preview-text)] transition-colors"
                  title={t('common.open')}
                >
                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">{t('common.open')}</span>
                </a>
              )}

              {kind === 'image' && (
                <button
                  type="button"
                  onClick={() => setZoomed((z) => !z)}
                  aria-pressed={zoomed}
                  aria-label={zoomed ? `${t('filePreview.zoomOut')} ${file.name}` : `${t('filePreview.zoomIn')} ${file.name}`}
                  className="apple-press p-2 rounded-xl bg-[var(--preview-btn-bg)] hover:bg-[var(--preview-btn-hover)] text-[var(--preview-text)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--preview-surface)]"
                  title={zoomed ? t('filePreview.resetZoom') : t('filePreview.zoomIn')}
                >
                  {zoomed ? <ZoomOut className="w-4 h-4" /> : <ZoomIn className="w-4 h-4" />}
                </button>
              )}

              {kind === 'code' && textContent && (
                <button
                  type="button"
                  onClick={handleCopySnippet}
                  className={`apple-press flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold transition-colors ${
                    copiedText
                      ? 'rounded-full bg-[var(--btn-success-bg)] hover:bg-[var(--btn-success-hover)] text-[var(--btn-on-solid)]'
                      : 'rounded-xl bg-[var(--preview-btn-bg)] hover:bg-[var(--preview-btn-hover)] text-[var(--preview-text)]'
                  }`}
                >
                  {copiedText ? (
                    <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>{copiedText ? t('common.copied') : t('common.copy')}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => onDownload(file)}
                className="apple-press flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-xs font-semibold transition-colors"
              >
                <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{t('filePreview.download')}</span>
              </button>

              <button
                ref={closeButtonRef}
                type="button"
                onClick={onClose}
                className="group apple-press p-2 rounded-xl bg-[var(--preview-btn-bg)] hover:bg-[var(--preview-btn-hover)] text-[var(--preview-text)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                aria-label={t('common.close')}
              >
                <X className="w-4 h-4 transition-transform duration-200 group-hover:rotate-90" aria-hidden="true" />
              </button>
            </div>
          </m.div>

          {/* Main Stage + Prev/Next Chevrons */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-5xl flex-1 min-h-0 flex items-center justify-center"
          >
            {prevFile && (
              <button
                ref={prevButtonRef}
                type="button"
                onClick={handleSelectPrev}
                aria-label={`${t('common.previous')}: ${prevFile.name}`}
                className="apple-press flex absolute start-2 z-20 p-2.5 sm:p-3 rounded-full bg-[var(--preview-surface)] hover:bg-[var(--preview-btn-hover)] text-[var(--preview-text)] border border-[var(--preview-border)] shadow-lg transition-colors"
                title={`${t('common.previous')}: ${prevFile.name}`}
              >
                <ChevronLeft className="w-4 h-4 sm:w-5 sm:h-5 rtl:rotate-180" />
              </button>
            )}

            <m.div
              key={fileKey ?? file.path}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.12, ease: [0.16, 1, 0.3, 1] }}
              className="w-full h-full max-h-[78vh] rounded-3xl overflow-hidden bg-[var(--preview-stage)] border border-[var(--preview-border)] shadow-2xl flex items-center justify-center"
            >
              <MediaPreviewSurface
                key={fileKey ?? file.path}
                kind={kind}
                fileName={file.name}
                mediaUrl={mediaUrl}
                zoomed={zoomed}
                onToggleZoom={() => setZoomed((z) => !z)}
                onDownload={() => onDownload(file)}
                codeLoading={textLoading}
                codeError={textError}
                codeErrorLang={/* H58_DEFERRED_EN */ getDeferredEnglishLang(locale)}
                codeContent={textContent}
                onRetryCode={handleRetryCode}
              />
            </m.div>

            {nextFile && (
              <button
                ref={nextButtonRef}
                type="button"
                onClick={handleSelectNext}
                aria-label={`${t('common.next')}: ${nextFile.name}`}
                className="apple-press flex absolute end-2 z-20 p-2.5 sm:p-3 rounded-full bg-[var(--preview-surface)] hover:bg-[var(--preview-btn-hover)] text-[var(--preview-text)] border border-[var(--preview-border)] shadow-lg transition-colors"
                title={`${t('common.next')}: ${nextFile.name}`}
              >
                <ChevronRight className="w-4 h-4 sm:w-5 sm:h-5 rtl:rotate-180" />
              </button>
            )}
          </div>
        </>
      )}
    </AccessibleModal>
  );
};

import React, { useEffect, useId, useRef, useState } from 'react';
import { ClipboardPaste, Link2, Loader2, X } from 'lucide-react';
import { AccessibleModal } from './AccessibleModal';
import { LiveStatusRegion } from './LiveStatusRegion';
import type { ShareLinkTarget } from './ShareLinkModal';
import { readTextFromClipboard } from '../utils/clipboard';
import { getAuthHeaders, getDeviceName } from '../utils/device';
import { serverUrl } from '../utils/serverUrl';
import {
  formatDefaultSnippetFilename,
  parseSnippetUploadResponse,
  validateSnippetFilename,
  type UploadSnippetResponse,
} from '../utils/textSnippet';
import { useTranslation } from '../i18n';

interface TextSnippetModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved: (target: ShareLinkTarget) => void;
  showToast?: (msg: string, type?: 'info' | 'success' | 'error' | 'warning') => void;
}

export const TextSnippetModal: React.FC<TextSnippetModalProps> = ({
  isOpen,
  onClose,
  onSaved,
  showToast,
}) => {
  const { t } = useTranslation();
  const titleId = useId();
  const filenameInputId = useId();
  const contentInputId = useId();
  const errorRegionId = useId();
  const filenameInputRef = useRef<HTMLInputElement | null>(null);
  const shouldFocusFilenameRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [filename, setFilename] = useState(() => formatDefaultSnippetFilename());
  const [content, setContent] = useState('');
  const [error, setError] = useState('');
  const [pasteHint, setPasteHint] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (!isSaving && shouldFocusFilenameRef.current) {
      shouldFocusFilenameRef.current = false;
      filenameInputRef.current?.focus();
    }
  }, [isSaving]);

  const [wasOpen, setWasOpen] = useState(isOpen);
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setFilename(formatDefaultSnippetFilename());
      setContent('');
      setError('');
      setPasteHint('');
      setIsSaving(false);
    }
  }

  const handleClose = () => {
    if (isSaving) return;
    onClose();
  };

  const handlePaste = async () => {
    setError('');
    setPasteHint('');
    const result = await readTextFromClipboard();
    if (result.ok) {
      setContent((prev) => (prev ? `${prev}${prev.endsWith('\n') ? '' : '\n'}${result.text}` : result.text));
      textareaRef.current?.focus();
      return;
    }
    if (result.reason === 'empty') {
      setPasteHint(t('textSnippet.clipboardEmpty'));
    } else if (result.reason === 'permission-denied') {
      setPasteHint(t('textSnippet.clipboardDenied'));
    } else {
      setPasteHint(t('textSnippet.clipboardUnavailable'));
    }
    textareaRef.current?.focus();
  };

  const handleSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSaving) return;

    const validation = validateSnippetFilename(filename);
    if (!validation.ok) {
      setError(validation.error);
      return;
    }

    if (!content.trim()) {
      setError(t('textSnippet.emptyContentError'));
      textareaRef.current?.focus();
      return;
    }

    setIsSaving(true);
    setError('');
    setPasteHint('');

    try {
      const textBytes = new TextEncoder().encode(content);
      const blob = new Blob([textBytes], { type: 'text/plain;charset=utf-8' });
      const file = new File([blob], validation.filename, {
        type: 'text/plain;charset=utf-8',
      });

      const formData = new FormData();
      formData.append('paths', JSON.stringify([validation.relPath]));
      formData.append('sender', getDeviceName());
      formData.append('files', file, validation.relPath);

      const res = await fetch(serverUrl('/api/upload'), {
        method: 'POST',
        headers: getAuthHeaders(),
        body: formData,
      });

      const data = (await res.json().catch(() => ({}))) as UploadSnippetResponse;
      if (!res.ok) {
        throw new Error(data.error || t('textSnippet.saveFailed'));
      }

      const parsed = parseSnippetUploadResponse(data, {
        filename: validation.filename,
        relPath: validation.relPath,
        byteLength: textBytes.byteLength,
      });

      if (parsed.status === 'skipped') {
        shouldFocusFilenameRef.current = true;
        setError(t('textSnippet.fileExistsError', { name: parsed.name }));
        return;
      }

      if (parsed.status === 'empty') {
        setError(t('textSnippet.saveFailed'));
        return;
      }

      showToast?.(t('textSnippet.savedToast', { name: parsed.name }), 'success');
      onSaved({
        relPath: parsed.relPath,
        name: parsed.name,
        size: parsed.size,
        isDirectory: false,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('textSnippet.saveFailed'));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <AccessibleModal
      isOpen={isOpen}
      onClose={handleClose}
      role="dialog"
      ariaLabelledBy={titleId}
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center p-4"
      className="max-w-md w-full p-6"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4" data-testid="text-snippet-modal">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              id={titleId}
              className="font-display text-base font-semibold tracking-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('textSnippet.title')}
            </h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
              {t('textSnippet.subtitle')}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={isSaving}
            className="w-7 h-7 rounded-full flex items-center justify-center hover:bg-black/5 dark:hover:bg-white/10 transition-colors shrink-0 disabled:opacity-50"
            aria-label={t('common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor={filenameInputId}
            className="text-xs font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('textSnippet.filenameLabel')}
          </label>
          <input
            ref={filenameInputRef}
            id={filenameInputId}
            data-testid="text-snippet-filename"
            type="text"
            value={filename}
            onChange={(e) => {
              setFilename(e.target.value);
              if (error) setError('');
            }}
            disabled={isSaving}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? errorRegionId : undefined}
            className="ab-input h-9 text-xs font-mono w-full"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor={contentInputId}
            className="text-xs font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            {t('textSnippet.contentLabel')}
          </label>
          <div className="relative">
            <button
              type="button"
              onClick={() => void handlePaste()}
              disabled={isSaving}
              data-testid="text-snippet-paste"
              className="ab-btn ab-btn-ghost absolute top-2 end-2 z-10 h-7 px-2.5 text-[11px] shadow-sm"
              style={{ background: 'var(--surface)' }}
            >
              <ClipboardPaste className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{t('textSnippet.paste')}</span>
            </button>
            <textarea
              ref={textareaRef}
              id={contentInputId}
              data-testid="text-snippet-content"
              rows={7}
              value={content}
              onChange={(e) => {
                setContent(e.target.value);
                if (error) setError('');
                if (pasteHint) setPasteHint('');
              }}
              disabled={isSaving}
              autoFocus
              placeholder={t('textSnippet.contentPlaceholder')}
              className="ab-input w-full py-2.5 ps-3 pe-20 text-xs font-mono leading-relaxed resize-none"
              style={{ background: 'var(--surface-alt)' }}
            />
          </div>
          {pasteHint && (
            <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              {pasteHint}
            </p>
          )}
        </div>

        <LiveStatusRegion
          id={errorRegionId}
          politeness="assertive"
          active={Boolean(error)}
          data-testid="text-snippet-error"
          className="px-3 py-2 rounded-lg text-xs bg-rose-500/10 border border-rose-500/25 font-medium"
          style={{ color: 'var(--status-danger-text)' }}
        >
          {error}
        </LiveStatusRegion>

        <button
          type="submit"
          disabled={isSaving || !content.trim()}
          data-testid="text-snippet-submit"
          className="ab-btn ab-btn-primary w-full h-10 text-xs mt-1"
        >
          {isSaving ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              <span>{t('textSnippet.saving')}</span>
            </>
          ) : (
            <>
              <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('textSnippet.saveAndShare')}</span>
            </>
          )}
        </button>
      </form>
    </AccessibleModal>
  );
};

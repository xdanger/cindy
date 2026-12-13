import { useLayoutEffect, useRef, useState } from 'react';
import { ImagePlus, Maximize2, Paperclip, X } from 'lucide-react';
import {
  canInsertMailImage,
  ghostCardFieldMaxValue,
  insertMailImage,
  mailPreviewImages,
  removeMailAttachment,
  visibleMailAttachments,
  type GhostCardFormField,
  type MailAttachmentItem,
} from '@cindy/maker-shared/ghost-card-form';
import { formatAttachmentBytes } from '../../attachments';
import { useI18n } from '../../i18n';
import { ImageLightbox, type LightboxImageTarget } from '../ComposerAttachments';
import { useRemoteDesktopImage } from '../DesktopMediaViews';
import { FileGlyph } from '../FileGlyph';
import { GhostCardRecipients, type GhostCardDraftCommitHandler } from './GhostCardRecipients';
import { MailHtmlPreview } from './MailHtmlPreview';

export const MAIL_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;

export interface GhostCardFormProps {
  fields: readonly GhostCardFormField[];
  values: Record<string, string>;
  disabled: boolean;
  readOnly?: boolean;
  images?: readonly { cid: string; url: string }[];
  deviceId: string;
  online?: boolean;
  visible?: boolean;
  expanded?: boolean;
  mailUpload?: boolean;
  uploadingAttachment?: boolean;
  uploadError?: string;
  showEnlarge?: boolean;
  onChangeField: (name: string, value: string, related?: Record<string, string>) => void;
  onChangeValues: (nextValues: Record<string, string>) => void;
  onSubmitBlockedChange?: (blocked: boolean) => void;
  registerCommitDraft?: (fn: GhostCardDraftCommitHandler) => () => void;
  onAttachFile?: (file: File) => void;
  onEnlarge?: () => void;
  onPreviewImage?: (target: LightboxImageTarget) => void;
}

function CardTextarea({
  expanded = false,
  value,
  maxLength,
  disabled,
  rows,
  ariaLabel,
  onChange,
}: {
  expanded?: boolean;
  value: string;
  maxLength: number;
  disabled: boolean;
  rows: number;
  ariaLabel: string;
  onChange: (value: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    const fit = () => {
      if (!input.clientWidth) return;
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight + 2, expanded ? Infinity : 440)}px`;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (input.clientWidth !== width) {
        width = input.clientWidth;
        fit();
      }
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [value, expanded]);

  return (
    <textarea
      ref={ref}
      aria-label={ariaLabel}
      disabled={disabled}
      value={value}
      maxLength={maxLength}
      rows={rows}
      className="nara-gcard-form-textarea"
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function MailAttachmentChip({
  file,
  deviceId,
  online,
  visible,
  readOnly,
  disabled,
  canInsert,
  onInsert,
  onRemove,
  onPreview,
}: {
  file: MailAttachmentItem;
  deviceId: string;
  online: boolean;
  visible: boolean;
  readOnly: boolean;
  disabled: boolean;
  canInsert: boolean;
  onInsert: () => void;
  onRemove: () => void;
  onPreview: (target: LightboxImageTarget) => void;
}) {
  const { t, locale } = useI18n();
  const chipRef = useRef<HTMLDivElement | null>(null);
  const { resolvedUrl, failed, markLoaded, markFailed } = useRemoteDesktopImage({
    fetchUrl: file.previewUrl ?? null,
    executorId: deviceId,
    executorOnline: online,
    visible,
    enabled: Boolean(file.previewUrl),
    hostRef: chipRef,
  });
  const ext = file.filename.includes('.') ? file.filename.split('.').pop()?.toUpperCase() : '';
  const sizeLabel = file.bytes !== undefined ? formatAttachmentBytes(file.bytes, locale) : '';
  const meta = [ext, sizeLabel].filter(Boolean).join(' · ');
  const canOpenPreview = Boolean(file.previewUrl);

  return (
    <div ref={chipRef} className="nara-gcard-attach-chip">
      <button
        type="button"
        className="nara-gcard-attach-open"
        disabled={!canOpenPreview}
        title={file.filename}
        onClick={() => {
          if (!file.previewUrl) return;
          onPreview({
            url: file.previewUrl,
            previewUrl: resolvedUrl ?? undefined,
            name: file.filename,
            executorId: deviceId,
            executorOnline: online,
          });
        }}
      >
        {resolvedUrl && !failed ? (
          <img
            src={resolvedUrl}
            alt=""
            className="nara-gcard-attach-thumb"
            onLoad={markLoaded}
            onError={markFailed}
          />
        ) : (
          <span className="nara-gcard-attach-glyph" aria-hidden="true">
            <FileGlyph fileName={file.filename} size={16} />
          </span>
        )}
        <span className="nara-gcard-attach-text">
          <span className="nara-gcard-attach-name">{file.filename}</span>
          {meta && <span className="nara-gcard-attach-meta">{meta}</span>}
        </span>
      </button>
      {!readOnly && canInsert && (
        <button
          type="button"
          className="nara-gcard-icon-btn nara-gcard-attach-action"
          disabled={disabled}
          title={t('ghostCard.mailInsertImage')}
          aria-label={t('ghostCard.mailInsertImage')}
          onClick={onInsert}
        >
          <ImagePlus size={13} strokeWidth={1.9} aria-hidden="true" />
        </button>
      )}
      {!readOnly && (
        <button
          type="button"
          className="nara-gcard-icon-btn nara-gcard-attach-action"
          disabled={disabled}
          title={t('ghostCard.mailRemoveAttachment', { name: file.filename })}
          aria-label={t('ghostCard.mailRemoveAttachment', { name: file.filename })}
          onClick={onRemove}
        >
          <X size={13} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function GhostCardForm({
  fields,
  values,
  disabled,
  readOnly = false,
  images,
  deviceId,
  online = true,
  visible = true,
  expanded = false,
  mailUpload = false,
  uploadingAttachment = false,
  uploadError,
  showEnlarge = true,
  onChangeField,
  onChangeValues,
  onSubmitBlockedChange,
  registerCommitDraft,
  onAttachFile,
  onEnlarge,
  onPreviewImage,
}: GhostCardFormProps) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [localLightbox, setLocalLightbox] = useState<LightboxImageTarget | null>(null);
  const hasVisibleBodyHtml = fields.some(
    (candidate) => candidate.kind === 'mail-html' && candidate.name === 'bodyHtml',
  );

  const handlePreviewImage = (target: LightboxImageTarget) => {
    if (onPreviewImage) {
      onPreviewImage(target);
      return;
    }
    setLocalLightbox(target);
  };

  return (
    <div className="nara-gcard-form">
      {fields.map((field) => {
        if (field.kind === 'hidden') return null;

        if (field.kind === 'mail-html') {
          const previewImages = mailPreviewImages(values, images ? [...images] : []);
          return (
            <div key={field.name} className="nara-gcard-form-full">
              <MailHtmlPreview
                value={values[field.name] ?? ''}
                images={previewImages}
                deviceId={deviceId}
                online={online}
                visible={visible}
                disabled={disabled}
                reading={readOnly || expanded}
                showEnlarge={showEnlarge && !expanded}
                onEnlarge={onEnlarge}
                onChange={
                  readOnly
                    ? undefined
                    : (html, text) => {
                        const plain = field.name === 'quoteHtml' ? 'quote' : 'body';
                        onChangeField(
                          field.name,
                          html,
                          plain in values ? { [plain]: text } : undefined,
                        );
                      }
                }
              />
            </div>
          );
        }

        if (field.kind === 'mail-attachments') {
          const files = visibleMailAttachments(values, field.name);
          const canUpload = !readOnly && mailUpload && Boolean(onAttachFile);
          if (files.length === 0 && !canUpload && !uploadError) return null;
          const attachDisabled = disabled || uploadingAttachment || !online;
          return (
            <div key={field.name} className="nara-gcard-form-full nara-gcard-attach-bar">
              <div className="nara-gcard-attach-row">
                {canUpload && (
                  <>
                    <input
                      ref={fileInputRef}
                      type="file"
                      className="nara-sr-only"
                      tabIndex={-1}
                      aria-hidden="true"
                      disabled={attachDisabled}
                      onChange={(event) => {
                        const picked = event.target.files?.[0];
                        event.target.value = '';
                        if (picked) onAttachFile?.(picked);
                      }}
                    />
                    <button
                      type="button"
                      className={`nara-gcard-icon-btn ${uploadingAttachment ? 'is-busy' : ''}`}
                      disabled={attachDisabled}
                      aria-busy={uploadingAttachment || undefined}
                      title={
                        uploadingAttachment
                          ? t('ghostCard.mailAttaching')
                          : t('ghostCard.mailAttach')
                      }
                      aria-label={
                        uploadingAttachment
                          ? t('ghostCard.mailAttaching')
                          : t('ghostCard.mailAttach')
                      }
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Paperclip size={14} strokeWidth={1.85} aria-hidden="true" />
                    </button>
                  </>
                )}
                <div className="nara-gcard-attach-list">
                  {files.map((file) => (
                    <MailAttachmentChip
                      key={file.key}
                      file={file}
                      deviceId={deviceId}
                      online={online}
                      visible={visible}
                      readOnly={readOnly}
                      disabled={disabled || uploadingAttachment}
                      canInsert={hasVisibleBodyHtml && canInsertMailImage(values, file)}
                      onInsert={() => {
                        const next = insertMailImage(values, field.name, file.key);
                        if (next !== values) onChangeValues(next);
                      }}
                      onRemove={() => {
                        const next = removeMailAttachment(values, field.name, file.key);
                        onChangeValues(next);
                      }}
                      onPreview={handlePreviewImage}
                    />
                  ))}
                </div>
              </div>
              {uploadError && (
                <div className="nara-gcard-attach-error" role="alert">
                  {uploadError}
                </div>
              )}
            </div>
          );
        }

        if (field.kind === 'recipients') {
          const group = fields.filter(
            (candidate) =>
              candidate.kind === 'recipients' &&
              (!readOnly || Boolean(values[candidate.name]?.trim())),
          );
          if (group[0] !== field) return null;
          return (
            <GhostCardRecipients
              key={field.name}
              fields={group.map((entry) => ({ ...entry, value: values[entry.name] ?? '' }))}
              disabled={disabled || readOnly}
              readOnly={readOnly}
              defaultExpanded={group.length === 1 && !readOnly}
              onOverflowChange={onSubmitBlockedChange}
              registerCommitDraft={registerCommitDraft}
              onChange={(name, value) => onChangeField(name, value)}
            />
          );
        }

        const fieldValue = values[field.name] ?? '';
        const maxLength = ghostCardFieldMaxValue(field.name);
        const control = readOnly ? (
          <div className="nara-gcard-form-static">{fieldValue}</div>
        ) : field.multiline ? (
          <CardTextarea
            expanded={expanded}
            ariaLabel={field.label}
            disabled={disabled}
            value={fieldValue}
            maxLength={maxLength}
            rows={field.collapsed ? 4 : 3}
            onChange={(value) => onChangeField(field.name, value)}
          />
        ) : (
          <input
            type="text"
            aria-label={field.label}
            disabled={disabled}
            value={fieldValue}
            maxLength={maxLength}
            className="nara-gcard-form-input"
            onChange={(event) => onChangeField(field.name, event.target.value)}
          />
        );

        if (field.collapsed) {
          return (
            <details key={field.name} className="nara-gcard-form-details">
              <summary className="nara-gcard-form-details-summary">{field.label}</summary>
              <div className="nara-gcard-form-details-body">{control}</div>
            </details>
          );
        }

        return (
          <div
            key={field.name}
            className={`nara-gcard-form-field ${field.row ? 'is-row-item' : 'is-full'} ${
              field.multiline ? 'is-multiline' : 'is-inline'
            }`}
          >
            {(!field.multiline || field.name !== 'body') && (
              <span aria-hidden="true" className="nara-gcard-form-label">
                {field.label}
              </span>
            )}
            <div className="nara-gcard-form-control">
              {field.name === 'body' && showEnlarge && onEnlarge && !expanded && (
                <div className="nara-gcard-form-body-actions">
                  <button
                    type="button"
                    className="nara-gcard-icon-btn"
                    title={t('ghostCard.mailEnlarge')}
                    aria-label={t('ghostCard.mailEnlarge')}
                    onClick={onEnlarge}
                  >
                    <Maximize2 size={13} strokeWidth={1.85} aria-hidden="true" />
                  </button>
                </div>
              )}
              {control}
            </div>
          </div>
        );
      })}
      {localLightbox && (
        <ImageLightbox target={localLightbox} onClose={() => setLocalLightbox(null)} />
      )}
    </div>
  );
}

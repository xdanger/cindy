import { Mail, Maximize2 } from 'lucide-react';
import {
  mailCardStatus,
  mailSendRemainingFraction,
  type GhostCardFormField,
  type MailCardData,
} from '@cindy/maker-shared/ghost-card-form';
import { useI18n } from '../../i18n';
import type { LightboxImageTarget } from '../ComposerAttachments';
import { GhostCardForm } from './GhostCardForm';
import type { GhostCardDraftCommitHandler } from './GhostCardRecipients';
import { GhostMailHistory } from './GhostMailHistory';

export interface MailCardViewProps {
  mail: MailCardData | null;
  legacyMail?: boolean;
  fields: readonly GhostCardFormField[];
  values: Record<string, string>;
  countdownNow: number;
  deviceId: string;
  online: boolean;
  visible: boolean;
  busy: boolean;
  submitBlocked?: boolean;
  formChangePending?: boolean;
  formSyncError?: boolean;
  expanded?: boolean;
  mailUpload?: boolean;
  uploadingAttachment?: boolean;
  uploadError?: string;
  onChangeField: (name: string, value: string, related?: Record<string, string>) => void;
  onChangeValues: (nextValues: Record<string, string>) => void;
  onSubmitBlockedChange?: (blocked: boolean) => void;
  registerCommitDraft?: (fn: GhostCardDraftCommitHandler) => () => void;
  onAttachFile?: (file: File) => void;
  onEnlarge?: () => void;
  onPreviewImage?: (target: LightboxImageTarget) => void;
}

function mailStateTone(state: MailCardData['state']): string {
  switch (state) {
    case 'sent':
      return 'is-tone-good';
    case 'error':
    case 'unconfirmed':
      return 'is-tone-bad';
    case 'syncing':
    case 'sending':
    case 'deleting':
      return 'is-tone-running';
    default:
      return 'is-tone-muted';
  }
}

export function MailCardView({
  mail,
  legacyMail = false,
  fields,
  values,
  countdownNow,
  deviceId,
  online,
  visible,
  busy,
  submitBlocked = false,
  formChangePending = false,
  formSyncError = false,
  expanded = false,
  mailUpload = false,
  uploadingAttachment = false,
  uploadError,
  onChangeField,
  onChangeValues,
  onSubmitBlockedChange,
  registerCommitDraft,
  onAttachFile,
  onEnlarge,
  onPreviewImage,
}: MailCardViewProps) {
  const { t } = useI18n();
  const isHistory = Boolean(legacyMail || mail?.supersededBy);

  if (isHistory) {
    return (
      <GhostMailHistory
        fields={fields.length > 0 ? fields : (mail?.fields ?? [])}
        images={mail?.images}
        legacy={legacyMail}
        deviceId={deviceId}
        online={online}
        visible={visible}
      />
    );
  }

  if (!mail) return null;

  if (mail.state === 'deleted') {
    const subject = mail.fields.find((field) => field.name === 'subject')?.value?.trim();
    return (
      <div className="nara-gcard-mail-deleted" role="status" aria-live="polite">
        <Mail size={14} strokeWidth={1.85} aria-hidden="true" />
        <span className="nara-gcard-mail-deleted-status">{mailCardStatus(mail, countdownNow)}</span>
        {subject && <span className="nara-gcard-mail-deleted-subject">· {subject}</span>}
      </div>
    );
  }

  const effectiveFields = fields.length > 0 ? fields : mail.fields;
  const readOnly = mail.state === 'sent';
  const lockedForEdit =
    readOnly ||
    mail.state === 'sending' ||
    mail.state === 'unconfirmed' ||
    mail.state === 'deleting';
  const formDisabled = busy || uploadingAttachment || !online || lockedForEdit;
  const showLocalSaving = !lockedForEdit && !mail.pendingSend && formChangePending;
  const showLocalSyncError =
    !lockedForEdit && !mail.pendingSend && !formChangePending && formSyncError;
  const statusText = showLocalSaving
    ? t('ghostCard.formSaving')
    : showLocalSyncError
      ? t('ghostCard.formSyncFailed')
      : mailCardStatus(mail, countdownNow);
  const statusTone = showLocalSaving
    ? 'is-tone-running'
    : showLocalSyncError
      ? 'is-tone-bad'
      : mailStateTone(mail.state);
  const remainingFraction = mail.pendingSend
    ? mailSendRemainingFraction(mail, countdownNow)
    : 0;
  const hasAttachmentsField = effectiveFields.some((field) => field.kind === 'mail-attachments');
  const isActiveTransition =
    showLocalSaving ||
    (!showLocalSyncError &&
      (mail.state === 'syncing' || mail.state === 'sending' || mail.state === 'deleting'));

  return (
    <div className={`nara-gcard-mail ${expanded ? 'is-expanded' : ''}`} data-mail-state={mail.state}>
      <div className="nara-gcard-mail-header">
        <div className="nara-gcard-mail-header-main">
          <span className="nara-gcard-head-glyph" aria-hidden="true">
            <Mail size={15} strokeWidth={1.85} />
          </span>
          <div className="nara-gcard-mail-from">
            <span className="nara-gcard-mail-meta-key">{mail.fromLabel}</span>
            <span className="nara-gcard-mail-meta-val">{mail.from}</span>
          </div>
        </div>
        <div className="nara-gcard-mail-header-end">
          {statusText && !mail.pendingSend && (
            <span
              className={`nara-gcard-mail-state-pill ${statusTone}`}
              role="status"
              aria-live="polite"
            >
              {isActiveTransition && (
                <span className="nara-gcard-breathe-dot is-tone-running" aria-hidden="true" />
              )}
              <span>{statusText}</span>
            </span>
          )}
          {!expanded && onEnlarge && (
            <button
              type="button"
              className="nara-gcard-icon-btn"
              disabled={busy || uploadingAttachment || submitBlocked}
              title={t('ghostCard.mailEnlarge')}
              aria-label={t('ghostCard.mailEnlarge')}
              onClick={onEnlarge}
            >
              <Maximize2 size={13} strokeWidth={1.85} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <GhostCardForm
        fields={effectiveFields}
        values={values}
        disabled={formDisabled}
        readOnly={readOnly}
        images={mail.images}
        deviceId={deviceId}
        online={online}
        visible={visible}
        expanded={expanded}
        mailUpload={mailUpload && !lockedForEdit}
        uploadingAttachment={uploadingAttachment}
        uploadError={uploadError}
        showEnlarge={false}
        onChangeField={onChangeField}
        onChangeValues={onChangeValues}
        onSubmitBlockedChange={onSubmitBlockedChange}
        registerCommitDraft={registerCommitDraft}
        onAttachFile={onAttachFile}
        onPreviewImage={onPreviewImage}
      />

      {mail.attachments.length > 0 && !hasAttachmentsField && (
        <div className="nara-gcard-mail-legacy-attach">
          {mail.attachments.join(' · ')}
        </div>
      )}

      {mail.pendingSend && (
        <div className="nara-gcard-mail-countdown" role="status" aria-live="polite">
          <div className="nara-gcard-mail-countdown-track" aria-hidden="true">
            <span
              className="nara-gcard-mail-countdown-fill"
              style={{ width: `${Math.round((1 - remainingFraction) * 100)}%` }}
            />
          </div>
          <span className="nara-gcard-mail-status">{statusText}</span>
        </div>
      )}
    </div>
  );
}

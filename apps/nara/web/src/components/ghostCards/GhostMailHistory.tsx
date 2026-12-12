import { useState } from 'react';
import {
  mailPreviewImages,
  visibleMailAttachments,
  type GhostCardFormField,
} from '@cindy/maker-shared/ghost-card-form';
import { useI18n } from '../../i18n';
import { MailHtmlPreview } from './MailHtmlPreview';

export function GhostMailHistory({
  fields,
  images,
  legacy = false,
  deviceId,
  online = true,
  visible = true,
}: {
  fields: readonly GhostCardFormField[];
  images?: readonly { cid: string; url: string }[];
  legacy?: boolean;
  deviceId?: string;
  online?: boolean;
  visible?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const values = Object.fromEntries(fields.map((field) => [field.name, field.value]));
  const subject = fields.find((field) => field.name === 'subject')?.value?.trim();
  const visibleFields = fields.filter(
    (field) =>
      Boolean(field.value) &&
      field.kind !== 'hidden' &&
      (field.kind !== 'mail-attachments' || visibleMailAttachments(values, field.name).length > 0),
  );

  return (
    <details
      className="nara-gcard-mail-history"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="nara-gcard-mail-history-summary">
        <span>{t(legacy ? 'ghostCard.mailLegacy' : 'ghostCard.mailUpdated')}</span>
        {subject && <span className="nara-gcard-mail-history-subject">· {subject}</span>}
      </summary>
      {open && (
        <dl className="nara-gcard-mail-history-body">
          {visibleFields.map((field) => (
            <div key={field.name} className="nara-gcard-mail-history-item">
              <dt className="nara-gcard-form-label">{field.label}</dt>
              <dd className="nara-gcard-mail-history-val">
                {field.kind === 'mail-html' ? (
                  <MailHtmlPreview
                    value={field.value}
                    images={mailPreviewImages(values, images ? [...images] : [])}
                    deviceId={deviceId}
                    online={online}
                    visible={visible && open}
                    reading
                    showEnlarge={false}
                  />
                ) : field.kind === 'mail-attachments' ? (
                  visibleMailAttachments(values, field.name)
                    .map((item) => item.filename)
                    .join(' · ')
                ) : (
                  field.value
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </details>
  );
}

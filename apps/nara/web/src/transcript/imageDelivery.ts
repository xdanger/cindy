import { readFailedImageDelivery } from '@cindy/maker-shared/tool-process-media';
import { asRecord } from '../record';

export function failedImageDeliveryId(raw: unknown): string | null {
  if (typeof raw === 'string') return readFailedImageDelivery(raw);
  if (Array.isArray(raw)) {
    for (const part of raw) {
      const id = failedImageDeliveryId(part);
      if (id) return id;
    }
    return null;
  }
  const rec = asRecord(raw);
  if (!rec) return null;
  if ('native_image_delivery' in rec) return readFailedImageDelivery(JSON.stringify(rec));
  return failedImageDeliveryId(rec.content ?? rec.text);
}

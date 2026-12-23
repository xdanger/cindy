import { describe, expect, it } from 'vitest';
import { failedImageDeliveryId } from './imageDelivery';

const id = 'ab'.repeat(32);
const result = (state: string) => ({ kind: 'generation', text: 'x', native_image_delivery: { state, id } });

describe('failed image delivery', () => {
  it('finds the id in every shape a tool result arrives in', () => {
    const json = JSON.stringify(result('failed'));
    for (const raw of [json, result('failed'), { type: 'tool_result', content: json }, { content: [{ type: 'text', text: json }] }]) {
      expect(failedImageDeliveryId(raw)).toBe(id);
    }
  });

  it('stays quiet for delivered images and ordinary results', () => {
    expect(failedImageDeliveryId(result('delivered'))).toBeNull();
    expect(failedImageDeliveryId('ok')).toBeNull();
    expect(failedImageDeliveryId(null)).toBeNull();
  });
});

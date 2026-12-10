// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useIdempotentSend, type IdempotentSendController } from './useIdempotentSend';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useIdempotentSend', () => {
  let host: HTMLDivElement;
  let root: Root;
  let controller: IdempotentSendController;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function mount(onInvalidate: () => void, generateId: () => string) {
    function Harness() {
      controller = useIdempotentSend(onInvalidate, generateId);
      return null;
    }
    act(() => root.render(<Harness />));
  }

  it('reuses the pending client id across retries until cleared or invalidated', () => {
    let seq = 0;
    const onInvalidate = vi.fn();
    mount(onInvalidate, () => `id-${++seq}`);

    expect(controller.acquire()).toBe('id-1');
    expect(controller.acquire()).toBe('id-1');

    controller.invalidate();
    expect(onInvalidate).toHaveBeenCalledTimes(1);
    expect(controller.clientIdRef.current).toBeNull();

    controller.invalidate();
    expect(onInvalidate).toHaveBeenCalledTimes(1);

    expect(controller.acquire()).toBe('id-2');
    controller.clear();
    expect(onInvalidate).toHaveBeenCalledTimes(1);
    expect(controller.acquire()).toBe('id-3');
  });

  it('only clears or invalidates when client id matches for guarded helpers', () => {
    let seq = 0;
    const onInvalidate = vi.fn();
    mount(onInvalidate, () => `id-${++seq}`);

    const first = controller.acquire();
    controller.clearIfMatches('other');
    controller.invalidateIfMatches('other');
    expect(controller.clientIdRef.current).toBe(first);
    expect(onInvalidate).not.toHaveBeenCalled();

    controller.invalidateIfMatches(first);
    expect(controller.clientIdRef.current).toBeNull();
    expect(onInvalidate).toHaveBeenCalledTimes(1);

    const second = controller.acquire();
    controller.clearIfMatches(second);
    expect(controller.clientIdRef.current).toBeNull();
    expect(onInvalidate).toHaveBeenCalledTimes(1);
  });
});

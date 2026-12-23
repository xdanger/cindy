// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Reveal } from './Reveal';

describe('Reveal', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  const show = (open: boolean) =>
    act(() => root.render(<Reveal open={open}>details</Reveal>));

  it('renders nothing while closed and opens to its content', () => {
    show(false);
    expect(host.textContent).toBe('');
    show(true);
    expect(host.querySelector('.nara-reveal')?.classList.contains('is-open')).toBe(true);
  });

  it('keeps the content, unreachable, until the closing motion ends', () => {
    show(true);
    show(false);
    expect(host.textContent).toBe('details');
    expect(host.querySelector('.nara-reveal')?.hasAttribute('inert')).toBe(true);
    act(() => vi.runAllTimers());
    expect(host.textContent).toBe('');
  });

  it('stays open when reopened during the closing motion', () => {
    show(true);
    show(false);
    show(true);
    act(() => vi.runAllTimers());
    expect(host.textContent).toBe('details');
    expect(host.querySelector('.nara-reveal')?.classList.contains('is-settled')).toBe(true);
  });
});

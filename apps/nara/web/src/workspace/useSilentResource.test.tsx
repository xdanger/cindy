// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearResourceCache, useSilentResource } from './useSilentResource';

let root: Root;
let host: HTMLDivElement;

function Probe({ id, load, running = false }: { id: string; load: () => Promise<string>; running?: boolean }) {
  const { data, error } = useSilentResource({ key: id, load, running });
  return <p>{error ? `failed:${data ?? ''}` : (data ?? 'loading')}</p>;
}

beforeEach(() => {
  clearResourceCache();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = (id: string, load: () => Promise<string>, running = false) =>
  act(async () => root.render(<Probe id={id} load={load} running={running} />));

it('refreshes when a turn ends and keeps the old content meanwhile', async () => {
  const load = vi.fn().mockResolvedValueOnce('first');
  await show('a', load, true);
  expect(host.textContent).toBe('first');
  let finish!: (value: string) => void;
  load.mockReturnValueOnce(new Promise<string>((resolve) => (finish = resolve)));
  await show('a', load, false);
  expect(load).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe('first');
  await act(async () => finish('second'));
  expect(host.textContent).toBe('second');
});

it('drops a late reply for something no longer shown', async () => {
  let finish!: (value: string) => void;
  await show('a', () => new Promise<string>((resolve) => (finish = resolve)));
  await show('b', async () => 'b content');
  await act(async () => finish('a content'));
  expect(host.textContent).toBe('b content');
});

it('keeps known content when a refresh fails', async () => {
  const load = vi.fn().mockResolvedValueOnce('known').mockRejectedValueOnce(new Error('offline'));
  await show('a', load, true);
  await show('a', load, false);
  expect(host.textContent).toBe('failed:known');
});

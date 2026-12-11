// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import { I18nProvider, LOCALE_STORAGE_KEY } from '../i18n';
import { en } from '../i18n/en';
import { TranscriptItemRow } from './thread/TranscriptItemRow';

describe('TranscriptItemRow error rows', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function renderError(text: string, reason?: string) {
    act(() => {
      root.render(
        <I18nProvider>
          <TranscriptItemRow
            item={{ kind: 'error', key: 'e1', text, ...(reason ? { reason } : {}) }}
            executorId="dev-1"
            executorOnline
            workingDir="/work"
            visible
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
  }

  it('replaces the host refusal for a buddy without a model with localized guidance', () => {
    renderError('[IPC_ERROR] [PRECONDITION_FAILED] 请先选择已开启的伙伴模型');
    expect(host.textContent).toBe(en['thread.companionModelRequired']);
  });

  it('keeps other errors verbatim', () => {
    renderError('[PRECONDITION_FAILED] working_dir is missing');
    expect(host.textContent).toBe('[PRECONDITION_FAILED] working_dir is missing');
  });

  it('localizes structured reasons and updates when reason changes on equal text', () => {
    renderError('Session closed before the current turn delivered a terminal event', 'session_closed_mid_turn');
    expect(host.textContent).toBe(en['thread.error.sessionClosedMidTurn']);
    renderError('Session closed before the current turn delivered a terminal event', 'orca_worker_archived_mid_turn');
    expect(host.textContent).toBe(en['thread.error.orcaWorkerArchivedMidTurn']);
  });

  it('localizes coded agent errors in transcript rows', () => {
    renderError('[MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN] unknown window');
    expect(host.textContent).toBe(en['thread.error.modelWindowTargetContextUnknown']);
  });
});

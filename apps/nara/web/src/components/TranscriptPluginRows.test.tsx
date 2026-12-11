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
import type { TranscriptItem } from '../transcriptModel';
import { TranscriptItemRow } from './thread/TranscriptItemRow';

describe('TranscriptItemRow plugin rows', () => {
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

  function render(item: TranscriptItem, showActionBar = false) {
    act(() => {
      root.render(
        <I18nProvider>
          <TranscriptItemRow
            item={item}
            executorId="dev-1"
            executorOnline
            workingDir="/work"
            visible
            showActionBar={showActionBar}
            onPreviewImage={() => {}}
          />
        </I18nProvider>,
      );
    });
  }

  it('shows a plugin app with its source warning, text and the computer hint', () => {
    render({
      kind: 'mcp_app',
      key: 'app',
      app: { title: 'Weather', text: 'Weather: sunny', plugin: { name: 'Weather', source: { kind: 'third-party' } } },
    });
    expect(host.querySelector('.nara-mcp-app-name')?.textContent).toBe('Weather');
    expect(host.querySelector('.nara-mcp-app-source.is-warning')?.textContent).toBe(
      en['thread.mcpApp.source.third-party'],
    );
    expect(host.querySelector('.nara-mcp-app-text')?.textContent).toBe('Weather: sunny');
    expect(host.querySelector('.nara-mcp-app-hint')?.textContent).toBe(en['thread.mcpApp.openOnComputer']);
    expect(host.querySelector('iframe')).toBeNull();
  });

  it('names a custom MCP app quietly and never shows a trusted source', () => {
    render({ kind: 'mcp_app', key: 'custom', app: { title: 'Kanban', text: '', customMcp: { name: 'Kanban' } } });
    expect(host.querySelector('.nara-mcp-app-name')?.textContent).toBe('Kanban');
    expect(host.querySelector('.nara-mcp-app-source')?.textContent).toBe(en['thread.mcpApp.customMcp']);
    expect(host.querySelector('.nara-mcp-app-source.is-warning')).toBeNull();
    expect(host.querySelector('.nara-mcp-app-text')).toBeNull();

    render({
      kind: 'mcp_app',
      key: 'official',
      app: { title: 'GitHub', text: 'PR #1', plugin: { name: 'GitHub', source: { kind: 'official' } } },
    });
    expect(host.querySelector('.nara-mcp-app-source')).toBeNull();

    render({ kind: 'mcp_app', key: 'blank', app: { title: '', text: 'x' } });
    expect(host.querySelector('.nara-mcp-app-name')?.textContent).toBe(en['thread.mcpApp.name']);
  });

  it('labels a failed attempt and keeps its text', () => {
    render({ kind: 'assistant', key: 'f1', text: 'Half an answer', failedAttempt: true });
    expect(host.querySelector('.nara-msg-failed-attempt')?.textContent).toBe(en['thread.activity.verb.failedAttempt']);
    expect(host.textContent).toContain('Half an answer');

    render({ kind: 'assistant', key: 'a1', text: 'Answer' });
    expect(host.querySelector('.nara-msg-failed-attempt')).toBeNull();
  });
});

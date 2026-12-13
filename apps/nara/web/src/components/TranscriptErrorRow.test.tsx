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

import {
  ACP_MODEL_NOT_OFFERED_MESSAGE,
  formatUnavailableModelGroup,
} from '@cindy/maker-shared/error-redaction';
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

  function renderError(
    text: string,
    reason?: string,
    opts?: { onChooseAnotherModel?: () => void; switchingModel?: boolean },
  ) {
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
            onChooseAnotherModel={opts?.onChooseAnotherModel}
            switchingModel={opts?.switchingModel}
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

  it('localizes ACP model-not-offered and route-unavailable reserve errors in transcript rows', () => {
    renderError(`LAZY_CREATE_FAILED: ${ACP_MODEL_NOT_OFFERED_MESSAGE}`);
    expect(host.textContent).toBe(en['thread.error.acpModelNotOffered']);

    renderError(`[MODEL_SELECTION_UNAVAILABLE] ${formatUnavailableModelGroup('Daily', ['belowReserve'])}`);
    expect(host.textContent).toBe(
      `“Daily” has no source this task can use right now. The model was not changed. ${en['thread.error.routeWhyBelowReserve']}`,
    );
  });

  it('offers Choose another model on persisted turn-policy-unsupported rows only when callback is provided', () => {
    const onChoose = vi.fn();
    renderError('raw engine error', 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask');
    expect(host.textContent).toBe(en['thread.error.turnPolicyUnsupported']);
    expect(host.querySelector('.nara-input-error-pill')).toBeNull();

    renderError('raw engine error', 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask', {
      onChooseAnotherModel: onChoose,
    });
    const pill = host.querySelector<HTMLButtonElement>('.nara-input-error-pill');
    expect(pill?.textContent).toContain(en['thread.chooseAnotherModel']);
    expect(pill?.disabled).toBe(false);
    act(() => {
      pill!.click();
    });
    expect(onChoose).toHaveBeenCalledOnce();

    renderError('raw engine error', 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:ask', {
      onChooseAnotherModel: onChoose,
      switchingModel: true,
    });
    const busyPill = host.querySelector<HTMLButtonElement>('.nara-input-error-pill');
    expect(busyPill?.disabled).toBe(true);
    expect(busyPill?.classList.contains('is-busy')).toBe(true);

    renderError('mode error', 'TURN_PERMISSION_POLICY_UNSUPPORTED:mode:bypassPermissions', {
      onChooseAnotherModel: onChoose,
    });
    expect(host.textContent).toBe('mode error');
    expect(host.querySelector('.nara-input-error-pill')).toBeNull();
  });
});

// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'matchMedia', {
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
    configurable: true,
  });
});

import { I18nProvider } from '../i18n';
import { en } from '../i18n/en';
import {
  INITIAL_SYNC_DIAGNOSTICS,
  pushSyncRun,
  type SyncRunRecord,
} from '../syncDiagnostics';
import type { ControllerStatus } from '../types';
import { StatusView } from './StatusView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('nara:locale', 'en');
  if (typeof HTMLElement.prototype.scrollTo !== 'function') {
    HTMLElement.prototype.scrollTo = () => undefined;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function renderStatusView(
  controller: ControllerStatus,
  onRejoinDevice = vi.fn(),
  diag = INITIAL_SYNC_DIAGNOSTICS,
): void {
  act(() => {
    root.render(
      <I18nProvider>
        <StatusView
          tab="devices"
          onTabChange={vi.fn()}
          runners={[]}
          controller={controller}
          credentialStorageMode="browser"
          logs={[]}
          diag={diag}
          onRenameRunner={vi.fn(async () => undefined)}
          onDeleteRunner={vi.fn(async () => undefined)}
          onRejoinDevice={onRejoinDevice}
          onForceSync={vi.fn()}
          onClearSyncDiag={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

describe('StatusView empty device list', () => {
  it.each([
    [null, 'status.devices.loading'],
    ['degraded', 'status.devices.loadFailed'],
    ['ok', 'status.devices.empty'],
  ] as const)('after a %s read says %s', (outcome, key) => {
    const diag = outcome
      ? pushSyncRun(INITIAL_SYNC_DIAGNOSTICS, {
          id: 1,
          target: 'threads',
          reason: 'test',
          startedAt: 1,
          finishedAt: 2,
          outcome,
        } as SyncRunRecord)
      : INITIAL_SYNC_DIAGNOSTICS;
    renderStatusView(
      { status: 'online', primaryEncrypted: true, linkedDeviceIds: [], recentLogs: [] },
      undefined,
      diag,
    );
    expect(container.querySelector('.nara-device-empty')?.textContent).toBe(en[key]);
  });
});

describe('StatusView Agent-Net refusal banner', () => {
  it.each([
    [
      'agent-net-reenrollment-required',
      false,
      en['status.deviceRemoved.reenrollmentNotice'],
    ],
    [
      'agent-net-rejoin-requires-removal',
      false,
      en['status.deviceRemoved.rejoinRequiresRemoval'],
    ],
    [
      'agent-net-rejoin-unavailable',
      false,
      en['status.deviceRemoved.partialNotice'],
    ],
    [
      'agent-net-reenrollment-required',
      true,
      en['status.deviceRemoved.reenrollmentNotice'],
    ],
  ] as const)(
    'renders warn badge, Device Link relay label, concise banner copy, and active Rejoin button for %s (primaryEncrypted=%s)',
    (detail, primaryEncrypted, expectedNotice) => {
      const onRejoin = vi.fn();
      renderStatusView(
        {
          status: 'online',
          primaryEncrypted,
          agentNetActive: false,
          issue: { kind: 'device-removed', detail },
          linkedDeviceIds: [],
          recentLogs: [],
        },
        onRejoin,
      );

      const badges = [...container.querySelectorAll('.nara-badge')];
      const warnBadges = badges.filter((el) => el.classList.contains('warn'));
      expect(warnBadges.length).toBeGreaterThan(0);
      for (const badge of warnBadges) {
        expect(badge.textContent).toContain(en['status.transport.relay']);
        expect(badge.textContent).not.toContain(en['status.transport.deviceRemoved']);
        expect(badge.textContent).not.toContain(en['status.transport.e2ee']);
      }
      expect(badges.some((el) => el.classList.contains('err'))).toBe(false);

      const banner = container.querySelector('.nara-device-removed-banner');
      expect(banner).not.toBeNull();
      expect(banner?.classList.contains('is-warn')).toBe(true);
      expect(banner?.textContent).toContain(expectedNotice);

      const rejoinButton = container.querySelector('.nara-device-removed-btn') as HTMLButtonElement | null;
      expect(rejoinButton).not.toBeNull();
      expect(rejoinButton?.disabled).toBe(false);
      expect(rejoinButton?.textContent).toContain(en['status.deviceRemoved.rejoin']);
      act(() => {
        rejoinButton?.click();
      });
      expect(onRejoin).toHaveBeenCalledOnce();
    },
  );

  it.each(['agent-net-revoked', 'primary-4410', 'missing-from-device-list'] as const)(
    'renders err badge and Device removed label for hard removal detail %s',
    (detail) => {
      const onRejoin = vi.fn();
      renderStatusView(
        {
          status: 'online',
          primaryEncrypted: false,
          agentNetActive: false,
          issue: { kind: 'device-removed', detail },
          linkedDeviceIds: [],
          recentLogs: [],
        },
        onRejoin,
      );

      const badges = [...container.querySelectorAll('.nara-badge')];
      const errBadges = badges.filter((el) => el.classList.contains('err'));
      expect(errBadges.length).toBeGreaterThan(0);
      for (const badge of errBadges) {
        expect(badge.textContent).toContain(en['status.transport.deviceRemoved']);
      }
      expect(badges.some((el) => el.classList.contains('warn'))).toBe(false);

      const banner = container.querySelector('.nara-device-removed-banner');
      expect(banner).not.toBeNull();
      expect(banner?.classList.contains('is-warn')).toBe(false);
      expect(banner?.textContent).toContain(en['status.deviceRemoved.notice']);

      const rejoinButton = container.querySelector('.nara-device-removed-btn') as HTMLButtonElement | null;
      expect(rejoinButton).not.toBeNull();
      expect(rejoinButton?.disabled).toBe(false);
    },
  );
});

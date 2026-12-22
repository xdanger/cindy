// @vitest-environment jsdom
import { act } from 'react';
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

const session = vi.hoisted(() => ({ workerThread: null as unknown }));

vi.mock('../useWorkerThreadSession', async () => {
  const { EMPTY_STREAMING } = await import('../streamingReconcile');
  return {
    useWorkerThreadSession: () => ({
      workerThread: session.workerThread,
      messages: [],
      streaming: EMPTY_STREAMING,
      pendingInteractions: [],
      inTurn: false,
      loadingMessages: false,
    }),
  };
});

import { I18nProvider } from '../i18n';
import { buildRosterWorkerThreads, parseNaraOrcaTeamWorkers } from '../orca';
import type { UnifiedThread } from '../types';
import { OrcaWorkerPane } from './OrcaWorkerPane';

const LEAD: UnifiedThread = {
  id: 'dev-1::lead',
  sessionId: 'lead',
  executorId: 'dev-1',
  executorName: 'Studio',
  executorOnline: true,
  title: 'Ship it',
  preview: null,
  workingDir: null,
  projectDir: null,
  projectName: null,
  agentKind: 'claude-code',
  model: 'opus',
  orcaRole: 'lead',
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: 'none',
  pendingInteractionCount: 0,
  createdAt: 1_000,
  updatedAt: 2_000,
};

const WORKERS = parseNaraOrcaTeamWorkers(
  ['frontend', 'backend'].map((label) => ({
    id: `w-${label}`,
    sessionId: `s-${label}`,
    role: 'reviewer',
    label,
    session: { title: 'Worker · reviewer' },
  })),
);
const TEAM = buildRosterWorkerThreads(LEAD, WORKERS, () => undefined, []);

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('OrcaWorkerPane', () => {
  it.each([false, true])('names the same reviewer in the header and the archive confirmation (mobile: %s)', async (isMobile) => {
    const onArchiveWorker = vi.fn(async () => undefined);
    const { orcaWorkerIdentity: _roster, ...sessionThread } = TEAM[1]!;
    session.workerThread = sessionThread;
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <OrcaWorkerPane
            accountScope="acct"
            leadThread={LEAD}
            worker={WORKERS[1]!}
            workerThread={TEAM[1]!}
            teamThreads={TEAM}
            pending="loading"
            threadById={new Map()}
            runners={[]}
            controllerOnline
            isMobile={isMobile}
            covered={false}
            sendMode="enter"
            shortcuts={{ sendMessage: 'Enter', closeTab: 'Mod+W' }}
            onBackToLead={vi.fn()}
            onOpenEditWorker={vi.fn()}
            onArchiveWorker={onArchiveWorker}
          />
        </I18nProvider>,
      );
    });
    const header = container.querySelector(isMobile ? '.nara-mobile-topbar-title' : '.nara-tab-title');
    expect(header?.textContent).toBe('Review #backend');

    if (!isMobile) {
      act(() => container.querySelector<HTMLButtonElement>('.nara-header-more')!.click());
    }
    const archive = isMobile
      ? container.querySelector<HTMLButtonElement>('button[aria-label="Archive thread"]')!
      : Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
          (item) => item.textContent === 'Archive thread',
        )!;
    await act(async () => archive.click());
    const dialog = document.body.querySelector('.nara-orca-confirm-modal')!;
    expect(dialog.textContent).toContain('Review #backend');
    await act(async () => dialog.querySelector<HTMLButtonElement>('.nara-btn-danger')!.click());
    expect(onArchiveWorker).toHaveBeenCalledWith(LEAD.id, WORKERS[1]);
  });
});

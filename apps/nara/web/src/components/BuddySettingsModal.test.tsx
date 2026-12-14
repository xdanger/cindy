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

vi.mock('../net/buddySettings', async () => {
  const actual = await vi.importActual<typeof import('../net/buddySettings')>('../net/buddySettings');
  return {
    ...actual,
    loadBuddySettings: vi.fn(),
    saveBuddyProfile: vi.fn(),
    saveBuddyModel: vi.fn(),
    saveBuddyMemorySettings: vi.fn(),
    saveBuddyPermissions: vi.fn(),
    listBuddyMemories: vi.fn(),
    readBuddyMemory: vi.fn(),
    updateBuddyMemory: vi.fn(),
    deleteBuddyMemory: vi.fn(),
    runBuddyLifecycle: vi.fn(),
  };
});

vi.mock('../useRunnerModelCatalog', () => ({
  useRunnerModelCatalog: () => ({
    catalog: {
      primaryItems: [],
      otherItems: [],
      allItems: [],
      hasPrimarySplit: false,
      availableAgents: [],
    },
    runnerMeta: null,
    loading: false,
  }),
}));

import { I18nProvider } from '../i18n';
import * as buddySettingsClient from '../net/buddySettings';
import { BuddySettingsError, type BuddySettingsSnapshot } from '../net/buddySettings';
import type { BuddyProfile, RunnerDevice } from '../types';
import { BuddySettingsModal } from './BuddySettingsModal';

const RUNNER: RunnerDevice = {
  deviceId: 'exec-1',
  name: 'MacBook Pro · Studio',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '0.19.4',
  lastSeenAt: 1000,
  transport: 'agent-net',
  path: 'p2p-direct',
  rttMs: 12,
  linked: true,
  isSelf: false,
};

const BUDDY: BuddyProfile = {
  id: 'exec-1::bot-clara',
  botId: 'bot-clara',
  executorId: 'exec-1',
  executorName: 'MacBook Pro · Studio',
  executorOnline: true,
  name: 'Clara',
  description: 'Finance & Ops',
  avatar: 'cindy://avatar/preset/cindy',
  avatarColor: 'teal',
  status: 'active',
  canonicalSessionId: 'sess-clara',
  canonicalThreadId: 'exec-1::sess-clara',
  sessionIds: ['sess-clara'],
  lastActivityAt: 1000,
  running: false,
  needsYou: false,
};

function makeSnapshot(
  overrides: Partial<BuddySettingsSnapshot['profile']> = {},
  capOverrides: Partial<BuddySettingsSnapshot['capabilities']> = {},
): BuddySettingsSnapshot {
  return {
    profile: {
      id: 'bot-clara',
      name: 'Clara',
      description: 'Finance & Ops',
      identitySource: 'Detail-oriented partner',
      userContextSource: 'Monthly closing on 25th',
      avatar: 'cindy://avatar/preset/cindy',
      avatarColor: 'teal',
      status: 'active',
      currentVersion: 2,
      followsDefaultModel: true,
      modelRoute: {
        harness: 'claude',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      },
      memoryEnabled: true,
      permissions: 'ask',
      ...overrides,
    },
    defaultModelRoute: {
      harness: 'claude',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    },
    capabilities: {
      mode: 'structured',
      canEditProfile: true,
      canChooseAvatar: true,
      canEditAvatarPreset: true,
      canEditModel: true,
      canEditMemory: true,
      canManageMemories: true,
      canEditPermissions: true,
      canRestart: true,
      canResume: false,
      canDelete: true,
      canKeepLocalProjectOnDelete: true,
      ops: new Set([
        'profile.get',
        'profile.update',
        'profile.chooseAvatar',
        'memory.list',
        'memory.read',
        'memory.update',
        'memory.delete',
        'lifecycle.run',
      ]),
      ...capOverrides,
    },
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('BuddySettingsModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    HTMLElement.prototype.scrollTo = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('shows offline state without calling remote settings when the buddy computer is offline', () => {
    act(() => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={{ ...BUDDY, executorOnline: false }}
            buddyId={BUDDY.id}
            section="profile"
            runners={[{ ...RUNNER, online: false }]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Computer is offline');
    expect(buddySettingsClient.loadBuddySettings).not.toHaveBeenCalled();
  });

  it.each([
    ['settings cannot be read', () => Promise.reject(new BuddySettingsError('UNSUPPORTED_CAPABILITY', 'raw'))],
    ['nothing can be edited', () => Promise.resolve(makeSnapshot({}, { mode: 'unsupported' }))],
  ])('names the computer to update when %s', async (_case, load) => {
    vi.mocked(buddySettingsClient.loadBuddySettings).mockImplementation(load);
    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="profile"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('.nara-buddy-settings-state-title')!.textContent).toBe(
      'Update Cindy on MacBook Pro · Studio to manage buddy settings.',
    );
  });

  it('edits and saves buddy profile fields and preset avatar', async () => {
    const initial = makeSnapshot();
    const updated = makeSnapshot({ name: 'Clara Ops', avatar: 'cindy://avatar/preset/dash' });
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(initial);
    vi.mocked(buddySettingsClient.saveBuddyProfile).mockResolvedValue(updated);
    const onBuddyUpdated = vi.fn();
    const onToast = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="profile"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={onBuddyUpdated}
            onBuddyDeleted={vi.fn()}
            onToast={onToast}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const nameInput = container.querySelector<HTMLInputElement>('input.nara-buddy-input')!;
    const dashPreset = container.querySelector<HTMLButtonElement>('button[aria-label="dash"]')!;
    const saveBtn = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    expect(saveBtn.disabled).toBe(true);

    act(() => {
      setInputValue(nameInput, 'Clara Ops');
      dashPreset.click();
    });
    expect(saveBtn.disabled).toBe(false);

    await act(async () => {
      saveBtn.click();
    });

    expect(buddySettingsClient.saveBuddyProfile).toHaveBeenCalledWith(
      'exec-1',
      'bot-clara',
      { name: 'Clara Ops', avatar: 'cindy://avatar/preset/dash' },
      initial,
      'en',
    );
    expect(onBuddyUpdated).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith('Buddy settings saved');
  });

  it('requires inline confirmation before applying Full access permissions', async () => {
    const initial = makeSnapshot({ permissions: 'ask' });
    const updated = makeSnapshot({ permissions: 'trusted' });
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(initial);
    vi.mocked(buddySettingsClient.saveBuddyPermissions).mockResolvedValue(updated);

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="permissions"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const radios = container.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    expect(radios).toHaveLength(3);

    act(() => {
      radios[2]?.click();
    });
    const saveBtn = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    act(() => {
      saveBtn.click();
    });

    expect(buddySettingsClient.saveBuddyPermissions).not.toHaveBeenCalled();
    const confirmBtn = container.querySelector<HTMLButtonElement>('.nara-btn-danger')!;
    expect(confirmBtn.textContent).toContain('Enable full access');

    await act(async () => {
      confirmBtn.click();
    });
    expect(buddySettingsClient.saveBuddyPermissions).toHaveBeenCalledWith(
      'exec-1',
      'bot-clara',
      'trusted',
      initial,
      'en',
    );
  });

  it('lists, edits, and deletes saved memories in the Memory section', async () => {
    const initial = makeSnapshot();
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(initial);
    vi.mocked(buddySettingsClient.listBuddyMemories).mockResolvedValue([
      {
        filename: 'user_stack.md',
        type: 'user',
        title: 'Stack preference',
        preview: 'TypeScript and React',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
    ]);
    vi.mocked(buddySettingsClient.readBuddyMemory).mockResolvedValue({
      filename: 'user_stack.md',
      type: 'user',
      title: 'Stack preference',
      body: 'TypeScript and React',
      updatedAt: '2026-12-10T00:00:00.000Z',
    });
    vi.mocked(buddySettingsClient.deleteBuddyMemory).mockResolvedValue(undefined);

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="memory"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const row = container.querySelector<HTMLButtonElement>('.nara-buddy-memory-row')!;
    expect(row.textContent).toContain('Stack preference');

    await act(async () => {
      row.click();
    });
    expect(container.querySelector<HTMLInputElement>('input.nara-buddy-input')?.value).toBe(
      'Stack preference',
    );

    const deleteTrigger = container.querySelector<HTMLButtonElement>('.nara-buddy-settings-inline-btn.is-danger')!;
    act(() => {
      deleteTrigger.click();
    });
    const confirmDelete = container.querySelector<HTMLButtonElement>('.nara-btn-danger')!;
    await act(async () => {
      confirmDelete.click();
    });

    expect(buddySettingsClient.deleteBuddyMemory).toHaveBeenCalledWith(
      'exec-1',
      'bot-clara',
      {
        filename: 'user_stack.md',
        expectedUpdatedAt: '2026-12-10T00:00:00.000Z',
        resourceId: undefined,
        removeActionId: undefined,
      },
      initial,
      'en',
    );
    expect(container.querySelectorAll('.nara-buddy-memory-row')).toHaveLength(0);
  });

  it('deletes a buddy through confirmation with clean purge by default and optional keepLocalProject', async () => {
    const initial = makeSnapshot();
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(initial);
    vi.mocked(buddySettingsClient.runBuddyLifecycle).mockResolvedValue({
      status: 'deleted',
      warnings: [],
    });
    const onBuddyDeleted = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="lifecycle"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={onBuddyDeleted}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('input[type="text"]')).toBeNull();
    const keepCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(keepCheckbox).not.toBeNull();
    expect(keepCheckbox.checked).toBe(false);
    expect(container.textContent).toContain('clears its local folder, automations, chat history, and worktrees');

    const deleteTrigger = container.querySelector<HTMLButtonElement>('.nara-btn-danger')!;
    expect(deleteTrigger.disabled).toBe(false);
    act(() => {
      deleteTrigger.click();
    });

    expect(buddySettingsClient.runBuddyLifecycle).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Delete “Clara”?');

    const confirmBtn = container.querySelector<HTMLButtonElement>('.nara-btn-danger')!;
    expect(confirmBtn.textContent).toContain('Delete permanently');
    await act(async () => {
      confirmBtn.click();
    });

    expect(buddySettingsClient.runBuddyLifecycle).toHaveBeenCalledWith(
      'exec-1',
      'bot-clara',
      { action: 'delete', keepLocalProject: false },
      initial,
      'en',
    );
    expect(onBuddyDeleted).toHaveBeenCalledWith('exec-1::bot-clara', 'exec-1', 'bot-clara');
  });

  it('updates delete copy and sends keepLocalProject true when the checkbox is checked', async () => {
    const initial = makeSnapshot();
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(initial);
    vi.mocked(buddySettingsClient.runBuddyLifecycle).mockResolvedValue({
      status: 'deleted',
      warnings: [],
    });
    const onBuddyDeleted = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="lifecycle"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={onBuddyDeleted}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const keepCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => {
      keepCheckbox.click();
    });
    expect(keepCheckbox.checked).toBe(true);
    expect(container.textContent).toContain('keeping its local folder, files, and automations as a regular project');

    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-btn-danger')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-btn-danger')!.click();
    });

    expect(buddySettingsClient.runBuddyLifecycle).toHaveBeenCalledWith(
      'exec-1',
      'bot-clara',
      { action: 'delete', keepLocalProject: true },
      initial,
      'en',
    );
    expect(onBuddyDeleted).toHaveBeenCalledTimes(1);
  });

  it('hides keepLocalProject checkbox on legacy hosts while preserving simplified delete confirmation', async () => {
    const legacySnap = makeSnapshot({}, { canKeepLocalProjectOnDelete: false });
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(legacySnap);
    vi.mocked(buddySettingsClient.runBuddyLifecycle).mockResolvedValue({
      status: 'deleted',
      warnings: [],
    });
    const onBuddyDeleted = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="lifecycle"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={onBuddyDeleted}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('input[type="text"]')).toBeNull();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(container.textContent).toContain('clears its local folder, automations, chat history, and worktrees');

    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-btn-danger')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-btn-danger')!.click();
    });

    expect(buddySettingsClient.runBuddyLifecycle).toHaveBeenCalledWith(
      'exec-1',
      'bot-clara',
      { action: 'delete', keepLocalProject: false },
      legacySnap,
      'en',
    );
    expect(onBuddyDeleted).toHaveBeenCalledTimes(1);
  });

  it('describes legacy resource-only host deletion as keeping task history and worktrees', async () => {
    const legacyResourceSnap = makeSnapshot(
      {},
      { mode: 'resource', canKeepLocalProjectOnDelete: false, ops: new Set() },
    );
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(legacyResourceSnap);

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="lifecycle"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(container.textContent).toContain('Task history and independent worktrees stay.');
    expect(container.textContent).not.toContain('clears its local folder, automations, chat history, and worktrees');
  });

  it('resets delete confirmation on revision conflict and disables delete when offline', async () => {
    const initial = makeSnapshot({ currentVersion: 2 });
    const refreshed = makeSnapshot({ currentVersion: 3, name: 'Clara Renamed' });
    vi.mocked(buddySettingsClient.loadBuddySettings)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(refreshed);
    vi.mocked(buddySettingsClient.runBuddyLifecycle).mockRejectedValueOnce(
      new buddySettingsClient.BuddySettingsError('PRECONDITION_FAILED', 'Buddy settings changed; refresh before retrying'),
    );

    const renderWithOnline = (online: boolean) => (
      <I18nProvider>
        <BuddySettingsModal
          buddy={{ ...BUDDY, executorOnline: online }}
          buddyId={BUDDY.id}
          section="lifecycle"
          runners={[{ ...RUNNER, online }]}
          onSectionChange={vi.fn()}
          onDeviceChange={vi.fn()}
          onBuddyUpdated={vi.fn()}
          onBuddyDeleted={vi.fn()}
          onToast={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    await act(async () => {
      root.render(renderWithOnline(true));
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-btn-danger')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-btn-danger')!.click();
    });

    expect(container.textContent).toContain('Updated with newer changes from another device');
    expect(container.textContent).not.toContain('Delete permanently');

    await act(async () => {
      root.render(renderWithOnline(false));
    });
    expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('.nara-btn-danger')!.disabled).toBe(true);
  });

  it('invalidates open delete confirmation if reconnect refresh loses keepLocalProject support', async () => {
    const initial = makeSnapshot({ currentVersion: 2 }, { canKeepLocalProjectOnDelete: true });
    const downgraded = makeSnapshot({ currentVersion: 2 }, { canKeepLocalProjectOnDelete: false });
    vi.mocked(buddySettingsClient.loadBuddySettings)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(downgraded);

    const renderWithOnline = (online: boolean) => (
      <I18nProvider>
        <BuddySettingsModal
          buddy={{ ...BUDDY, executorOnline: online }}
          buddyId={BUDDY.id}
          section="lifecycle"
          runners={[{ ...RUNNER, online }]}
          onSectionChange={vi.fn()}
          onDeviceChange={vi.fn()}
          onBuddyUpdated={vi.fn()}
          onBuddyDeleted={vi.fn()}
          onToast={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    await act(async () => {
      root.render(renderWithOnline(true));
    });

    const keepCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    act(() => {
      keepCheckbox.click();
    });
    expect(keepCheckbox.checked).toBe(true);

    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-btn-danger')!.click();
    });
    expect(container.textContent).toContain('Delete permanently');

    await act(async () => {
      root.render(renderWithOnline(false));
    });
    await act(async () => {
      root.render(renderWithOnline(true));
    });

    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(container.textContent).not.toContain('Delete permanently');
    expect(buddySettingsClient.runBuddyLifecycle).not.toHaveBeenCalled();
  });

  it('shows device unavailable instead of substituting another computer when explicit device is missing', () => {
    act(() => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={{
              ...BUDDY,
              id: 'buddy:cindy',
              memberKeys: [{ executorId: 'exec-1', botId: 'bot-cindy' }],
            }}
            buddyId="buddy:cindy"
            section="profile"
            deviceId="exec-missing"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain(
      'This buddy is no longer available on the selected computer',
    );
    expect(buddySettingsClient.loadBuddySettings).not.toHaveBeenCalled();
  });

  it('uses a single-grapheme initial for Use initial and preserves unsaved profile edits across memory save', async () => {
    const initial = makeSnapshot();
    const afterMemory = makeSnapshot({ memoryEnabled: false, currentVersion: 3 });
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(initial);
    vi.mocked(buddySettingsClient.listBuddyMemories).mockResolvedValue([]);
    vi.mocked(buddySettingsClient.saveBuddyMemorySettings).mockResolvedValue(afterMemory);

    let activeSection: 'profile' | 'memory' = 'profile';
    const renderModal = () => (
      <I18nProvider>
        <BuddySettingsModal
          buddy={BUDDY}
          buddyId={BUDDY.id}
          section={activeSection}
          runners={[RUNNER]}
          onSectionChange={(next) => {
            if (next === 'profile' || next === 'memory') activeSection = next;
          }}
          onDeviceChange={vi.fn()}
          onBuddyUpdated={vi.fn()}
          onBuddyDeleted={vi.fn()}
          onToast={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    await act(async () => {
      root.render(renderModal());
    });

    const useInitialBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Use initial'),
    )!;
    const nameInput = container.querySelector<HTMLInputElement>('input.nara-buddy-input')!;
    act(() => {
      setInputValue(nameInput, 'Clara Unsaved');
      useInitialBtn.click();
    });

    activeSection = 'memory';
    await act(async () => {
      root.render(renderModal());
    });

    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => {
      toggle.click();
    });
    const saveMemoryBtn = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    await act(async () => {
      saveMemoryBtn.click();
    });

    activeSection = 'profile';
    await act(async () => {
      root.render(renderModal());
    });

    expect(container.querySelector<HTMLInputElement>('input.nara-buddy-input')?.value).toBe(
      'Clara Unsaved',
    );
    const saveProfileBtn = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    expect(saveProfileBtn.disabled).toBe(false);
    vi.mocked(buddySettingsClient.saveBuddyProfile).mockResolvedValue(
      makeSnapshot({ name: 'Clara Unsaved', avatar: 'C', memoryEnabled: false, currentVersion: 4 }),
    );
    await act(async () => {
      saveProfileBtn.click();
    });
    expect(buddySettingsClient.saveBuddyProfile).toHaveBeenCalledWith(
      'exec-1',
      'bot-clara',
      { name: 'Clara Unsaved', avatar: 'C' },
      afterMemory,
      'en',
    );
  });

  it('silently rebases untouched fields on conflict without discarding edited drafts', async () => {
    const initial = makeSnapshot({ currentVersion: 2 });
    const refreshed = makeSnapshot({ currentVersion: 3, description: 'Changed remotely' });
    vi.mocked(buddySettingsClient.loadBuddySettings)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(refreshed);
    vi.mocked(buddySettingsClient.saveBuddyProfile)
      .mockRejectedValueOnce(
        new buddySettingsClient.BuddySettingsError('PRECONDITION_FAILED', 'Buddy settings changed; refresh before retrying'),
      )
      .mockResolvedValueOnce(
        makeSnapshot({ currentVersion: 4, name: 'Clara Local Edit', description: 'Changed remotely' }),
      );

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="profile"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const nameInput = container.querySelector<HTMLInputElement>('input.nara-buddy-input')!;
    act(() => {
      setInputValue(nameInput, 'Clara Local Edit');
    });
    const saveBtn = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    await act(async () => {
      saveBtn.click();
    });

    const descTextarea = container.querySelector<HTMLTextAreaElement>('textarea.nara-buddy-textarea')!;
    expect(container.querySelector<HTMLInputElement>('input.nara-buddy-input')?.value).toBe(
      'Clara Local Edit',
    );
    expect(descTextarea.value).toBe('Changed remotely');
    expect(container.textContent).toContain('Updated with newer changes from another device');
    expect(container.textContent).not.toContain('Refresh');

    await act(async () => {
      saveBtn.click();
    });
    expect(buddySettingsClient.saveBuddyProfile).toHaveBeenLastCalledWith(
      'exec-1',
      'bot-clara',
      { name: 'Clara Local Edit' },
      refreshed,
      'en',
    );
  });

  it('honors the computer encoded in member-specific buddy settings routes', async () => {
    const runner2: RunnerDevice = { ...RUNNER, deviceId: 'exec-2', name: 'Linux Box' };
    const multiBuddy: BuddyProfile = {
      ...BUDDY,
      id: 'buddy:cindy',
      memberKeys: [
        { executorId: 'exec-1', botId: 'bot-a' },
        { executorId: 'exec-2', botId: 'bot-b' },
      ],
    };
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(
      makeSnapshot({ id: 'bot-b', name: 'Cindy B' }),
    );
    const onDeviceChange = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={multiBuddy}
            buddyId="exec-2::bot-b"
            section="profile"
            runners={[RUNNER, runner2]}
            onSectionChange={vi.fn()}
            onDeviceChange={onDeviceChange}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(buddySettingsClient.loadBuddySettings).toHaveBeenCalledWith('exec-2', 'bot-b', 'en');
    expect(onDeviceChange).toHaveBeenCalledWith('exec-2', true);
  });

  it('shows unavailable error instead of revision conflict for non-conflict preconditions', async () => {
    const initial = makeSnapshot();
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(initial);
    vi.mocked(buddySettingsClient.runBuddyLifecycle).mockRejectedValue(
      new buddySettingsClient.BuddySettingsError(
        'PRECONDITION_FAILED',
        'Bot runtime is not available for restart',
      ),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="lifecycle"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const restartBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Restart buddy'),
    )!;
    act(() => {
      restartBtn.click();
    });
    const confirmRestart = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    await act(async () => {
      confirmRestart.click();
    });

    expect(container.textContent).toContain('This action is currently unavailable on the computer');
    expect(container.textContent).not.toContain('Updated with newer changes from another device');
  });

  it('ignores stale save responses after switching target computer', async () => {
    const runner2: RunnerDevice = { ...RUNNER, deviceId: 'exec-2', name: 'Linux Box' };
    const multiBuddy: BuddyProfile = {
      ...BUDDY,
      id: 'buddy:cindy',
      memberKeys: [
        { executorId: 'exec-1', botId: 'bot-a' },
        { executorId: 'exec-2', botId: 'bot-b' },
      ],
    };
    const snapA = makeSnapshot({ id: 'bot-a', name: 'Cindy A' });
    const snapB = makeSnapshot({ id: 'bot-b', name: 'Cindy B' });
    let resolveSaveA!: (snap: BuddySettingsSnapshot) => void;
    vi.mocked(buddySettingsClient.loadBuddySettings).mockImplementation(async (devId) =>
      devId === 'exec-1' ? snapA : snapB,
    );
    vi.mocked(buddySettingsClient.saveBuddyProfile).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSaveA = resolve;
        }),
    );

    const onToast = vi.fn();
    const renderForDevice = (devId: string) => (
      <I18nProvider>
        <BuddySettingsModal
          buddy={multiBuddy}
          buddyId="buddy:cindy"
          section="profile"
          deviceId={devId}
          runners={[RUNNER, runner2]}
          onSectionChange={vi.fn()}
          onDeviceChange={vi.fn()}
          onBuddyUpdated={vi.fn()}
          onBuddyDeleted={vi.fn()}
          onToast={onToast}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    await act(async () => {
      root.render(renderForDevice('exec-1'));
    });

    const nameInput = container.querySelector<HTMLInputElement>('input.nara-buddy-input')!;
    act(() => {
      setInputValue(nameInput, 'Cindy A Edited');
    });
    const saveBtn = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    act(() => {
      saveBtn.click();
    });

    await act(async () => {
      root.render(renderForDevice('exec-2'));
    });
    expect(container.querySelector<HTMLInputElement>('input.nara-buddy-input')?.value).toBe(
      'Cindy B',
    );

    await act(async () => {
      resolveSaveA(makeSnapshot({ id: 'bot-a', name: 'Cindy A Edited' }));
    });
    expect(container.querySelector<HTMLInputElement>('input.nara-buddy-input')?.value).toBe(
      'Cindy B',
    );
    expect(onToast).not.toHaveBeenCalled();
  });

  it('recognizes Chinese host version conflict messages on model save and rebases', async () => {
    const initial = makeSnapshot({ currentVersion: 2, followsDefaultModel: true });
    const refreshed = makeSnapshot({ currentVersion: 3, followsDefaultModel: true });
    vi.mocked(buddySettingsClient.loadBuddySettings)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(refreshed);
    vi.mocked(buddySettingsClient.saveBuddyModel).mockRejectedValueOnce(
      new buddySettingsClient.BuddySettingsError(
        'PRECONDITION_FAILED',
        '伙伴配置已更新，请重新读取后重试',
      ),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="model"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => {
      toggle.click();
    });
    const saveBtn = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    await act(async () => {
      saveBtn.click();
    });

    expect(buddySettingsClient.loadBuddySettings).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Updated with newer changes from another device');
  });

  it('preserves edits typed while a profile save is in flight', async () => {
    const initial = makeSnapshot();
    let resolveSave!: (snap: BuddySettingsSnapshot) => void;
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(initial);
    vi.mocked(buddySettingsClient.saveBuddyProfile).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="profile"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const nameInput = container.querySelector<HTMLInputElement>('input.nara-buddy-input')!;
    const textareas = container.querySelectorAll<HTMLTextAreaElement>('textarea.nara-buddy-textarea');
    const identityTextarea = textareas[1]!;
    act(() => {
      setInputValue(nameInput, 'Clara Saving');
    });
    const saveBtn = container.querySelector<HTMLButtonElement>('.nara-btn-primary')!;
    act(() => {
      saveBtn.click();
    });
    act(() => {
      setInputValue(identityTextarea, 'Typed while request in flight');
    });

    await act(async () => {
      resolveSave(makeSnapshot({ name: 'Clara Saving', currentVersion: 3 }));
    });

    expect(identityTextarea.value).toBe('Typed while request in flight');
    expect(saveBtn.disabled).toBe(false);
  });

  it('enforces buddy storage scope and structured character limit in the memory editor', async () => {
    const projectSnap = makeSnapshot({ projectMode: true });
    vi.mocked(buddySettingsClient.loadBuddySettings).mockResolvedValue(projectSnap);
    vi.mocked(buddySettingsClient.listBuddyMemories).mockResolvedValue([
      {
        filename: 'user_large.md',
        type: 'user',
        title: 'Large note',
        preview: 'Body',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
    ]);
    vi.mocked(buddySettingsClient.readBuddyMemory).mockResolvedValue({
      filename: 'user_large.md',
      type: 'user',
      title: 'Large note',
      body: 'Initial body',
      updatedAt: '2026-12-10T00:00:00.000Z',
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <BuddySettingsModal
            buddy={BUDDY}
            buddyId={BUDDY.id}
            section="memory"
            runners={[RUNNER]}
            onSectionChange={vi.fn()}
            onDeviceChange={vi.fn()}
            onBuddyUpdated={vi.fn()}
            onBuddyDeleted={vi.fn()}
            onToast={vi.fn()}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const row = container.querySelector<HTMLButtonElement>('.nara-buddy-memory-row')!;
    await act(async () => {
      row.click();
    });

    const bodyArea = container.querySelectorAll<HTMLTextAreaElement>('textarea.nara-buddy-textarea')[1]!;
    const saveEntryBtn = container.querySelectorAll<HTMLButtonElement>('.nara-btn-primary')[1]!;

    act(() => {
      setInputValue(bodyArea, 'a'.repeat(12_000));
    });
    expect(saveEntryBtn.disabled).toBe(false);

    act(() => {
      setInputValue(bodyArea, 'a'.repeat(45_000));
    });
    expect(saveEntryBtn.disabled).toBe(true);
    expect(container.textContent).toContain('Memory content exceeds the maximum length');

    act(() => {
      setInputValue(bodyArea, '"'.repeat(30_000));
    });
    expect(saveEntryBtn.disabled).toBe(true);
  });
});

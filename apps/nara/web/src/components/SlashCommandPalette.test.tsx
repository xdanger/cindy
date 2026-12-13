// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：挂载真实 `NewThreadModal`（含 `MarkdownComposer`、`useSlashCommands`、
 *   `SlashCommandPalette`），验证输入 `/` 与首字符 `、` 弹出命令面板、键盘上下跳过不可用项目 Skill、
 *   Enter/Tab 补全并高亮胶囊、Escape 只关闭面板而不关闭弹窗且不重复弹出、官方技能徽章与提示面板、
 *   以及提交时按 `runtimeCommandName` 改写并携带 `slashCommandRanges`。
 * - Bug／规则依据：对齐桌面端 `SlashCommandPalette.tsx` 与 `ChatInput.tsx` 的完整交互契约，并保护
 *   `NewThreadModal` 的 Escape 层级与 `MarkdownComposer` 焦点不丢失。
 * - 现有覆盖缺口：Nara 此前无 slash palette 组件与组合输入框交互测试。
 * - 最小失败输入：在 `NewThreadModal` 输入 `/` 按 `Escape` 把整个新建任务弹窗关掉；或选中 `/learn`
 *   提交时未改写为 `/cindy:learn`。
 * - tier: unit（jsdom，仅 stub `api` 与 jsdom 布局 API）。
 */
import React from 'react';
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

import { api } from '../api';
import { I18nProvider } from '../i18n';
import { newThreadDraftStore } from '../newThreadDraftStore';
import {
  SLASH_COMMAND_CACHE_TTL_MS,
  buildSlashCommandCacheKey,
  evictSlashCommandCacheForDevice,
  getSlashCommandCacheGeneration,
  resetSlashCommandCache,
  writeSlashCommandCache,
  type NaraSlashCommand,
} from '../slashCommands';
import { useSlashCommands } from '../useSlashCommands';
import { NewThreadModal } from './NewThreadModal';
import { SlashCommandPalette } from './SlashCommandPalette';

function installJsdomPolyfills(): void {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () =>
      ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  HTMLElement.prototype.scrollIntoView = () => {};
}

async function flushUi(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

const SAMPLE_COMMANDS: NaraSlashCommand[] = [
  {
    kind: 'agent-skill',
    name: 'learn',
    description: 'Distill a reusable Skill.',
    builtIn: true,
    source: 'skill',
    scope: 'global',
    runtimeCommandName: 'cindy:learn',
  },
  {
    kind: 'agent-skill',
    name: 'git-commit',
    description: 'Create atomic git commits.',
    source: 'user',
    scope: 'user',
  },
  {
    kind: 'agent-builtin',
    name: 'compact',
    description: 'Compact conversation context.',
  },
  {
    kind: 'agent-skill',
    name: 'repo-unloaded',
    description: 'Unloaded Pi repo skill.',
    source: 'skill',
    scope: 'repo',
    runtimeStatus: 'discovered',
  },
];

describe('SlashCommandPalette in NewThreadModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    installJsdomPolyfills();
    localStorage.clear();
    newThreadDraftStore.clearDraft('acct-1');
    resetSlashCommandCache();
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        providers: [
          {
            id: 'anthropic',
            name: 'Claude',
            connected: true,
            agents: ['claude-code'],
            routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
            models: {
              'claude-code': [
                {
                  id: 'claude-sonnet-4-5',
                  name: 'Sonnet 4.5',
                  group: 'anthropic',
                  efforts: ['low', 'medium', 'high'],
                  defaultEffort: 'medium',
                },
              ],
            },
          },
        ],
        workdirs: ['/workspace/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'peekCachedRunnerWorkdirs').mockReturnValue([]);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: SAMPLE_COMMANDS });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    root.unmount();
    container.remove();
    vi.restoreAllMocks();
  });

  const runners = [
    {
      deviceId: 'dev-1',
      name: 'MacBook',
      platform: 'darwin',
      online: true,
      remoteControlEnabled: true,
      lastSeenAt: Date.now(),
    },
  ] as Parameters<typeof NewThreadModal>[0]['runners'];

  it('opens on `/`, navigates with Arrow keys skipping unavailable skills, inserts with Enter, and rewrites on submit', async () => {
    const onClose = vi.fn();
    const onSubmitDraft = vi.fn();

    root.render(
      <I18nProvider>
        <NewThreadModal
          open={true}
          accountScope="acct-1"
          runners={runners}
          sendShortcut="⌘Enter"
          onClose={onClose}
          onSubmitDraft={onSubmitDraft}
        />
      </I18nProvider>,
    );

    await flushUi();
    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    expect(editorEl?.editor).toBeTruthy();

    editorEl!.editor.commands.insertContent('/');
    await flushUi();

    const listbox = container.querySelector('[role="listbox"]');
    expect(listbox).toBeTruthy();
    const options = Array.from(listbox!.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.map((el) => el.querySelector('.nara-slash-palette-name')?.textContent)).toEqual([
      'learn',
      'git-commit',
      'compact',
      'repo-unloaded',
    ]);
    // Combobox ARIA attributes track listbox and active option while focus stays in the editor
    expect(listbox!.id).toBeTruthy();
    expect(editorEl!.getAttribute('aria-expanded')).toBe('true');
    expect(editorEl!.getAttribute('aria-controls')).toBe(listbox!.id);
    expect(editorEl!.getAttribute('aria-activedescendant')).toBe(options[0]!.id);
    // Official skill shows Official badge; unavailable skill is marked aria-disabled
    expect(options[0]!.querySelector('.nara-slash-official-badge')).toBeTruthy();
    expect(options[3]!.getAttribute('aria-disabled')).toBe('true');

    // ArrowUp from index 0 wraps around to index 2 (compact), skipping unavailable index 3
    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    await flushUi();
    expect(options[2]!.getAttribute('aria-selected')).toBe('true');
    expect(editorEl!.getAttribute('aria-activedescendant')).toBe(options[2]!.id);

    // ArrowDown wraps back to index 0 (learn), skipping unavailable index 3
    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await flushUi();
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');

    // Enter selects `learn` and replaces `/` with `/learn ` without submitting the modal
    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi();
    expect(editorEl!.editor.state.doc.textContent).toBe('/learn ');
    expect(onSubmitDraft).not.toHaveBeenCalled();
    // Palette closes naturally once trailing space ends the slash run and clears combobox ARIA
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(editorEl!.getAttribute('aria-expanded')).toBeNull();
    expect(editorEl!.getAttribute('aria-controls')).toBeNull();
    expect(editorEl!.getAttribute('aria-activedescendant')).toBeNull();
    // Pill decoration highlights `/learn`
    expect(editorEl!.querySelector('.slash-cmd-pill')?.textContent).toBe('/learn');

    // Add args and submit with Enter
    editorEl!.editor.commands.insertContent('this workflow');
    await flushUi();
    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi();

    expect(onSubmitDraft).toHaveBeenCalledTimes(1);
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      prompt: '/cindy:learn this workflow',
      slashCommandRanges: [{ start: 0, end: 12 }],
    });
  });

  it('triggers on leading `、` and Escape dismisses only the palette without closing NewThreadModal', async () => {
    const onClose = vi.fn();

    root.render(
      <I18nProvider>
        <NewThreadModal
          open={true}
          accountScope="acct-1"
          runners={runners}
          sendShortcut="⌘Enter"
          onClose={onClose}
        />
      </I18nProvider>,
    );

    await flushUi();
    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    expect(editorEl?.editor).toBeTruthy();

    editorEl!.editor.commands.insertContent('、lea');
    await flushUi();
    expect(container.querySelector('[role="listbox"]')).toBeTruthy();

    // Pressing Escape dismisses the palette, keeps `、lea` untouched, and does NOT close the modal
    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushUi();
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(editorEl!.editor.state.doc.textContent).toBe('、lea');
  });

  it('coalesces overlapping loads, resolves cold-catalog aliases on submit, ignores Shift+Tab and right-click, and activates on click', async () => {
    let resolveCatalog!: (value: { commands: NaraSlashCommand[] }) => void;
    const listSpy = vi.spyOn(api, 'listSlashCommands').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCatalog = resolve;
        }),
    );
    const onSubmitDraft = vi.fn();

    root.render(
      <I18nProvider>
        <NewThreadModal
          open={true}
          accountScope="acct-cold"
          runners={runners}
          sendShortcut="⌘Enter"
          onClose={() => undefined}
          onSubmitDraft={onSubmitDraft}
        />
      </I18nProvider>,
    );

    await flushUi();
    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    expect(editorEl?.editor).toBeTruthy();
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Typing `/` while the initial catalog lookup is still in-flight coalesces instead of firing a duplicate RPC
    editorEl!.editor.commands.insertContent('/');
    await flushUi();
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Resolve the catalog and verify Shift+Tab does not accept the focused option
    resolveCatalog({ commands: SAMPLE_COMMANDS });
    await flushUi();
    const options = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.length).toBe(4);
    // Right-click mousedown must not insert; primary click inserts cleanly
    options[1]!.dispatchEvent(new MouseEvent('mousedown', { button: 2, bubbles: true, cancelable: true }));
    await flushUi();
    expect(editorEl!.editor.state.doc.textContent).toBe('/');

    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    await flushUi();
    expect(editorEl!.editor.state.doc.textContent).toBe('/');

    // Click activates the option
    options[0]!.click();
    await flushUi();
    expect(editorEl!.editor.state.doc.textContent).toBe('/learn ');

    // Clear and test cold-catalog submit on a fresh account scope
    root.unmount();
    localStorage.clear();
    newThreadDraftStore.clearDraft('acct-cold-2');
    resetSlashCommandCache();
    let resolveSecond!: (value: { commands: NaraSlashCommand[] }) => void;
    listSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
    );

    root = createRoot(container);
    root.render(
      <I18nProvider>
        <NewThreadModal
          open={true}
          accountScope="acct-cold-2"
          runners={runners}
          sendShortcut="⌘Enter"
          onClose={() => undefined}
          onSubmitDraft={onSubmitDraft}
        />
      </I18nProvider>,
    );
    await flushUi();
    const editorEl2 = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    editorEl2!.editor.commands.insertContent('/learn cold submit');
    await flushUi();
    editorEl2!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi();
    expect(onSubmitDraft).not.toHaveBeenCalled();

    resolveSecond({ commands: SAMPLE_COMMANDS });
    await flushUi();
    expect(onSubmitDraft).toHaveBeenCalledTimes(1);
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      prompt: '/cindy:learn cold submit',
      slashCommandRanges: [{ start: 0, end: 12 }],
    });
  });

  it('submits immediately using warm cache without blocking on an in-flight background palette refresh', async () => {
    let nowMs = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    let callCount = 0;
    let resolveStalledRefresh: ((value: { commands: NaraSlashCommand[] }) => void) | null = null;
    vi.spyOn(api, 'listSlashCommands').mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve({ commands: SAMPLE_COMMANDS });
      }
      return new Promise((resolve) => {
        resolveStalledRefresh = resolve;
      });
    });
    const onSubmitDraft = vi.fn();

    root.render(
      <I18nProvider>
        <NewThreadModal
          open={true}
          accountScope="acct-warm"
          runners={runners}
          sendShortcut="⌘Enter"
          onClose={() => undefined}
          onSubmitDraft={onSubmitDraft}
        />
      </I18nProvider>,
    );

    await flushUi();
    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    expect(editorEl?.editor).toBeTruthy();

    nowMs += SLASH_COMMAND_CACHE_TTL_MS + 1;
    editorEl!.editor.commands.insertContent('/');
    await flushUi();
    expect(callCount).toBe(2);
    expect(resolveStalledRefresh).not.toBeNull();

    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi();
    editorEl!.editor.commands.insertContent('fast send');
    await flushUi();
    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi();

    expect(onSubmitDraft).toHaveBeenCalledTimes(1);
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      prompt: '/cindy:learn fast send',
      slashCommandRanges: [{ start: 0, end: 12 }],
    });
  });

  it('cancels a pending cold-catalog submit cleanly if account switches before resolution', async () => {
    let resolveCold!: (value: { commands: NaraSlashCommand[] }) => void;
    vi.spyOn(api, 'listSlashCommands').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCold = resolve;
        }),
    );
    const onSubmitDraft = vi.fn();

    root.render(
      <I18nProvider>
        <NewThreadModal
          open={true}
          accountScope="acct-before-switch"
          runners={runners}
          sendShortcut="⌘Enter"
          onClose={() => undefined}
          onSubmitDraft={onSubmitDraft}
        />
      </I18nProvider>,
    );

    await flushUi();
    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    editorEl!.editor.commands.insertContent('/learn stale submit');
    await flushUi();
    editorEl!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi();

    // Switch account while the cold catalog lookup is still pending
    root.render(
      <I18nProvider>
        <NewThreadModal
          open={true}
          accountScope="acct-after-switch"
          runners={runners}
          sendShortcut="⌘Enter"
          onClose={() => undefined}
          onSubmitDraft={onSubmitDraft}
        />
      </I18nProvider>,
    );
    await flushUi();

    resolveCold({ commands: SAMPLE_COMMANDS });
    await flushUi();
    expect(onSubmitDraft).not.toHaveBeenCalled();
  });

  it('continues bounded Pi runtime retries after a failed refresh preserves the prior snapshot', async () => {
    const unloaded: NaraSlashCommand = {
      kind: 'agent-skill',
      name: 'repo-pi',
      source: 'skill',
      scope: 'repo',
      runtimeStatus: 'discovered',
      runtimeCommandName: 'skill:repo-pi',
    };
    const loaded: NaraSlashCommand = {
      ...unloaded,
      runtimeStatus: 'loaded',
    };
    let calls = 0;
    vi.spyOn(api, 'listSlashCommands').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return { commands: [unloaded], piRuntimeStatus: 'pending', builtinOk: true, skillOk: true };
      }
      if (calls === 2) {
        // Palette-open refresh fails completely; prior snapshot object is preserved unchanged.
        return { commands: [], builtinOk: false, skillOk: false };
      }
      return { commands: [loaded], piRuntimeStatus: 'loaded', builtinOk: true, skillOk: true };
    });

    const latest: { current: ReturnType<typeof useSlashCommands> | null } = { current: null };
    function PiHarness() {
      const composerRef = React.useRef(null);
      const state = useSlashCommands({
        enabled: true,
        accountScope: 'acct-pi',
        executorId: 'dev-1',
        agentKind: 'pi',
        workingDir: '/repo',
        sessionId: 'sess-pi-1',
        composerRef,
      });
      latest.current = state;
      return null;
    }

    root.render(<PiHarness />);
    await flushUi();
    expect(calls).toBe(1);
    expect(latest.current?.commands[0]?.kind === 'agent-skill' && latest.current.commands[0].runtimeStatus).toBe(
      'discovered',
    );

    // Open palette -> triggers call #2 (which fails), then retry timer (100ms) must still fire call #3
    latest.current!.onTriggerChange({ kind: 'slash', query: '', from: 1 });
    await vi.waitFor(
      () => {
        expect(calls).toBeGreaterThanOrEqual(3);
        const cmd = latest.current?.commands[0];
        expect(cmd?.kind === 'agent-skill' && cmd.runtimeStatus).toBe('loaded');
      },
      { timeout: 1500 },
    );
  });

  it('exposes more than 25 matching slash commands from useSlashCommands for scrolling', async () => {
    const skills: NaraSlashCommand[] = Array.from({ length: 32 }, (_, index) => ({
      kind: 'agent-skill',
      name: `review-${index}`,
      source: 'skill',
    }));
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({
      commands: skills,
      builtinOk: true,
      skillOk: true,
    });

    const latest: { current: ReturnType<typeof useSlashCommands> | null } = { current: null };
    function Harness() {
      const composerRef = React.useRef(null);
      latest.current = useSlashCommands({
        enabled: true,
        accountScope: 'acct-many',
        executorId: 'dev-many',
        agentKind: 'claude-code',
        workingDir: '/repo-many',
        composerRef,
      });
      return null;
    }

    root.render(<Harness />);
    await flushUi();
    latest.current!.onTriggerChange({ kind: 'slash', query: '', from: 1 });
    await vi.waitFor(() => {
      expect(
        latest.current?.filteredCommands.filter((command) => command.kind === 'agent-skill'),
      ).toHaveLength(32);
    });
  });

  it('windows rendered SlashCommandPalette options while preserving active option, refresh scroll, and inline description offset', async () => {
    const makeCommands = (count: number): NaraSlashCommand[] =>
      Array.from({ length: count }, (_, index) => ({
        kind: 'agent-skill',
        name: `review-${index}`,
        description: `Description for review-${index}`,
        source: 'skill',
      }));
    const commands = makeCommands(120);
    const renderPalette = (focusedIndex: number, list: readonly NaraSlashCommand[] = commands) => {
      root.render(
        <I18nProvider>
          <SlashCommandPalette
            query=""
            commands={list}
            focusedIndex={focusedIndex}
            listboxId="slash-list"
            onFocusedIndexChange={() => undefined}
            onSelect={() => undefined}
            onClose={() => undefined}
          />
        </I18nProvider>,
      );
    };

    renderPalette(0);
    await flushUi();
    const listbox = container.querySelector<HTMLDivElement>('[role="listbox"]')!;
    const initialOptions = listbox.querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(initialOptions.length).toBeLessThan(40);
    expect(initialOptions[0]?.getAttribute('aria-setsize')).toBe('120');
    expect(initialOptions[0]?.getAttribute('aria-posinset')).toBe('1');

    listbox.scrollTop = 1800;
    listbox.dispatchEvent(new Event('scroll'));
    await flushUi();
    const midOptions = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(midOptions.length).toBeLessThan(40);
    expect(
      midOptions.some(
        (option) => option.querySelector('.nara-slash-palette-name')?.textContent === 'review-50',
      ),
    ).toBe(true);
    const offscreenActive = listbox.querySelector<HTMLButtonElement>('#slash-list-opt-0');
    expect(offscreenActive?.getAttribute('aria-selected')).toBe('true');
    expect(offscreenActive?.tabIndex).toBe(-1);

    renderPalette(0, makeCommands(125));
    await flushUi();
    expect(listbox.scrollTop).toBe(1800);

    renderPalette(119);
    await flushUi();
    const tailSelected = listbox.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]');
    expect(listbox.scrollTop).toBeGreaterThan(3500);
    expect(tailSelected?.closest('.nara-sr-only')).toBeNull();
    expect(tailSelected?.querySelector('.nara-slash-palette-name')?.textContent).toBe('review-119');
    expect(tailSelected?.getAttribute('aria-posinset')).toBe('120');

    Object.defineProperty(listbox, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(listbox, 'scrollHeight', { value: 4420, configurable: true });
    listbox.scrollTop = 4020;
    listbox.dispatchEvent(new Event('scroll'));
    await flushUi();
    renderPalette(118);
    await flushUi();
    expect(listbox.scrollTop).toBe(4020);
  });

  it('reuses fresh cached slash commands within 30s across switches and palette open, then refreshes on expiry or invalidation', async () => {
    let nowMs = 500_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const listSpy = vi.spyOn(api, 'listSlashCommands').mockResolvedValue({
      commands: SAMPLE_COMMANDS,
      builtinOk: true,
      skillOk: true,
    });

    const latest: { current: ReturnType<typeof useSlashCommands> | null } = { current: null };
    function Harness({
      accountScope,
      sessionId,
    }: {
      accountScope: string;
      sessionId: string;
    }) {
      const composerRef = React.useRef(null);
      latest.current = useSlashCommands({
        enabled: true,
        accountScope,
        executorId: 'dev-ttl',
        agentKind: 'claude-code',
        workingDir: '/repo-ttl',
        sessionId,
        composerRef,
      });
      return null;
    }

    root.render(<Harness accountScope="acct-1" sessionId="sess-a" />);
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(1);
    });
    await flushUi();

    latest.current!.onTriggerChange({ kind: 'slash', query: '', from: 1 });
    await flushUi();
    expect(listSpy).toHaveBeenCalledTimes(1);

    root.render(<Harness accountScope="acct-1" sessionId="sess-b" />);
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(2);
    });
    await flushUi();

    nowMs += 10_000;
    root.render(<Harness accountScope="acct-1" sessionId="sess-a" />);
    await flushUi();
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(latest.current!.commands).toEqual(SAMPLE_COMMANDS);

    nowMs += SLASH_COMMAND_CACHE_TTL_MS;
    latest.current!.onTriggerChange({ kind: 'none' });
    await flushUi();
    latest.current!.onTriggerChange({ kind: 'slash', query: '', from: 1 });
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(3);
    });
    await flushUi();

    evictSlashCommandCacheForDevice('dev-ttl');
    latest.current!.onTriggerChange({ kind: 'none' });
    await flushUi();
    latest.current!.onTriggerChange({ kind: 'slash', query: '', from: 1 });
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(4);
    });
    await flushUi();

    resetSlashCommandCache();
    root.render(<Harness accountScope="acct-2" sessionId="sess-a" />);
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(5);
    });
  });

  it('recovers mounted slash palette and protects send resolution across link-closed, reconnect, and runner upgrades', async () => {
    let resolveCold!: (value: { commands: NaraSlashCommand[]; builtinOk: boolean; skillOk: boolean }) => void;
    let resolveSecond!: (value: { commands: NaraSlashCommand[]; builtinOk: boolean; skillOk: boolean }) => void;
    let resolveUpgraded!: (value: { commands: NaraSlashCommand[]; builtinOk: boolean; skillOk: boolean }) => void;
    const listSpy = vi
      .spyOn(api, 'listSlashCommands')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCold = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveUpgraded = resolve;
          }),
      );

    const latest: { current: ReturnType<typeof useSlashCommands> | null } = { current: null };
    function Harness() {
      const composerRef = React.useRef(null);
      latest.current = useSlashCommands({
        enabled: true,
        accountScope: 'acct-1',
        executorId: 'dev-recover',
        agentKind: 'claude-code',
        workingDir: '/repo-recover',
        sessionId: 'sess-recover',
        composerRef,
      });
      return null;
    }

    root.render(<Harness />);
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(1);
    });
    latest.current!.onTriggerChange({ kind: 'slash', query: '', from: 1 });
    await flushUi();
    expect(latest.current!.loading).toBe(true);

    const sendWhileClosing = latest.current!.resolveSendPayload('/learn');
    evictSlashCommandCacheForDevice('dev-recover', {
      bumpGeneration: true,
      shouldRefetch: false,
    });
    const closedResult = await sendWhileClosing;
    expect(closedResult.cancelled).toBe(true);
    await vi.waitFor(() => {
      expect(latest.current!.loading).toBe(false);
    });

    resolveCold({ commands: SAMPLE_COMMANDS, builtinOk: true, skillOk: true });
    await flushUi();
    expect(latest.current!.commands).toEqual([]);

    evictSlashCommandCacheForDevice('dev-recover', {
      bumpGeneration: false,
      shouldRefetch: true,
    });
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(2);
    });

    const sendDuringUpgrade = latest.current!.resolveSendPayload('/learn');
    evictSlashCommandCacheForDevice('dev-recover', {
      bumpGeneration: true,
      shouldRefetch: true,
    });
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(3);
    });
    resolveSecond({ commands: [], builtinOk: true, skillOk: true });
    resolveUpgraded({ commands: SAMPLE_COMMANDS, builtinOk: true, skillOk: true });

    const upgradedResult = await sendDuringUpgrade;
    expect(upgradedResult.cancelled).toBeUndefined();
    expect(upgradedResult.text).toBe('/cindy:learn');
    await vi.waitFor(() => {
      expect(latest.current!.loading).toBe(false);
      expect(latest.current!.commands).toEqual(SAMPLE_COMMANDS);
    });

    let resolveV2!: (value: { commands: NaraSlashCommand[]; builtinOk: boolean; skillOk: boolean }) => void;
    listSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveV2 = resolve;
        }),
    );
    evictSlashCommandCacheForDevice('dev-recover', {
      bumpGeneration: true,
      shouldRefetch: true,
    });
    const sendDuringWarmUpgrade = latest.current!.resolveSendPayload('/learn');
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(4);
    });
    resolveV2({
      commands: [
        {
          kind: 'agent-skill',
          name: 'learn',
          description: 'Upgraded skill.',
          builtIn: true,
          source: 'skill',
          scope: 'global',
          runtimeCommandName: 'cindy:learn-v2',
        },
      ],
      builtinOk: true,
      skillOk: true,
    });
    const v2Result = await sendDuringWarmUpgrade;
    expect(v2Result.cancelled).toBeUndefined();
    expect(v2Result.text).toBe('/cindy:learn-v2');
  });

  it('resolves awaited slash send using fresh shared cache when palette open hits TTL and supersedes in-flight load', async () => {
    const listSpy = vi.spyOn(api, 'listSlashCommands').mockImplementationOnce(
      () => new Promise(() => undefined),
    );

    const latest: { current: ReturnType<typeof useSlashCommands> | null } = { current: null };
    function Harness() {
      const composerRef = React.useRef(null);
      latest.current = useSlashCommands({
        enabled: true,
        accountScope: 'acct-ttl-hit',
        executorId: 'dev-ttl-hit',
        agentKind: 'claude-code',
        workingDir: '/repo-ttl-hit',
        sessionId: 'sess-ttl-hit',
        composerRef,
      });
      return null;
    }

    root.render(<Harness />);
    await vi.waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(1);
    });

    const pendingSend = latest.current!.resolveSendPayload('/learn');

    const sharedKey = buildSlashCommandCacheKey({
      accountScope: 'acct-ttl-hit',
      executorId: 'dev-ttl-hit',
      agentKind: 'claude-code',
      workingDir: '/repo-ttl-hit',
      sessionId: 'sess-ttl-hit',
    });
    writeSlashCommandCache(
      sharedKey,
      { commands: SAMPLE_COMMANDS, builtinOk: true, skillOk: true },
      getSlashCommandCacheGeneration(),
    );

    latest.current!.onTriggerChange({ kind: 'slash', query: '', from: 1 });

    const resolved = await pendingSend;
    expect(resolved.cancelled).toBeUndefined();
    expect(resolved.text).toBe('/cindy:learn');
    expect(listSpy).toHaveBeenCalledTimes(1);
  });
});

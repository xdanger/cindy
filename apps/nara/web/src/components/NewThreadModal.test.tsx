// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：挂载真实 `NewThreadModal`（含 `WorkdirPicker` 与 `ModelPicker`），验证在网页版
 *   新建任务时按所选目录（含具体项目目录、无目录 Dialogue 及多设备目录）自动恢复并记住最后一次的模型、
 *   harness 与思考强度（effort），未记录目录回退到该目录最近一条本地任务或当前选择，并在提交时按目录持久化。
 * - Bug／规则依据：用户需求「网页版里新建任务时，需要根据用户所选的目录来记住最后一次的模型、harness 和思考强度」。
 * - 现有覆盖缺口：`NewThreadModal` 此前仅按 `executorId` 保存单一 `lastModel`，切换目录不会切换模型/harness/思考强度，
 *   也无覆盖目录切换联动的组件测试。
 * - 最小失败输入：在 `NewThreadModal` 中为 `/workspace/repo-a` 选 `Claude Code / low`，切到 `/workspace/repo-b`
 *   选 `Pi / high`，再切回 `/workspace/repo-a` 或重开弹窗时仍停留在 `/workspace/repo-b` 的配置。
 * - tier：unit（jsdom，仅 stub `api` 与 jsdom 布局 API，无真实网络或真实等待）。
 */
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

import { api } from '../api';
import { I18nProvider } from '../i18n';
import {
  cloneExecutorComposerPrefs,
  mergeExecutorComposerPrefs,
  type CachedExecutorComposerPrefs,
  type ExecutorComposerPrefsPatch,
} from '../net/localCache';
import { newThreadDraftStore } from '../newThreadDraftStore';
import { invalidateAccountStores } from '../scopedStorage';
import type { RunnerMetaResponse, UnifiedThread } from '../types';
import { NewThreadModal } from './NewThreadModal';
import {
  clearWorkdirTracking,
  isKnownRemovedOrListedWorkdir,
  markRemovedWorkdir,
  noteKnownListedWorkdirs,
} from './newThread/prefs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function makeRunnerMeta(deviceId: string, workdirs: string[]): RunnerMetaResponse {
  return {
    deviceId,
    workdirs,
    agents: [
      { id: 'claude-code', name: 'Claude Code' },
      { id: 'codex', name: 'Codex' },
      { id: 'pi', name: 'Pi' },
    ],
    providers: [
      {
        id: 'anthropic',
        name: 'Claude',
        connected: true,
        agents: ['claude-code', 'pi'],
        routing: {
          'claude-code': { wireProtocol: 'anthropic-messages' },
          pi: { wireProtocol: 'anthropic-messages' },
        },
        models: {
          'claude-code': [
            {
              id: 'claude-opus-5-5',
              name: 'Claude Opus 5.5',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              defaultEnabled: true,
            },
          ],
          pi: [
            {
              id: 'claude-opus-5-5',
              name: 'Claude Opus 5.5',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              defaultEnabled: true,
            },
          ],
        },
      },
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex'],
        routing: {
          codex: { wireProtocol: 'openai-responses' },
        },
        models: {
          codex: [
            {
              id: 'gpt-6.2-astra',
              name: 'GPT-6.2 Astra',
              group: 'gpt',
              efforts: ['medium', 'high', 'xhigh'],
              defaultEffort: 'high',
              defaultEnabled: true,
            },
          ],
        },
      },
    ],
    favorites: [],
    pluginEngines: [],
  };
}

describe('NewThreadModal per-directory model/harness/effort memory', () => {
  let container: HTMLDivElement;
  let root: Root;
  let executorPrefsStore: Map<string, CachedExecutorComposerPrefs>;
  let metaByDevice: Map<string, RunnerMetaResponse>;

  const runners = [
    {
      deviceId: 'dev-mac',
      name: 'MacBook',
      platform: 'darwin',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      appVersion: '1.0.0',
      lastSeenAt: Date.now(),
      transport: 'agent-net' as const,
      path: 'direct',
      rttMs: 12,
      linked: true,
      isSelf: false,
    },
    {
      deviceId: 'dev-win',
      name: 'Workstation',
      platform: 'win32',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      appVersion: '1.0.0',
      lastSeenAt: Date.now(),
      transport: 'agent-net' as const,
      path: 'direct',
      rttMs: 18,
      linked: true,
      isSelf: false,
    },
  ];

  beforeEach(() => {
    installJsdomPolyfills();
    localStorage.clear();
    clearWorkdirTracking();
    newThreadDraftStore.clearDraft('acct-dir-mem');
    executorPrefsStore = new Map();
    metaByDevice = new Map([
      [
        'dev-mac',
        makeRunnerMeta('dev-mac', [
          '/workspace/repo-a',
          '/workspace/repo-b',
          '/workspace/repo-c',
          '/workspace/repo-new',
        ]),
      ],
      ['dev-win', makeRunnerMeta('dev-win', ['C:\\Work\\Game'])],
    ]);

    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'peekCachedRunnerWorkdirs').mockImplementation(
      (deviceId) => (metaByDevice.get(deviceId)?.workdirs as string[] | undefined) ?? [],
    );
    vi.spyOn(api, 'peekCachedRunnerProjectAliases').mockReturnValue(null);
    vi.spyOn(api, 'getRunnerWorkdirs').mockImplementation(async (deviceId) => {
      return (metaByDevice.get(deviceId)?.workdirs as string[] | undefined) ?? [];
    });
    vi.spyOn(api, 'refreshRunnerPluginsForPicker').mockResolvedValue(undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    vi.spyOn(api, 'getLastScopePrefs').mockReturnValue(null);
    vi.spyOn(api, 'saveScopePrefs').mockResolvedValue(undefined);
    vi.spyOn(api, 'getLastExecutorComposerPrefs').mockImplementation((deviceId) => {
      const entry = executorPrefsStore.get(deviceId);
      return entry ? cloneExecutorComposerPrefs(entry) : null;
    });
    vi.spyOn(api, 'saveExecutorComposerPrefs').mockImplementation(
      async (deviceId: string, patch: ExecutorComposerPrefsPatch) => {
        const next = mergeExecutorComposerPrefs(executorPrefsStore.get(deviceId), patch, Date.now());
        executorPrefsStore.set(deviceId, next);
      },
    );
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockImplementation((deviceId) => {
      const meta = metaByDevice.get(deviceId);
      if (!meta) return null;
      return {
        primaryLoaded: true,
        coreReady: true,
        hasStalePrimary: false,
        remoteCatalogsFresh: true,
        hasStaleWorkdirs: false,
        hasStaleProjectAliases: false,
        meta,
      } as ReturnType<typeof api.getDeviceConfigSnapshot>;
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function clickButton(selectorOrEl: string | HTMLElement): void {
    const el =
      typeof selectorOrEl === 'string'
        ? container.querySelector<HTMLElement>(selectorOrEl)
        : selectorOrEl;
    if (!el) throw new Error(`Missing element: ${selectorOrEl}`);
    act(() => {
      el.click();
    });
  }

  async function flushMicrotasks(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function selectWorkdirByText(labelText: string): Promise<void> {
    clickButton('button[aria-label="Project directory"]');
    await flushMicrotasks();
    const options = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.nara-workdir-popover [role="option"]'),
    );
    const match = options.find((opt) => opt.textContent?.includes(labelText));
    if (!match) {
      throw new Error(
        `Workdir option "${labelText}" not found in [${options.map((o) => o.textContent).join(', ')}]`,
      );
    }
    clickButton(match);
    await flushMicrotasks();
  }

  function ensureModelPopoverOpen(): void {
    if (!container.querySelector('.nara-model-popover')) {
      clickButton('button.nara-model-pill');
    }
  }

  function selectModelByText(modelTitle: string): void {
    ensureModelPopoverOpen();
    const options = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.nara-model-popover [role="option"]'),
    );
    const match = options.find((opt) =>
      opt.querySelector('.nara-model-row-title')?.textContent?.includes(modelTitle),
    );
    if (!match) {
      throw new Error(
        `Model option "${modelTitle}" not found in [${options.map((o) => o.textContent).join(', ')}]`,
      );
    }
    clickButton(match);
  }

  function selectSubmenuOption(optionLabel: string, choiceLabel: string): void {
    ensureModelPopoverOpen();
    const optionRows = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.nara-model-option-row'),
    );
    const optionBtn = optionRows.find((btn) => btn.textContent?.includes(optionLabel));
    if (!optionBtn) {
      throw new Error(
        `Model option row "${optionLabel}" not found in [${optionRows.map((r) => r.textContent).join(', ')}]`,
      );
    }
    clickButton(optionBtn);
    const choices = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.nara-model-subrow'),
    );
    const choiceBtn = choices.find((btn) => btn.textContent?.trim() === choiceLabel);
    if (!choiceBtn) {
      throw new Error(
        `Submenu choice "${choiceLabel}" not found in [${choices.map((c) => c.textContent).join(', ')}]`,
      );
    }
    clickButton(choiceBtn);
  }

  function modelPillText(): string {
    return container.querySelector<HTMLElement>('button.nara-model-pill')?.textContent ?? '';
  }

  function renderModal(props: Partial<React.ComponentProps<typeof NewThreadModal>> = {}): void {
    act(() => {
      root.render(
        <I18nProvider>
          <NewThreadModal
            open={true}
            accountScope="acct-dir-mem"
            runners={runners}
            sendShortcut="⌘Enter"
            onClose={vi.fn()}
            onSubmitDraft={vi.fn()}
            {...props}
          />
        </I18nProvider>,
      );
    });
  }

  it('remembers and restores distinct model, harness, and effort per directory (including Dialogue) across switches and modal reopens', async () => {
    const onSubmitDraft = vi.fn();
    renderModal({ onSubmitDraft });
    await flushMicrotasks();

    // 1. Select /workspace/repo-a -> choose Claude Opus 5.5 + Pi + Low
    await selectWorkdirByText('repo-a');
    selectModelByText('Claude Opus 5.5');
    selectSubmenuOption('Harness', 'Pi');
    selectSubmenuOption('Effort', 'Low');
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');

    // 2. Select /workspace/repo-b -> choose GPT-6.2 Astra + Codex + Extra high
    await selectWorkdirByText('repo-b');
    selectModelByText('GPT-6.2 Astra');
    selectSubmenuOption('Effort', 'Extra high');
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).toContain('Extra high');

    // 3. Select No directory (Dialogue "") -> choose Claude Opus 5.5 + Claude Code + High
    await selectWorkdirByText('No directory');
    selectModelByText('Claude Opus 5.5');
    selectSubmenuOption('Harness', 'Claude Code');
    selectSubmenuOption('Effort', 'High');
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('High');

    // 4. Switch back to repo-a -> restores Claude Opus 5.5 + Pi + Low and submits those exact values
    await selectWorkdirByText('repo-a');
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      executorId: 'dev-mac',
      workingDir: '/workspace/repo-a',
      agentKind: 'pi',
      model: 'claude-opus-5-5',
      effort: 'low',
    });

    // 5. Reopen modal -> restores last directory (repo-a) with its saved Pi/Low;
    //    switching to repo-b restores Codex/xhigh; switching to Dialogue restores Claude Code/high.
    renderModal({ open: false, onSubmitDraft });
    renderModal({ open: true, onSubmitDraft });
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');

    await selectWorkdirByText('repo-b');
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).toContain('Extra high');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(2));
    expect(onSubmitDraft.mock.calls[1]![0]).toMatchObject({
      workingDir: '/workspace/repo-b',
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      effort: 'xhigh',
    });

    renderModal({ open: false, onSubmitDraft });
    renderModal({ open: true, onSubmitDraft });
    await flushMicrotasks();
    await selectWorkdirByText('No directory');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(3));
    expect(onSubmitDraft.mock.calls[2]![0]).toMatchObject({
      workingDir: undefined,
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      effort: 'high',
    });
  });

  it('falls back to the latest local thread for an unseen directory, keeps current model for a brand-new directory, and isolates prefs per device', async () => {
    const onSubmitDraft = vi.fn();
    const existingThreads: UnifiedThread[] = [
      {
        id: 'dev-mac::s-repo-c',
        sessionId: 's-repo-c',
        executorId: 'dev-mac',
        executorName: 'MacBook',
        executorOnline: true,
        title: 'Existing Codex task in repo-c',
        preview: null,
        workingDir: '/workspace/repo-c/.worktrees/feat',
        projectDir: '/workspace/repo-c',
        projectName: 'repo-c',
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: false,
        status: 'active',
        pinned: false,
        running: false,
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];

    // Pre-seed dev-win with its own directory and model selection
    executorPrefsStore.set('dev-win', {
      lastWorkingDir: 'C:\\Work\\Game',
      lastModelByDir: {
        'c:/work/game': {
          itemId: 'model:anthropic:claude-opus-5-5',
          harness: 'pi',
          effort: 'high',
          speed: false,
        },
      },
      updatedAt: 1000,
    });

    renderModal({ threads: existingThreads, onSubmitDraft });
    await flushMicrotasks();

    // Switch to repo-c (no saved pref, has existing Codex/xhigh thread) -> restores GPT-6.2 Astra + Codex + xhigh
    await selectWorkdirByText('repo-c');
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).toContain('Extra high');

    // Switch to repo-new (no saved pref, no threads) -> retains current working selection and persists it on submit
    await selectWorkdirByText('repo-new');
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).toContain('Extra high');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      workingDir: '/workspace/repo-new',
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      effort: 'xhigh',
    });
    expect(executorPrefsStore.get('dev-mac')?.lastModelByDir?.['/workspace/repo-new']).toMatchObject({
      harness: 'codex',
      effort: 'xhigh',
    });

    // Switch device to dev-win -> restores dev-win's saved directory (C:\Work\Game) and its Pi/High selection
    renderModal({ open: false, threads: existingThreads, onSubmitDraft });
    renderModal({ open: true, threads: existingThreads, onSubmitDraft });
    await flushMicrotasks();
    clickButton('button[aria-label="Device"]');
    const winOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.nara-device-popover [role="option"]'),
    ).find((el) => el.textContent?.includes('Workstation'));
    if (!winOption) throw new Error('Workstation option not found');
    clickButton(winOption);
    await flushMicrotasks();

    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('High');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(2));
    expect(onSubmitDraft.mock.calls[1]![0]).toMatchObject({
      executorId: 'dev-win',
      workingDir: 'C:\\Work\\Game',
      agentKind: 'pi',
      model: 'claude-opus-5-5',
      effort: 'high',
    });
  });

  // 用户需求「切换目录导致系统替用户换了模型或思考强度时，仅在发生变化的文字段打一道探照灯高光：
  // 只变模型名时只照亮模型名，只变 thinking effort 时只照亮 effort，两者都变时统一扫过，没变则不提示」。
  // 既有用例只断言选项卡文字，覆盖不到按字段局部高光何时出现与退出。最小失败输入：repo-a/b/c 分别保存
  // 同模型不同 effort 与不同模型同 effort 后依次切换目录。tier：unit（jsdom）。
  it('spotlights only the changed part of the model pill when a directory restores model or effort, and never replays it', async () => {
    const beam = () => container.querySelector<HTMLElement>('button.nara-model-pill .nara-model-pill-cue-beam');
    const cueTargets = () =>
      Array.from(container.querySelectorAll<HTMLElement>('button.nara-model-pill [data-cue-target]')).map(
        (el) => el.getAttribute('data-cue-target'),
      );
    const finishCue = (el: HTMLElement, animationName = 'nara-model-pill-cue-beam') => {
      // jsdom's style object makes React listen for the WebKit-prefixed name.
      act(() => {
        for (const type of ['animationend', 'webkitAnimationEnd']) {
          el.dispatchEvent(
            Object.assign(new Event(type, { bubbles: true }), {
              animationName,
            }),
          );
        }
      });
    };

    renderModal();
    await flushMicrotasks();

    // Picks the user makes themselves, and directories that keep the current model & effort, stay quiet.
    await selectWorkdirByText('repo-a');
    selectModelByText('Claude Opus 5.5');
    selectSubmenuOption('Effort', 'Low');
    await selectWorkdirByText('repo-b');
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(cueTargets()).toEqual([]);
    selectSubmenuOption('Effort', 'High');
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);

    // Switching repo-b (Opus High) -> repo-a (Opus Low): ONLY thinking effort changed.
    await selectWorkdirByText('repo-a');
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');
    expect(cueTargets()).toEqual(['effort']);
    expect(beam()?.closest('.nara-model-pill-effort-segment')).not.toBeNull();
    expect(beam()?.closest('.nara-model-pill-name-segment')).toBeNull();

    // Reopening the composer does not replay a cue from the previous visit.
    renderModal({ open: false });
    renderModal({ open: true });
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);

    // Set repo-c to GPT-6.2 Astra + High (same effort as repo-b, different model).
    await selectWorkdirByText('repo-c');
    selectModelByText('GPT-6.2 Astra');
    selectSubmenuOption('Effort', 'High');
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);

    // Switching repo-c (GPT High) -> repo-b (Opus High): ONLY model name changed.
    await selectWorkdirByText('repo-b');
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('High');
    expect(cueTargets()).toEqual(['model']);
    expect(beam()?.closest('.nara-model-pill-name-segment')).not.toBeNull();

    // The spotlight leaves the pill once its sweep animation finishes.
    finishCue(beam()!);
    expect(cueTargets()).toEqual([]);

    // Switching repo-b (Opus High) -> repo-c (GPT High) -> repo-a (Opus Low): BOTH model and effort changed.
    await selectWorkdirByText('repo-c');
    expect(cueTargets()).toEqual(['model']);
    await selectWorkdirByText('repo-a');
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');
    expect(cueTargets()).toEqual(['both']);
    // Reduced-motion fade animation also cleans up the spotlight on end.
    finishCue(beam()!, 'nara-model-pill-cue-fade');
    expect(cueTargets()).toEqual([]);

    // A directory whose history only arrives after it was picked still spotlights only the part that changed.
    await selectWorkdirByText('No directory');
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');
    expect(cueTargets()).toEqual([]);
    renderModal({
      threads: [
        {
          id: 'dev-mac::s-dialogue',
          sessionId: 's-dialogue',
          executorId: 'dev-mac',
          executorName: 'MacBook',
          executorOnline: true,
          title: 'Existing Claude task in dialogue',
          preview: null,
          workingDir: '',
          projectDir: '',
          projectName: null,
          agentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: false,
          status: 'active',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'none',
          pendingInteractionCount: 0,
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
    });
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('High');
    expect(cueTargets()).toEqual(['effort']);
  });

  // codex review：同模型同思考强度下仅 speed 在 Standard / Fast 之间切换时，切到 Fast 应提示 speed 图标，
  // 切回 Standard（speed 图标消失）不应静默丢提示，而应回退照亮模型名。
  // 最小失败输入：repo-a 存 Fast、repo-b 存 Standard，来回切换目录。tier：unit（jsdom）。
  it('cues the speed badge when a directory enables Fast and falls back to the model name when restoring Standard', async () => {
    const baseMeta = makeRunnerMeta('dev-mac', ['/workspace/repo-a', '/workspace/repo-b']);
    metaByDevice.set('dev-mac', {
      ...baseMeta,
      providers: baseMeta.providers.map((p) =>
        p.id === 'anthropic'
          ? {
              ...p,
              models: {
                ...p.models,
                'claude-code': p.models['claude-code']!.map((m) => ({
                  ...m,
                  supportsFastMode: true,
                })),
              },
            }
          : p,
      ),
    });
    const cueTargets = () =>
      Array.from(container.querySelectorAll<HTMLElement>('button.nara-model-pill [data-cue-target]')).map(
        (el) => el.getAttribute('data-cue-target'),
      );

    renderModal();
    await flushMicrotasks();

    await selectWorkdirByText('repo-a');
    selectModelByText('Claude Opus 5.5');
    selectSubmenuOption('Speed', 'Fast');
    await selectWorkdirByText('repo-b');
    selectSubmenuOption('Speed', 'Standard');
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);

    // Standard -> Fast: only the speed badge lights up.
    await selectWorkdirByText('repo-a');
    expect(cueTargets()).toEqual(['speed']);
    const speedBadge = container.querySelector<HTMLElement>('button.nara-model-pill [data-cue-target="speed"]');
    act(() => {
      for (const type of ['animationend', 'webkitAnimationEnd']) {
        speedBadge!.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), {
            animationName: 'nara-model-pill-cue-speed',
          }),
        );
      }
    });
    expect(cueTargets()).toEqual([]);

    // Fast -> Standard: speed badge is gone, so the spotlight falls back to the model name.
    await selectWorkdirByText('repo-b');
    expect(cueTargets()).toEqual(['model']);

    // Opening the model picker clears an active cue, and a manual pick while open never inherits one.
    ensureModelPopoverOpen();
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);
    selectSubmenuOption('Effort', 'Low');
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);

    // Same visible model name across different harnesses (Claude Code High -> Pi Low) spotlights
    // only the effort text that actually changed.
    await selectWorkdirByText('repo-a');
    selectSubmenuOption('Harness', 'Pi');
    selectSubmenuOption('Effort', 'Low');
    await selectWorkdirByText('repo-b');
    selectSubmenuOption('Harness', 'Claude Code');
    selectSubmenuOption('Effort', 'High');
    selectSubmenuOption('Speed', 'Standard');
    await flushMicrotasks();
    await selectWorkdirByText('repo-a');
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');
    expect(cueTargets()).toEqual(['effort']);

    // Batched directory history updates arriving while the model picker is open coalesce against
    // the pre-open baseline (Opus Low -> Opus High -> GPT High) and spotlight both on close.
    await selectWorkdirByText('No directory');
    ensureModelPopoverOpen();
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);
    renderModal({
      threads: [
        {
          id: 'dev-mac::s-dialogue-deferred-1',
          sessionId: 's-dialogue-deferred-1',
          executorId: 'dev-mac',
          executorName: 'MacBook',
          executorOnline: true,
          title: 'Deferred history batch 1 while picker open',
          preview: null,
          workingDir: '',
          projectDir: '',
          projectName: null,
          agentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: false,
          status: 'active',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'none',
          pendingInteractionCount: 0,
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
    });
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);
    renderModal({
      threads: [
        {
          id: 'dev-mac::s-dialogue-deferred-2',
          sessionId: 's-dialogue-deferred-2',
          executorId: 'dev-mac',
          executorName: 'MacBook',
          executorOnline: true,
          title: 'Deferred history batch 2 while picker open',
          preview: null,
          workingDir: '',
          projectDir: '',
          projectName: null,
          agentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'high',
          fastMode: false,
          status: 'active',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'none',
          pendingInteractionCount: 0,
          createdAt: 2000,
          updatedAt: 3000,
        },
      ],
    });
    await flushMicrotasks();
    expect(cueTargets()).toEqual([]);
    // Closing the model picker without picking spotlights both the model name and effort change.
    clickButton('button.nara-model-pill');
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).toContain('High');
    expect(cueTargets()).toEqual(['both']);
  });

  // PR #131 review：选过目录后设备被自动换掉（当前设备下线），新设备带来的模型不是目录切换的结果，
  // 不应提示。最小失败输入：在 dev-mac 选目录后从设备列表移除 dev-mac。tier：unit（jsdom）。
  it('does not cue the model pill when the device changes under a picked directory', async () => {
    executorPrefsStore.set('dev-win', {
      lastWorkingDir: 'C:\\Work\\Game',
      lastModelByDir: {
        'c:/work/game': {
          itemId: 'model:openai:gpt-6.2-astra',
          harness: 'codex',
          effort: 'xhigh',
          speed: false,
        },
      },
      updatedAt: 1000,
    });
    renderModal();
    await flushMicrotasks();
    await selectWorkdirByText('repo-a');
    selectModelByText('Claude Opus 5.5');
    selectSubmenuOption('Effort', 'Low');
    await selectWorkdirByText('repo-b');
    selectSubmenuOption('Effort', 'High');
    // Trigger an active effort-only spotlight right before the Runner goes offline.
    await selectWorkdirByText('repo-a');
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(container.querySelector('button.nara-model-pill [data-cue-target="effort"]')).not.toBeNull();

    renderModal({ runners: [runners[1]!] });
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(container.querySelector('button.nara-model-pill [data-cue-target]')).toBeNull();
  });

  it('re-matches newer directory thread history once full catalog arrives and avoids syncing unrelated device fallback on device switch', async () => {
    // Stage 1: dev-mac snapshot initially lacks OpenAI/Codex (only Claude available).
    const baseFullMeta = makeRunnerMeta('dev-mac', ['/workspace/repo-c']);
    const partialMeta: RunnerMetaResponse = {
      ...baseFullMeta,
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      providers: [baseFullMeta.providers[0]!],
    };
    metaByDevice.set('dev-mac', partialMeta);

    let eventListener: ((ev: { type: string; data: { deviceId: string } }) => void) | null = null;
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      eventListener = cb as unknown as typeof eventListener;
      return () => {
        eventListener = null;
      };
    });

    // Two threads in /workspace/repo-c: older Claude (matches Stage 1) and newer Codex (only matches Stage 2).
    const threads: UnifiedThread[] = [
      {
        id: 'dev-mac::s-old',
        sessionId: 's-old',
        executorId: 'dev-mac',
        executorName: 'MacBook',
        executorOnline: true,
        title: 'Older Claude task',
        preview: null,
        workingDir: '/workspace/repo-c',
        projectDir: '/workspace/repo-c',
        projectName: 'repo-c',
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'low',
        fastMode: false,
        status: 'active',
        pinned: false,
        running: false,
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: 'dev-mac::s-new',
        sessionId: 's-new',
        executorId: 'dev-mac',
        executorName: 'MacBook',
        executorOnline: true,
        title: 'Newer Codex task',
        preview: null,
        workingDir: '/workspace/repo-c',
        projectDir: '/workspace/repo-c',
        projectName: 'repo-c',
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: false,
        status: 'active',
        pinned: false,
        running: false,
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: 2000,
        updatedAt: 2000,
      },
    ];

    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-c',
      updatedAt: 1000,
    });
    // dev-win has an executor-wide lastModel, no per-dir pref for C:\Work\Game, and no cached meta yet
    executorPrefsStore.set('dev-win', {
      lastWorkingDir: 'C:\\Work\\Game',
      lastModel: {
        itemId: 'model:anthropic:claude-opus-5-5',
        harness: 'claude-code',
        effort: 'low',
        speed: false,
      },
      updatedAt: 1000,
    });
    metaByDevice.delete('dev-win');
    vi.spyOn(api, 'peekCachedRunnerMeta').mockReturnValue(null);
    vi.spyOn(api, 'getCachedRunnerMeta').mockResolvedValue(null);
    vi.spyOn(api, 'getRunnerMeta').mockResolvedValue(makeRunnerMeta('dev-win', ['C:\\Work\\Game']));

    renderModal({ threads });
    await flushMicrotasks();

    // Stage 1 matched older local thread (Claude Opus 5.5 / Low)
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');

    // Stage 2 full catalog arrives -> upgrades to newer Codex/xhigh thread
    metaByDevice.set('dev-mac', baseFullMeta);
    act(() => {
      eventListener?.({ type: 'device-config', data: { deviceId: 'dev-mac' } });
    });
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).toContain('Extra high');

    // Switching to dev-win while a draft is active must NOT sync dev-win's unrelated executor fallback
    // into newThreadDraftStore as an explicit model selection.
    clickButton('button[aria-label="Device"]');
    const winOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.nara-device-popover [role="option"]'),
    ).find((el) => el.textContent?.includes('Workstation'));
    if (!winOption) throw new Error('Workstation option not found');
    clickButton(winOption);
    await flushMicrotasks();

    expect(newThreadDraftStore.getDraft('acct-dir-mem')).toMatchObject({
      executorId: 'dev-win',
      workingDir: 'C:\\Work\\Game',
      modelSelection: null,
    });
  });

  it('drops a computer-wide default that turns out to be a signed-out login on another computer', async () => {
    const full = makeRunnerMeta('dev-mac', ['/workspace/repo-a']);
    const signedOut = {
      ...(full.providers[0] as Record<string, unknown>),
      connected: false,
      subscriptionAccount: { source: 'oauth', reconnectRequired: true },
    };
    const localOnly: RunnerMetaResponse = {
      ...full,
      providers: [signedOut, full.providers[1]!],
    };
    metaByDevice.set('dev-mac', localOnly);
    let eventListener: ((ev: { type: string; data: { deviceId: string } }) => void) | null = null;
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      eventListener = cb as unknown as typeof eventListener;
      return () => {
        eventListener = null;
      };
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      lastModel: {
        itemId: 'remote:peer:anthropic:claude-opus-5-5',
        harness: 'claude-code',
        effort: 'medium',
        speed: false,
      },
      updatedAt: 1000,
    });

    renderModal({ threads: [] });
    await flushMicrotasks();
    act(() => {
      newThreadDraftStore.updateDraft('acct-dir-mem', {
        prompt: 'draft typed before discovery',
        executorId: 'dev-mac',
        modelSelection: {
          itemId: 'remote:peer:anthropic:claude-opus-5-5',
          harness: 'claude-code',
          effort: 'medium',
          speed: false,
        },
      });
    });

    metaByDevice.set('dev-mac', {
      ...localOnly,
      remoteCatalogs: [
        {
          deviceId: 'peer',
          deviceName: 'Peer',
          providers: [{ ...(full.providers[0] as Record<string, unknown>), remoteInvocationEnabled: true }],
          pluginEngines: [],
        },
      ],
    });
    act(() => {
      eventListener?.({ type: 'device-config', data: { deviceId: 'dev-mac' } });
    });
    await flushMicrotasks();

    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).not.toContain('Claude Opus 5.5');
    expect(newThreadDraftStore.getDraft('acct-dir-mem').modelSelection?.itemId).not.toBe(
      'remote:peer:anthropic:claude-opus-5-5',
    );
  });

  it('does not carry another computer copy of a signed-out login into a directory with no model of its own', async () => {
    const full = makeRunnerMeta('dev-mac', ['/workspace/repo-a', '/workspace/repo-b']);
    metaByDevice.set('dev-mac', {
      ...full,
      providers: [
        {
          ...(full.providers[0] as Record<string, unknown>),
          connected: false,
          subscriptionAccount: { source: 'oauth', reconnectRequired: true },
        },
        full.providers[1]!,
      ],
      remoteCatalogs: [
        {
          deviceId: 'peer',
          deviceName: 'Peer',
          providers: [{ ...(full.providers[0] as Record<string, unknown>), remoteInvocationEnabled: true }],
          pluginEngines: [],
        },
      ],
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      lastModelByDir: {
        '/workspace/repo-a': {
          itemId: 'remote:peer:anthropic:claude-opus-5-5',
          harness: 'claude-code',
          effort: 'medium',
          speed: false,
        },
      },
      updatedAt: 1000,
    });

    renderModal({ threads: [] });
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');

    await selectWorkdirByText('repo-b');
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(newThreadDraftStore.getDraft('acct-dir-mem')?.modelSelection?.itemId).not.toBe(
      'remote:peer:anthropic:claude-opus-5-5',
    );
  });

  it('does not restore an automatic peer default as the user choice after a reload', async () => {
    const full = makeRunnerMeta('dev-mac', ['/workspace/repo-a', '/workspace/repo-b']);
    const localOnly: RunnerMetaResponse = {
      ...full,
      providers: [
        {
          ...(full.providers[0] as Record<string, unknown>),
          connected: false,
          subscriptionAccount: { source: 'oauth', reconnectRequired: true },
        },
        full.providers[1]!,
      ],
    };
    metaByDevice.set('dev-mac', localOnly);
    let eventListener: ((ev: { type: string; data: { deviceId: string } }) => void) | null = null;
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      eventListener = cb as unknown as typeof eventListener;
      return () => {
        eventListener = null;
      };
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      lastModel: {
        itemId: 'remote:peer:anthropic:claude-opus-5-5',
        harness: 'claude-code',
        effort: 'medium',
        speed: false,
      },
      updatedAt: 1000,
    });

    renderModal({ threads: [] });
    await flushMicrotasks();
    await selectWorkdirByText('repo-b');
    expect(newThreadDraftStore.getDraft('acct-dir-mem').modelSelection?.itemId).not.toBe(
      'remote:peer:anthropic:claude-opus-5-5',
    );

    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    renderModal({ threads: [] });
    await flushMicrotasks();

    metaByDevice.set('dev-mac', {
      ...localOnly,
      remoteCatalogs: [
        {
          deviceId: 'peer',
          deviceName: 'Peer',
          providers: [{ ...(full.providers[0] as Record<string, unknown>), remoteInvocationEnabled: true }],
          pluginEngines: [],
        },
      ],
    });
    act(() => {
      eventListener?.({ type: 'device-config', data: { deviceId: 'dev-mac' } });
    });
    await flushMicrotasks();

    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).not.toContain('Claude Opus 5.5');
  });

  it('drops a carried peer copy when another tab moves the draft to a directory with no model', async () => {
    const full = makeRunnerMeta('dev-mac', ['/workspace/repo-a', '/workspace/repo-b']);
    metaByDevice.set('dev-mac', {
      ...full,
      providers: [
        {
          ...(full.providers[0] as Record<string, unknown>),
          connected: false,
          subscriptionAccount: { source: 'oauth', reconnectRequired: true },
        },
        full.providers[1]!,
      ],
      remoteCatalogs: [
        {
          deviceId: 'peer',
          deviceName: 'Peer',
          providers: [{ ...(full.providers[0] as Record<string, unknown>), remoteInvocationEnabled: true }],
          pluginEngines: [],
        },
      ],
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      lastModelByDir: {
        '/workspace/repo-a': {
          itemId: 'remote:peer:anthropic:claude-opus-5-5',
          harness: 'claude-code',
          effort: 'medium',
          speed: false,
        },
      },
      updatedAt: 1000,
    });

    renderModal({ threads: [], accountScope: 'acct-other-tab' });
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');

    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-other-tab', {
        schemaVersion: 1,
        prompt: 'moved in another tab',
        executorId: 'dev-mac',
        workingDir: '/workspace/repo-b',
        modelSelection: null,
        attachments: [],
        serverRev: 1,
        updatedAt: Date.now() + 1000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');
  });

  it('keeps the default that replaced a carried peer copy automatic across a reopen', async () => {
    const full = makeRunnerMeta('dev-mac', ['/workspace/repo-a', '/workspace/repo-b']);
    metaByDevice.set('dev-mac', {
      ...full,
      providers: [
        {
          ...(full.providers[0] as Record<string, unknown>),
          connected: false,
          subscriptionAccount: { source: 'oauth', reconnectRequired: true },
        },
        full.providers[1]!,
      ],
      remoteCatalogs: [
        {
          deviceId: 'peer',
          deviceName: 'Peer',
          providers: [{ ...(full.providers[0] as Record<string, unknown>), remoteInvocationEnabled: true }],
          pluginEngines: [],
        },
      ],
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      lastModelByDir: {
        '/workspace/repo-a': {
          itemId: 'remote:peer:anthropic:claude-opus-5-5',
          harness: 'claude-code',
          effort: 'medium',
          speed: false,
        },
      },
      updatedAt: 1000,
    });

    renderModal({ threads: [] });
    await flushMicrotasks();
    await selectWorkdirByText('repo-b');
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).not.toContain('Extra high');

    renderModal({ threads: [], open: false });
    await flushMicrotasks();
    renderModal({ threads: [] });
    await flushMicrotasks();

    const history: UnifiedThread = {
      id: 'dev-mac::s-b',
      sessionId: 's-b',
      executorId: 'dev-mac',
      executorName: 'MacBook',
      executorOnline: true,
      title: 'Codex task in repo-b',
      preview: null,
      workingDir: '/workspace/repo-b',
      projectDir: '/workspace/repo-b',
      projectName: 'repo-b',
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      providerId: 'openai',
      effort: 'xhigh',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: 3000,
      updatedAt: 3000,
    };
    renderModal({ threads: [history] });
    await flushMicrotasks();
    expect(modelPillText()).toContain('Extra high');
    expect(newThreadDraftStore.getDraft('acct-dir-mem').modelSelection).toBeNull();
  });

  it('rechecks a directory-history peer route after a reopen', async () => {
    const full = makeRunnerMeta('dev-mac', ['/workspace/repo-a', '/workspace/repo-b']);
    const peerCatalogs = [
      {
        deviceId: 'peer',
        deviceName: 'Peer',
        providers: [{ ...(full.providers[0] as Record<string, unknown>), remoteInvocationEnabled: true }],
        pluginEngines: [],
      },
    ];
    metaByDevice.set('dev-mac', { ...full, remoteCatalogs: peerCatalogs });
    executorPrefsStore.set('dev-mac', { lastWorkingDir: '/workspace/repo-a', updatedAt: 1000 });
    const history: UnifiedThread = {
      id: 'dev-mac::s-peer',
      sessionId: 's-peer',
      executorId: 'dev-mac',
      executorName: 'MacBook',
      executorOnline: true,
      title: 'Peer task in repo-b',
      preview: null,
      workingDir: '/workspace/repo-b',
      projectDir: '/workspace/repo-b',
      projectName: 'repo-b',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: 'peer',
      effort: 'medium',
      fastMode: false,
      status: 'active',
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none',
      pendingInteractionCount: 0,
      createdAt: 3000,
      updatedAt: 3000,
    };

    renderModal({ threads: [history] });
    await flushMicrotasks();
    await selectWorkdirByText('repo-b');
    expect(modelPillText()).toContain('Claude Opus 5.5');

    renderModal({ threads: [history], open: false });
    await flushMicrotasks();
    metaByDevice.set('dev-mac', {
      ...full,
      providers: [
        {
          ...(full.providers[0] as Record<string, unknown>),
          connected: false,
          subscriptionAccount: { source: 'oauth', reconnectRequired: true },
        },
        full.providers[1]!,
      ],
      remoteCatalogs: peerCatalogs,
    });
    renderModal({ threads: [history] });
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');
  });

  it('rechecks a picked peer carried into a new directory after a reopen', async () => {
    const full = makeRunnerMeta('dev-mac', ['/workspace/repo-a', '/workspace/repo-b']);
    const peerCatalogs = [
      {
        deviceId: 'peer',
        deviceName: 'Peer',
        providers: [{ ...(full.providers[0] as Record<string, unknown>), remoteInvocationEnabled: true }],
        pluginEngines: [],
      },
    ];
    metaByDevice.set('dev-mac', { ...full, remoteCatalogs: peerCatalogs });
    executorPrefsStore.set('dev-mac', { lastWorkingDir: '/workspace/repo-a', updatedAt: 1000 });

    renderModal({ threads: [] });
    await flushMicrotasks();
    ensureModelPopoverOpen();
    const peerRow = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.nara-model-popover [role="option"]'),
    ).find((el) => el.textContent?.includes('Claude Opus 5.5') && el.textContent.includes('Peer'));
    if (!peerRow) throw new Error('Peer row not found');
    clickButton(peerRow);
    await flushMicrotasks();
    await selectWorkdirByText('repo-b');
    expect(modelPillText()).toContain('Claude Opus 5.5');

    renderModal({ threads: [], open: false });
    await flushMicrotasks();
    metaByDevice.set('dev-mac', {
      ...full,
      providers: [
        {
          ...(full.providers[0] as Record<string, unknown>),
          connected: false,
          subscriptionAccount: { source: 'oauth', reconnectRequired: true },
        },
        full.providers[1]!,
      ],
      remoteCatalogs: peerCatalogs,
    });
    renderModal({ threads: [] });
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');
  });

  it('re-matches directory thread history when threads arrive after catalog and resets model when a synced draft switches directory without modelSelection', async () => {
    // Seed saved preference for repo-a (Claude Opus / Pi / Low) and executor fallback (Claude / Low)
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-c',
      lastModel: {
        itemId: 'model:anthropic:claude-opus-5-5',
        harness: 'claude-code',
        effort: 'low',
        speed: false,
      },
      lastModelByDir: {
        '/workspace/repo-a': {
          itemId: 'model:anthropic:claude-opus-5-5',
          harness: 'pi',
          effort: 'low',
          speed: false,
        },
      },
      updatedAt: 1000,
    });

    // 1. Open modal while catalog is already cached on dev-mac, but `threads` is still empty
    renderModal({ threads: [] });
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');

    // 2. `threads` arrives with a Codex/xhigh thread in /workspace/repo-c -> modal upgrades from fallback
    const syncedThreads: UnifiedThread[] = [
      {
        id: 'dev-mac::s-late',
        sessionId: 's-late',
        executorId: 'dev-mac',
        executorName: 'MacBook',
        executorOnline: true,
        title: 'Late-arriving Codex task',
        preview: null,
        workingDir: '/workspace/repo-c',
        projectDir: '/workspace/repo-c',
        projectName: 'repo-c',
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: false,
        status: 'active',
        pinned: false,
        running: false,
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: 2000,
        updatedAt: 2000,
      },
    ];
    renderModal({ threads: syncedThreads });
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).toContain('Extra high');

    // 3. Receive a synced draft on the same executor switching workingDir to /workspace/repo-a
    //    with `modelSelection: null` -> must apply repo-a's saved Pi/Low instead of keeping Codex/xhigh.
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'synced prompt',
        executorId: 'dev-mac',
        workingDir: '/workspace/repo-a',
        modelSelection: null,
        attachments: [],
        serverRev: 1,
        updatedAt: Date.now() + 1000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).toContain('Low');
  });

  // Test value:
  // - Production entry & observable result: `NewThreadModal` permission menu visibility, submission `permissionMode`, and per-directory permission memory across directory switches and reopens.
  // - Rule basis: Default `auto` hides the composer permission menu and submits `auto`; non-auto defaults reveal the compact icon menu and remember permission mode per working directory alongside model/harness/effort.
  // - Coverage gap: Existing NewThreadModal tests only covered model/harness/effort per directory and did not verify permission menu visibility or per-directory permission persistence.
  // - Minimal failing input: Rendering with `defaultPermissionMode="auto"` showing the permission icon, or switching from `repo-a` (`ask`) to `repo-b` (`bypassPermissions`) losing the per-directory permission mode.
  // - Tier: unit
  it('hides permission menu under auto default and remembers per-directory permission mode when non-auto default is active', async () => {
    const onSubmitDraft = vi.fn();

    // 1. Default `auto`: no permission icon trigger, submits `permissionMode: 'auto'`.
    renderModal({ onSubmitDraft, defaultPermissionMode: 'auto' });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="nara-permission-trigger"]')).toBeNull();
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      permissionMode: 'auto',
    });

    // 2. Non-auto default (`bypassPermissions`): icon menu appears, and distinct permissions per directory are remembered.
    onSubmitDraft.mockClear();
    const createThreadSpy = vi
      .spyOn(api, 'createThread')
      .mockImplementation(async (payload) => ({
        threadId: `${payload.executorId}::created`,
        executorId: payload.executorId,
        sessionId: 'created',
      }));
    renderModal({ open: true, onSubmitDraft: undefined, defaultPermissionMode: 'bypassPermissions' });
    await flushMicrotasks();

    await selectWorkdirByText('repo-a');
    const permTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(permTrigger).not.toBeNull();
    expect(permTrigger!.getAttribute('aria-label')).toContain('Full access');

    clickButton(permTrigger!);
    await flushMicrotasks();
    clickButton('[data-permission-mode="ask"]');
    await flushMicrotasks();
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Default permissions');
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionMode).toBeUndefined();

    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(createThreadSpy).toHaveBeenCalledTimes(1));
    expect(createThreadSpy.mock.calls[0]![0]).toMatchObject({
      workingDir: '/workspace/repo-a',
      permissionMode: 'ask',
    });

    renderModal({ open: true, onSubmitDraft: undefined, defaultPermissionMode: 'bypassPermissions' });
    await flushMicrotasks();
    await selectWorkdirByText('repo-b');
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Full access');
    clickButton('[data-testid="nara-permission-trigger"]');
    await flushMicrotasks();
    clickButton('[data-permission-mode="acceptEdits"]');
    await flushMicrotasks();
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(createThreadSpy).toHaveBeenCalledTimes(2));
    expect(createThreadSpy.mock.calls[1]![0]).toMatchObject({
      workingDir: '/workspace/repo-b',
      permissionMode: 'acceptEdits',
    });

    renderModal({ open: false, onSubmitDraft, defaultPermissionMode: 'bypassPermissions' });
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'bypassPermissions' });
    await flushMicrotasks();
    await selectWorkdirByText('repo-a');
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Default permissions');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      workingDir: '/workspace/repo-a',
      permissionMode: 'ask',
    });

    renderModal({ open: false, onSubmitDraft, defaultPermissionMode: 'bypassPermissions' });
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'bypassPermissions' });
    await flushMicrotasks();
    await selectWorkdirByText('repo-b');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(2));
    expect(onSubmitDraft.mock.calls[1]![0]).toMatchObject({
      workingDir: '/workspace/repo-b',
      permissionMode: 'acceptEdits',
    });
  });

  // Test value:
  // - Production entry & observable result: `NewThreadModal` stability on late `threads` history sync and synced draft explicit `permissionMode` preservation across browsers.
  // - Rule basis: High-risk authorization rule (late history sync must never silently elevate an open draft to Full access) and cross-device continuity (resuming a synced draft preserves its explicit permission mode even on a browser whose default is `auto`).
  // - Coverage gap: Prior tests did not cover asynchronous thread-list arrival after modal open or synced draft permission restoration under `auto` default.
  // - Minimal failing input: Opening modal under `ask` default with empty `threads` and receiving a historical `bypassPermissions` thread; or resuming a synced draft with `permissionMode: 'ask'` under `defaultPermissionMode="auto"`.
  // - Tier: unit
  it('keeps open draft permission stable on late history sync and preserves explicit synced draft permission', async () => {
    const onSubmitDraft = vi.fn();
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      updatedAt: 1,
    });

    // 1. Open with default `ask` and empty threads (cold boot before history sync finishes).
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'ask', threads: [] });
    await flushMicrotasks();
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Default permissions');

    // Late thread-list sync arrives with an older Full access thread in the same directory:
    // must NOT silently elevate the open draft to `bypassPermissions`.
    renderModal({
      open: true,
      onSubmitDraft,
      defaultPermissionMode: 'ask',
      threads: [
        {
          id: 'dev-mac::old-full',
          sessionId: 'old-full',
          executorId: 'dev-mac',
          executorName: 'MacBook',
          executorOnline: true,
          title: 'Old Full access task',
          preview: null,
          workingDir: '/workspace/repo-a',
          projectDir: '/workspace/repo-a',
          projectName: 'repo-a',
          agentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: false,
          permissionMode: 'bypassPermissions',
          status: 'active',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'none',
          pendingInteractionCount: 0,
          createdAt: 2000,
          updatedAt: 2000,
        },
      ],
    });
    await flushMicrotasks();
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Default permissions');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      permissionMode: 'ask',
    });

    // 2. Synced cloud draft with an explicit `ask` permission resumed on a browser with `auto` default:
    // preserves `ask` and exposes the permission trigger so it won't silently submit under `auto`.
    onSubmitDraft.mockClear();
    executorPrefsStore.delete('dev-mac');
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'auto', threads: [] });
    await flushMicrotasks();
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'continue synced work',
        executorId: 'dev-mac',
        workingDir: '/workspace/repo-a',
        modelSelection: null,
        permissionMode: 'ask',
        attachments: [],
        serverRev: 2,
        updatedAt: Date.now() + 2000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    const resumedTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(resumedTrigger).not.toBeNull();
    expect(resumedTrigger!.getAttribute('aria-label')).toContain('Default permissions');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      workingDir: '/workspace/repo-a',
      permissionMode: 'ask',
    });

    // 3. Fallback rule: under `defaultPermissionMode="auto"`, if the selected engine does not
    // support `auto` (e.g. an ACP engine offering only ask/plan/bypassPermissions), NewThreadModal
    // must still show the permission icon so the user can see and change it before sending.
    onSubmitDraft.mockClear();
    newThreadDraftStore.clearDraft('acct-dir-mem');
    const baseMacMeta = metaByDevice.get('dev-mac')!;
    metaByDevice.set('dev-mac', {
      ...baseMacMeta,
      pluginEngines: [
        {
          ghostId: 'antigravity',
          providerId: 'acp-plugin:antigravity:acp',
          name: 'Antigravity',
          status: 'ready',
          defaultPermissionMode: 'ask',
          permissionModes: ['ask', 'plan', 'bypassPermissions'],
          models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
        },
      ],
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      lastModelByDir: {
        '/workspace/repo-a': {
          itemId: 'plugin:acp-plugin:antigravity:acp:gemini-4-neon',
          harness: 'acp',
          effort: '',
          speed: false,
        },
      },
      updatedAt: 2,
    });
    renderModal({ open: false, onSubmitDraft, defaultPermissionMode: 'auto', threads: [] });
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'auto', threads: [] });
    await flushMicrotasks();
    const acpFallbackTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(acpFallbackTrigger).not.toBeNull();
    expect(acpFallbackTrigger!.getAttribute('aria-label')).toContain('Default permissions');
    clickButton(acpFallbackTrigger!);
    await flushMicrotasks();
    clickButton('[data-permission-mode="bypassPermissions"]');
    await flushMicrotasks();
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      permissionMode: 'bypassPermissions',
    });
  });

  // Test value:
  // - Production entry & observable result: `NewThreadModal` opened with `preferredExecutorId` + `preferredWorkingDir` (from a sidebar project header icon) preselects that project's directory and per-directory saved model, resists stale cloud draft overwrites for another directory, submits to the targeted project, and does not clobber the global default directory if dismissed without sending.
  // - Rule basis: Project-scoped new-thread launch from `ThreadSidebar` without corrupting saved drafts or leaking paths across Runners.
  // - Coverage gap: Existing NewThreadModal tests only exercised manual `WorkdirPicker` switches and `restoreDraft`, never `preferredWorkingDir` prefill or interaction with an existing draft from another directory.
  // - Minimal failing input: Opening `NewThreadModal` with `preferredExecutorId="dev-mac"` and `preferredWorkingDir="/workspace/repo-b"` while a synced draft and saved default point at `/workspace/repo-a`.
  // - Tier: unit
  it('prefills preferredWorkingDir with its per-directory model, resists stale cloud draft overrides, and leaves default directory intact on dismiss', async () => {
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      lastModelByDir: {
        '/workspace/repo-a': {
          itemId: 'model:anthropic:claude-opus-5-5',
          harness: 'pi',
          effort: 'low',
          speed: false,
        },
        '/workspace/repo-b': {
          itemId: 'model:openai:gpt-6.2-astra',
          harness: 'codex',
          effort: 'xhigh',
          speed: false,
        },
      },
      updatedAt: 10,
    });
    const prevDraft = newThreadDraftStore.getDraft('acct-dir-mem');
    const baseDraftTs = Math.max(Date.now(), prevDraft.updatedAt);
    const baseServerRev = prevDraft.serverRev;
    newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
      schemaVersion: 1,
      prompt: 'keep global draft',
      executorId: 'dev-mac',
      workingDir: '/workspace/repo-a',
      modelSelection: {
        itemId: 'model:anthropic:claude-opus-5-5',
        harness: 'pi',
        effort: 'low',
        speed: false,
      },
      permissionMode: null,
      attachments: [],
      serverRev: baseServerRev + 1,
      updatedAt: baseDraftTs + 1000,
      cleared: false,
    });

    const onSubmitDraft = vi.fn();
    renderModal({
      open: true,
      preferredExecutorId: 'dev-mac',
      preferredWorkingDir: '/workspace/repo-b',
      onSubmitDraft,
    });
    await flushMicrotasks();

    const workdirPillText = () =>
      container.querySelector<HTMLElement>('button[aria-label="Project directory"]')?.textContent ?? '';

    // Directory pill shows repo-b and model pill loads repo-b's saved model (not repo-a's draft model)
    expect(workdirPillText()).toContain('repo-b');
    expect(modelPillText()).toContain('GPT-6.2 Astra');
    expect(modelPillText()).toContain('Extra high');

    // A late cloud draft sync for repo-a must not hijack the explicitly chosen project target
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'keep global draft v2',
        executorId: 'dev-mac',
        workingDir: '/workspace/repo-a',
        modelSelection: {
          itemId: 'model:anthropic:claude-opus-5-5',
          harness: 'pi',
          effort: 'low',
          speed: false,
        },
        permissionMode: null,
        attachments: [],
        serverRev: baseServerRev + 2,
        updatedAt: baseDraftTs + 2000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    expect(workdirPillText()).toContain('repo-b');
    expect(modelPillText()).toContain('GPT-6.2 Astra');

    // Closing without submitting and reopening globally restores the original saved/draft directory (repo-a)
    renderModal({
      open: false,
      preferredExecutorId: null,
      preferredWorkingDir: null,
      onSubmitDraft,
    });
    await flushMicrotasks();
    renderModal({
      open: true,
      preferredExecutorId: null,
      preferredWorkingDir: null,
      onSubmitDraft,
    });
    await flushMicrotasks();
    expect(workdirPillText()).toContain('repo-a');

    // Reopening for repo-b and submitting creates the thread in repo-b with repo-b's model
    // while leaving the untouched global draft for repo-a intact
    renderModal({
      open: false,
      preferredExecutorId: null,
      preferredWorkingDir: null,
      onSubmitDraft,
    });
    await flushMicrotasks();
    renderModal({
      open: true,
      preferredExecutorId: 'dev-mac',
      preferredWorkingDir: '/workspace/repo-b',
      onSubmitDraft,
    });
    await flushMicrotasks();
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      executorId: 'dev-mac',
      workingDir: '/workspace/repo-b',
      agentKind: 'codex',
      model: 'gpt-6.2-astra',
      effort: 'xhigh',
    });
    expect(newThreadDraftStore.getDraft('acct-dir-mem').workingDir).toBe('/workspace/repo-a');

    // Cross-runner project launch: opening for dev-win skips loading dev-mac, preserves the
    // saved default Runner (dev-mac) after dismiss, and never falls back when target Runner is offline.
    localStorage.setItem('nara_last_executor_id', 'dev-mac');
    newThreadDraftStore.clearDraft('acct-dir-mem');
    const retainSpy = vi.mocked(api.retainDeviceConfig);
    renderModal({
      open: false,
      preferredExecutorId: null,
      preferredWorkingDir: null,
      onSubmitDraft,
    });
    await flushMicrotasks();
    retainSpy.mockClear();

    renderModal({
      open: true,
      preferredExecutorId: 'dev-win',
      preferredWorkingDir: 'C:\\Work\\Game',
      onSubmitDraft,
    });
    await flushMicrotasks();
    expect(retainSpy).toHaveBeenCalledWith('dev-win');
    expect(retainSpy).not.toHaveBeenCalledWith('dev-mac');
    expect(workdirPillText()).toContain('Game');

    // Dismissing dev-win without submitting restores saved Runner dev-mac on the next global open
    renderModal({
      open: false,
      preferredExecutorId: null,
      preferredWorkingDir: null,
      onSubmitDraft,
    });
    await flushMicrotasks();
    renderModal({
      open: true,
      preferredExecutorId: null,
      preferredWorkingDir: null,
      onSubmitDraft,
    });
    await flushMicrotasks();
    expect(
      container.querySelector<HTMLElement>('button[aria-label="Device"]')?.textContent,
    ).toContain('MacBook');

    // If the explicit project Runner is offline, the modal must stay unsendable instead of falling back
    renderModal({
      open: false,
      preferredExecutorId: null,
      preferredWorkingDir: null,
      onSubmitDraft,
    });
    await flushMicrotasks();
    renderModal({
      open: true,
      runners: runners.map((r) => (r.deviceId === 'dev-win' ? { ...r, online: false } : r)),
      preferredExecutorId: 'dev-win',
      preferredWorkingDir: 'C:\\Work\\Game',
      onSubmitDraft,
    });
    await flushMicrotasks();
    expect(
      container.querySelector<HTMLButtonElement>('.nara-send-circle')?.disabled,
    ).toBe(true);

    // Manual Runner switch inside a project launch must survive subsequent online Runner list changes
    renderModal({
      open: false,
      preferredExecutorId: null,
      preferredWorkingDir: null,
      onSubmitDraft,
    });
    await flushMicrotasks();
    renderModal({
      open: true,
      preferredExecutorId: 'dev-win',
      preferredWorkingDir: 'C:\\Work\\Game',
      onSubmitDraft,
    });
    await flushMicrotasks();
    clickButton('button[aria-label="Device"]');
    await flushMicrotasks();
    const macDeviceOpt = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((opt) => opt.textContent?.includes('MacBook'));
    expect(macDeviceOpt).toBeTruthy();
    clickButton(macDeviceOpt!);
    await flushMicrotasks();
    renderModal({
      open: true,
      runners: [
        ...runners,
        {
          deviceId: 'dev-linux',
          name: 'Linux Box',
          platform: 'linux',
          online: true,
          remoteControlEnabled: true,
          activeSessions: 0,
        },
      ],
      preferredExecutorId: 'dev-win',
      preferredWorkingDir: 'C:\\Work\\Game',
      onSubmitDraft,
    });
    await flushMicrotasks();
    expect(
      container.querySelector<HTMLElement>('button[aria-label="Device"]')?.textContent,
    ).toContain('MacBook');
  });

  it('persists explicit permission mode only after createThread resolves and not on select or failure', async () => {
    const createThreadSpy = vi
      .spyOn(api, 'createThread')
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce({
        threadId: 'dev-mac::t-ok',
        executorId: 'dev-mac',
        sessionId: 't-ok',
      });

    renderModal({ open: true, onSubmitDraft: undefined, defaultPermissionMode: 'bypassPermissions' });
    await flushMicrotasks();
    await selectWorkdirByText('repo-a');
    clickButton('[data-testid="nara-permission-trigger"]');
    await flushMicrotasks();
    clickButton('[data-permission-mode="ask"]');
    await flushMicrotasks();
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionMode).toBeUndefined();
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionModeByDir).toBeUndefined();

    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(createThreadSpy).toHaveBeenCalledTimes(1));
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionMode).toBeUndefined();
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionModeByDir).toBeUndefined();

    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(createThreadSpy).toHaveBeenCalledTimes(2));
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionMode).toBe('ask');
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionModeByDir?.['/workspace/repo-a']).toBe(
      'ask',
    );
  });

  it('passes rememberPermissionMode through onSubmitDraft without saving permission before creation', async () => {
    const onSubmitDraft = vi.fn();
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'bypassPermissions' });
    await flushMicrotasks();
    await selectWorkdirByText('repo-a');
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0].rememberPermissionMode).toBeUndefined();
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionMode).toBeUndefined();

    onSubmitDraft.mockClear();
    renderModal({ open: false, onSubmitDraft, defaultPermissionMode: 'bypassPermissions' });
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'bypassPermissions' });
    await flushMicrotasks();
    await selectWorkdirByText('repo-a');
    clickButton('[data-testid="nara-permission-trigger"]');
    await flushMicrotasks();
    clickButton('[data-permission-mode="acceptEdits"]');
    await flushMicrotasks();
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0].rememberPermissionMode).toBe('acceptEdits');
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionMode).toBeUndefined();
  });

  it('shows a quiet hint without retry actions when refreshing workdirs fails and hides it on unsupported or recovery', async () => {
    const workdirSpy = vi
      .spyOn(api, 'getRunnerWorkdirs')
      .mockRejectedValueOnce(new Error('Request timed out'))
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] denied'))
      .mockResolvedValueOnce(['/workspace/repo-a', '/workspace/repo-b']);

    renderModal({ open: true });
    await flushMicrotasks();
    clickButton('button[aria-label="Project directory"]');
    await flushMicrotasks();
    expect(workdirSpy).toHaveBeenCalledWith('dev-mac', { paced: true });
    const hint = container.querySelector<HTMLElement>('.nara-workdir-popover .nara-popover-hint');
    expect(hint?.textContent).toBe('List may be incomplete');
    expect(hint?.querySelector('button')).toBeNull();
    expect(container.querySelector('.nara-workdir-popover')?.textContent).toContain('repo-a');

    clickButton('button[aria-label="Project directory"]');
    await flushMicrotasks();
    clickButton('button[aria-label="Project directory"]');
    await flushMicrotasks();
    expect(container.querySelector('.nara-workdir-popover .nara-popover-hint')).toBeNull();

    clickButton('button[aria-label="Project directory"]');
    await flushMicrotasks();
    clickButton('button[aria-label="Project directory"]');
    await flushMicrotasks();
    expect(container.querySelector('.nara-workdir-popover .nara-popover-hint')).toBeNull();
  });

  it('skips removed or missing saved workingDir while preserving pre-upgrade custom paths and never wiping user custom paths', async () => {
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/legacy-custom',
      updatedAt: 900,
    });
    renderModal({ open: true });
    await flushMicrotasks();
    const workdirPill = () =>
      container.querySelector<HTMLElement>('button[aria-label="Project directory"]')?.textContent ??
      '';
    expect(workdirPill()).toContain('legacy-custom');
    expect(executorPrefsStore.get('dev-mac')?.lastWorkingDir).toBe('/workspace/legacy-custom');

    renderModal({ open: false });
    markRemovedWorkdir('acct-dir-mem', 'dev-mac', '/workspace/removed');
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/removed',
      updatedAt: 1000,
    });
    renderModal({ open: true });
    await flushMicrotasks();
    expect(workdirPill()).toBe('Directory');
    expect(executorPrefsStore.get('dev-mac')?.lastWorkingDir).toBe('');

    renderModal({ open: false });
    metaByDevice.set(
      'dev-mac',
      makeRunnerMeta('dev-mac', [
        { path: '/workspace/repo-a', exists: true },
        { path: '/workspace/missing-disk', exists: false },
      ] as unknown as string[]),
    );
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/missing-disk',
      updatedAt: 1500,
    });
    renderModal({ open: true });
    await flushMicrotasks();
    expect(workdirPill()).toBe('Directory');
    expect(executorPrefsStore.get('dev-mac')?.lastWorkingDir).toBe('');

    metaByDevice.set(
      'dev-mac',
      makeRunnerMeta('dev-mac', ['/workspace/repo-a', '/workspace/repo-b']),
    );

    renderModal({ open: false });
    let eventListener: ((event: { type: string; data: { deviceId: string } }) => void) | null =
      null;
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      eventListener = cb as typeof eventListener;
      return () => {
        eventListener = null;
      };
    });
    let staleWorkdirs = true;
    let workdirsIncomplete = false;
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockImplementation((deviceId) => {
      const meta = metaByDevice.get(deviceId);
      if (!meta) return null;
      return {
        primaryLoaded: true,
        coreReady: true,
        hasStalePrimary: false,
        remoteCatalogsFresh: true,
        hasStaleWorkdirs: staleWorkdirs,
        workdirsIncomplete,
        hasStaleProjectAliases: false,
        meta,
      } as ReturnType<typeof api.getDeviceConfigSnapshot>;
    });
    noteKnownListedWorkdirs('acct-dir-mem', 'dev-mac', ['/workspace/removed-late']);
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/removed-late',
      updatedAt: 2000,
    });
    renderModal({ open: true });
    await flushMicrotasks();
    expect(workdirPill()).toContain('removed-late');

    staleWorkdirs = false;
    workdirsIncomplete = true;
    act(() => {
      eventListener?.({ type: 'device-config', data: { deviceId: 'dev-mac' } });
    });
    await flushMicrotasks();
    expect(workdirPill()).toContain('removed-late');

    workdirsIncomplete = false;
    act(() => {
      eventListener?.({ type: 'device-config', data: { deviceId: 'dev-mac' } });
    });
    await flushMicrotasks();
    expect(workdirPill()).toBe('Directory');
    expect(executorPrefsStore.get('dev-mac')?.lastWorkingDir).toBe('');

    clickButton('button[aria-label="Project directory"]');
    await flushMicrotasks();
    const input = container.querySelector<HTMLInputElement>(
      '.nara-workdir-popover .nara-popover-search-input',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '/workspace/custom-new');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushMicrotasks();
    clickButton('.nara-workdir-popover [role="option"]');
    await flushMicrotasks();
    expect(workdirPill()).toContain('custom-new');

    act(() => {
      eventListener?.({ type: 'device-config', data: { deviceId: 'dev-mac' } });
    });
    await flushMicrotasks();
    expect(workdirPill()).toContain('custom-new');
  });

  it('defers remote draft modelSelection updates while model picker is open and reconciles only if user did not pick', async () => {
    renderModal({ open: true });
    await flushMicrotasks();
    selectModelByText('Claude Opus 5.5');
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');

    ensureModelPopoverOpen();
    await flushMicrotasks();
    const prevDraft = newThreadDraftStore.getDraft('acct-dir-mem');
    const baseTs = Math.max(Date.now(), prevDraft.updatedAt);
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'remote edit 1',
        executorId: 'dev-mac',
        workingDir: '',
        modelSelection: {
          itemId: 'model:openai:gpt-6.2-astra',
          harness: 'codex',
          effort: 'high',
          speed: false,
        },
        permissionMode: null,
        attachments: [],
        serverRev: prevDraft.serverRev + 1,
        updatedAt: baseTs + 1000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    expect(modelPillText()).toContain('Claude Opus 5.5');

    clickButton('button.nara-model-pill');
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');

    ensureModelPopoverOpen();
    await flushMicrotasks();
    const draftBeforeSecond = newThreadDraftStore.getDraft('acct-dir-mem');
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'remote edit 2',
        executorId: 'dev-mac',
        workingDir: '',
        modelSelection: {
          itemId: 'model:anthropic:claude-opus-5-5',
          harness: 'pi',
          effort: 'low',
          speed: false,
        },
        permissionMode: null,
        attachments: [],
        serverRev: draftBeforeSecond.serverRev + 1,
        updatedAt: Math.max(Date.now(), draftBeforeSecond.updatedAt) + 2000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    expect(modelPillText()).toContain('GPT-6.2 Astra');

    selectModelByText('Claude Opus 5.5');
    await flushMicrotasks();
    if (container.querySelector('.nara-model-popover')) {
      clickButton('button.nara-model-pill');
      await flushMicrotasks();
    }
    expect(modelPillText()).toContain('Claude Opus 5.5');
    expect(modelPillText()).not.toContain('Low');
  });

  it('keeps a custom directory across reopen, waits for fresh workdirs on stale cache, and clears explicit permission when a removed project drops', async () => {
    const workdirPill = () =>
      container.querySelector<HTMLElement>('button[aria-label="Project directory"]')?.textContent ??
      '';
    renderModal({ open: true });
    await flushMicrotasks();
    clickButton('button[aria-label="Project directory"]');
    await flushMicrotasks();
    const input = container.querySelector<HTMLInputElement>(
      '.nara-workdir-popover .nara-popover-search-input',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '/workspace/custom-persisted');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushMicrotasks();
    clickButton('.nara-workdir-popover [role="option"]');
    await flushMicrotasks();
    expect(workdirPill()).toContain('custom-persisted');

    renderModal({ open: false });
    renderModal({ open: true });
    await flushMicrotasks();
    expect(workdirPill()).toContain('custom-persisted');

    renderModal({ open: false });
    metaByDevice.set(
      'dev-mac',
      makeRunnerMeta('dev-mac', [
        { path: '/workspace/repo-a', exists: true },
        { path: '/workspace/removed-full', exists: false },
      ] as unknown as string[]),
    );
    const prevDraft = newThreadDraftStore.getDraft('acct-dir-mem');
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'dangerous dir task',
        executorId: 'dev-mac',
        workingDir: '/workspace/removed-full',
        modelSelection: null,
        permissionMode: 'bypassPermissions',
        attachments: [],
        serverRev: prevDraft.serverRev + 1,
        updatedAt: Math.max(Date.now(), prevDraft.updatedAt) + 1000,
        cleared: false,
      });
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/removed-full',
      updatedAt: 2000,
    });

    const onSubmitDraft = vi.fn();
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'ask' });
    await flushMicrotasks();
    expect(workdirPill()).toBe('Directory');
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Default permissions');
    expect(newThreadDraftStore.getDraft('acct-dir-mem').permissionMode ?? null).toBeNull();
    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      workingDir: undefined,
      permissionMode: 'ask',
    });

    const afterCleared = newThreadDraftStore.getDraft('acct-dir-mem');
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'cross-browser custom',
        executorId: 'dev-mac',
        workingDir: '/workspace/custom-other-browser',
        modelSelection: null,
        permissionMode: null,
        attachments: [],
        serverRev: afterCleared.serverRev + 1,
        updatedAt: Math.max(Date.now(), afterCleared.updatedAt) + 2000,
        cleared: false,
      });
    });
    renderModal({ open: true, onSubmitDraft, defaultPermissionMode: 'ask' });
    await flushMicrotasks();
    expect(workdirPill()).toContain('custom-other-browser');

    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'incoming hidden dir',
        executorId: 'dev-mac',
        workingDir: '/workspace/removed-full',
        modelSelection: null,
        permissionMode: 'bypassPermissions',
        attachments: [],
        serverRev: afterCleared.serverRev + 2,
        updatedAt: Math.max(Date.now(), afterCleared.updatedAt) + 3000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    expect(workdirPill()).toBe('Directory');
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Default permissions');
  });

  it('waits for fresh workdirs before dropping a restored directory marked missing in stale cache', async () => {
    const workdirPill = () =>
      container.querySelector<HTMLElement>('button[aria-label="Project directory"]')?.textContent ??
      '';
    let staleWorkdirs = true;
    metaByDevice.set(
      'dev-mac',
      makeRunnerMeta('dev-mac', [
        { path: '/workspace/remounted', exists: false },
      ] as unknown as string[]),
    );
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockImplementation((deviceId) => {
      const meta = metaByDevice.get(deviceId);
      if (!meta) return null;
      return {
        primaryLoaded: true,
        coreReady: true,
        hasStalePrimary: false,
        remoteCatalogsFresh: true,
        hasStaleWorkdirs: staleWorkdirs,
        workdirsIncomplete: false,
        hasStaleProjectAliases: false,
        meta,
      } as ReturnType<typeof api.getDeviceConfigSnapshot>;
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/remounted',
      updatedAt: 3000,
    });
    renderModal({ open: true });
    await flushMicrotasks();
    expect(workdirPill()).toContain('remounted');
    staleWorkdirs = false;
    metaByDevice.set(
      'dev-mac',
      makeRunnerMeta('dev-mac', [
        { path: '/workspace/remounted', exists: true },
      ] as unknown as string[]),
    );
    renderModal({ open: false });
    renderModal({ open: true });
    await flushMicrotasks();
    expect(workdirPill()).toContain('remounted');
  });

  it('restores inherited permission mode on failed edit under auto default, keeps it across prompt-only syncs, and does not remember it', async () => {
    const onSubmitDraft = vi.fn();
    renderModal({
      open: true,
      onSubmitDraft,
      defaultPermissionMode: 'auto',
      restoreDraft: {
        nonce: 91,
        executorId: 'dev-mac',
        workingDir: '/workspace/repo-a',
        prompt: 'retry me',
        permissionMode: 'ask',
        rememberPermissionMode: false,
      },
    });
    await flushMicrotasks();
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Default permissions');

    const prevDraft = newThreadDraftStore.getDraft('acct-dir-mem');
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'retry me edited elsewhere',
        executorId: 'dev-mac',
        workingDir: '/workspace/repo-a',
        modelSelection: null,
        permissionMode: null,
        attachments: [],
        serverRev: prevDraft.serverRev + 1,
        updatedAt: Math.max(Date.now(), prevDraft.updatedAt) + 1000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="nara-permission-trigger"]')
        ?.getAttribute('aria-label'),
    ).toContain('Default permissions');

    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(onSubmitDraft).toHaveBeenCalledTimes(1));
    expect(onSubmitDraft.mock.calls[0]![0]).toMatchObject({
      workingDir: '/workspace/repo-a',
      permissionMode: 'ask',
    });
    expect(onSubmitDraft.mock.calls[0]![0].rememberPermissionMode).toBeUndefined();
  });

  it('remembers explicit auto permission choice even after switching back to auto hides the permission menu', async () => {
    const createThreadSpy = vi.spyOn(api, 'createThread').mockResolvedValue({
      threadId: 'dev-mac::t-auto',
      executorId: 'dev-mac',
      sessionId: 't-auto',
    });
    executorPrefsStore.set('dev-mac', {
      lastWorkingDir: '/workspace/repo-a',
      lastPermissionMode: 'ask',
      lastPermissionModeByDir: { '/workspace/repo-a': 'ask' },
      updatedAt: 1000,
    });
    renderModal({
      open: true,
      onSubmitDraft: undefined,
      defaultPermissionMode: 'auto',
    });
    await flushMicrotasks();
    const prevDraft = newThreadDraftStore.getDraft('acct-dir-mem');
    act(() => {
      newThreadDraftStore.applyCloudDraft('acct-dir-mem', {
        schemaVersion: 1,
        prompt: 'revert to auto',
        executorId: 'dev-mac',
        workingDir: '/workspace/repo-a',
        modelSelection: null,
        permissionMode: 'ask',
        attachments: [],
        serverRev: prevDraft.serverRev + 1,
        updatedAt: Math.max(Date.now(), prevDraft.updatedAt) + 1000,
        cleared: false,
      });
    });
    await flushMicrotasks();
    clickButton('[data-testid="nara-permission-trigger"]');
    await flushMicrotasks();
    clickButton('[data-permission-mode="auto"]');
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="nara-permission-trigger"]')).toBeNull();

    clickButton('.nara-send-circle');
    await flushMicrotasks();
    await vi.waitFor(() => expect(createThreadSpy).toHaveBeenCalledTimes(1));
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionMode).toBe('auto');
    expect(executorPrefsStore.get('dev-mac')?.lastPermissionModeByDir?.['/workspace/repo-a']).toBe(
      'auto',
    );
  });

  it('scopes workdir tracking per account, clears it on account invalidation, and bounds LRU entries', () => {
    noteKnownListedWorkdirs('cn:u1:org-a', 'dev-mac', ['/workspace/a']);
    markRemovedWorkdir('cn:u2:org-b', 'dev-mac', '/workspace/b');
    expect(isKnownRemovedOrListedWorkdir('cn:u1:org-a', 'dev-mac', '/workspace/a')).toBe(true);
    expect(isKnownRemovedOrListedWorkdir('cn:u2:org-b', 'dev-mac', '/workspace/a')).toBe(false);
    expect(isKnownRemovedOrListedWorkdir('cn:u2:org-b', 'dev-mac', '/workspace/b')).toBe(true);

    invalidateAccountStores('cn:u1:org-a');
    expect(isKnownRemovedOrListedWorkdir('cn:u1:org-a', 'dev-mac', '/workspace/a')).toBe(false);
    expect(isKnownRemovedOrListedWorkdir('cn:u2:org-b', 'dev-mac', '/workspace/b')).toBe(true);

    for (let i = 0; i < 140; i += 1) {
      noteKnownListedWorkdirs('cn:u2:org-b', 'dev-mac', [`/workspace/dir-${i}`]);
    }
    expect(isKnownRemovedOrListedWorkdir('cn:u2:org-b', 'dev-mac', '/workspace/dir-0')).toBe(false);
    expect(isKnownRemovedOrListedWorkdir('cn:u2:org-b', 'dev-mac', '/workspace/dir-139')).toBe(
      true,
    );
  });
});

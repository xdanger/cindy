/**
 * 测试价值
 * - 生产入口与可观察结果：覆盖 `mergeSlashCommands`、`filterSlashCommands`、`resolveSlashMessageForSend`、
 *   `nextAvailableSlashCommandIndex` 及 SWR 缓存（`slashCommands.ts`），以及 `transcriptModel` 的
 *   `slashCommandRanges` 展示投影与 `stringifyPersistedUserContent` 持久化契约。
 * - Bug／规则依据：对齐桌面端 `apps/desktop/src/renderer/lib/slashCommands.ts` 的优先级合并、包含排序、
 *   不可用项目 Skill 跳过、Pi/Claude runtimeCommandName 发送改写与展示还原。
 * - 现有覆盖缺口：Nara 此前无 slash commands 逻辑与测试。
 * - 最小失败输入：输入 `/learn`（Claude `runtimeCommandName: 'cindy:learn'`）未改写导致发到 Agent 无法命中受管技能；
 *   或筛选仅支持前缀匹配导致输入子串 `comm` 找不到 `git-commit`。
 * - tier: unit（纯函数，无 DOM / 无网络）。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { stringifyPersistedUserContent } from './attachments';
import {
  SLASH_COMMAND_CACHE_TTL_MS,
  buildSlashCommandCacheKey,
  evictSlashCommandCacheForDevice,
  filterSlashCommands,
  firstAvailableSlashCommandIndex,
  getSlashCommandCacheGeneration,
  getSlashCommandDeviceGeneration,
  hasUnavailableProjectSkillPreview,
  isCindyOfficialSlashCommand,
  isSlashCommandUnavailable,
  mergeSlashCommands,
  nextAvailableSlashCommandIndex,
  readSlashCommandCache,
  readSlashCommandCacheEntry,
  reconcileSlashCommandsRefresh,
  resetSlashCommandCache,
  resolveSlashMessageForSend,
  writeSlashCommandCache,
  type NaraSlashCommand,
} from './slashCommands';
import { buildTranscriptItems } from './transcriptModel';

const learnOfficial: NaraSlashCommand = {
  kind: 'agent-skill',
  name: 'learn',
  description: 'Distill a reusable Skill.',
  builtIn: true,
  source: 'skill',
  scope: 'global',
  runtimeCommandName: 'cindy:learn',
};

const userSkill: NaraSlashCommand = {
  kind: 'agent-skill',
  name: 'git-commit',
  description: 'Atomic git commits',
  source: 'user',
  scope: 'user',
};

const unavailablePiSkill: NaraSlashCommand = {
  kind: 'agent-skill',
  name: 'repo-only',
  description: 'Project skill not yet loaded by Pi',
  source: 'skill',
  scope: 'repo',
  runtimeStatus: 'discovered',
  runtimeCommandName: 'skill:repo-only',
};

const builtinCompact: NaraSlashCommand = {
  kind: 'agent-builtin',
  name: 'compact',
  description: 'Compact context',
};

describe('slashCommands', () => {
  beforeEach(() => {
    resetSlashCommandCache();
  });

  it('merges tiers with Desktop precedence (official skill > user skill > desktop > builtin > unavailable)', () => {
    const duplicateBuiltin: NaraSlashCommand = {
      kind: 'agent-builtin',
      name: 'learn',
      description: 'shadowed builtin',
    };
    const shadowedUnavailable: NaraSlashCommand = {
      kind: 'agent-skill',
      name: 'compact',
      source: 'skill',
      scope: 'repo',
      runtimeStatus: 'discovered',
    };
    const desktopCmd: NaraSlashCommand = {
      kind: 'desktop',
      name: 'help',
      description: 'Show help',
    };

    const merged = mergeSlashCommands(
      [desktopCmd],
      [builtinCompact, duplicateBuiltin],
      [userSkill, unavailablePiSkill, learnOfficial, shadowedUnavailable],
    );

    expect(merged.map((c) => `${c.kind}:${c.name}`)).toEqual([
      'agent-skill:learn',
      'agent-skill:git-commit',
      'desktop:help',
      'agent-builtin:compact',
      'agent-skill:repo-only',
    ]);
    expect(isCindyOfficialSlashCommand(merged[0]!)).toBe(true);
    expect(isSlashCommandUnavailable(merged[4]!)).toBe(true);
    expect(hasUnavailableProjectSkillPreview(merged)).toBe(true);
  });

  it('filters case-insensitively with exact > prefix > substring ranking and matches runtimeCommandName', () => {
    const commands: NaraSlashCommand[] = [
      { kind: 'agent-skill', name: 'my-pr-helper', source: 'skill' },
      { kind: 'agent-skill', name: 'pr-shepherd', source: 'skill' },
      { kind: 'agent-skill', name: 'pr', source: 'skill', runtimeCommandName: 'cindy-plugin-github:pr' },
      learnOfficial,
      userSkill,
    ];

    expect(filterSlashCommands(commands, 'PR').map((c) => c.name)).toEqual([
      'pr',
      'pr-shepherd',
      'my-pr-helper',
    ]);
    // Substring match against middle of name
    expect(filterSlashCommands(commands, 'commit').map((c) => c.name)).toEqual(['git-commit']);
    // Match against runtimeCommandName
    expect(filterSlashCommands(commands, 'cindy-plugin-github').map((c) => c.name)).toEqual(['pr']);
  });

  it('returns every match when limit is all while preserving the default 25-item cap and ranking', () => {
    const many: NaraSlashCommand[] = Array.from({ length: 32 }, (_, index) => ({
      kind: 'agent-skill',
      name: `review-${index}`,
      source: 'skill',
    }));
    const commands: NaraSlashCommand[] = [
      { kind: 'agent-skill', name: 'my-review', source: 'skill' },
      ...many,
      { kind: 'agent-skill', name: 'review-official', source: 'skill', cindyOfficial: true },
      { kind: 'agent-skill', name: 'review', source: 'skill' },
    ];

    expect(filterSlashCommands(commands, '')).toHaveLength(25);
    expect(filterSlashCommands(commands, '', 0)).toEqual([]);
    expect(filterSlashCommands(commands, '', -3)).toEqual([]);

    const all = filterSlashCommands(commands, 'review', 'all');
    expect(all).toHaveLength(35);
    expect(all[0]?.name).toBe('review');
    expect(all[1]?.name).toBe('review-official');
    expect(all[34]?.name).toBe('my-review');
  });

  it('skips unavailable project skills during keyboard wraparound navigation', () => {
    const list: NaraSlashCommand[] = [unavailablePiSkill, learnOfficial, builtinCompact];
    expect(firstAvailableSlashCommandIndex(list)).toBe(1);
    expect(nextAvailableSlashCommandIndex(list, 1, 1)).toBe(2);
    expect(nextAvailableSlashCommandIndex(list, 2, 1)).toBe(1);
    expect(nextAvailableSlashCommandIndex(list, 1, -1)).toBe(2);
  });

  it('rewrites leading runtimeCommandName on send and leaves ordinary paths untouched', () => {
    const commands = [learnOfficial, unavailablePiSkill, builtinCompact];

    expect(resolveSlashMessageForSend('/learn keep this flow', commands, { agentKind: 'claude-code' })).toEqual({
      text: '/cindy:learn keep this flow',
      slashCommandRanges: [{ start: 0, end: 12 }],
    });

    // Existing Pi thread does not rewrite unavailable discovered repo skill
    expect(resolveSlashMessageForSend('/repo-only run', commands, { agentKind: 'pi' })).toEqual({
      text: '/repo-only run',
      slashCommandRanges: [{ start: 0, end: 10 }],
    });

    // New Pi thread rewrites discovered skill to /skill:<name>
    expect(
      resolveSlashMessageForSend('/repo-only run', commands, { agentKind: 'pi', isNewThread: true }),
    ).toEqual({
      text: '/skill:repo-only run',
      slashCommandRanges: [{ start: 0, end: 16 }],
    });

    // Ordinary filesystem path carries explicit empty slashCommandRanges so host knows it is not a command
    expect(resolveSlashMessageForSend('/tmp/build.log failed', commands, { agentKind: 'pi' })).toEqual({
      text: '/tmp/build.log failed',
      slashCommandRanges: [],
    });
    expect(JSON.parse(stringifyPersistedUserContent('/tmp/build.log failed', [], []))).toEqual({
      text: '/tmp/build.log failed',
      images: [],
      files: [],
      slashCommandRanges: [],
    });
    // Ordinary non-slash text omits slashCommandRanges and stays plain text
    expect(resolveSlashMessageForSend('hello world', commands, { agentKind: 'pi' })).toEqual({
      text: 'hello world',
    });
    expect(stringifyPersistedUserContent('hello world', [])).toBe('hello world');
  });

  it('persists slashCommandRanges and projects wire aliases back to human labels in transcriptModel', () => {
    const persisted = stringifyPersistedUserContent('/skill:git status', [], [{ start: 0, end: 10 }]);
    const transcript = buildTranscriptItems([
      {
        id: 'm1',
        role: 'user',
        content: persisted,
        createdAt: '2026-12-01T12:00:00.000Z',
      },
    ]);
    expect(transcript).toHaveLength(1);
    expect(transcript[0]).toMatchObject({
      kind: 'user',
      text: '/git status',
    });
  });

  it('caches per account and context key, discards stale generations, and evicts cleanly by deviceId', () => {
    const keyAcct1 = buildSlashCommandCacheKey({
      accountScope: 'cn:user-1',
      executorId: 'dev-a',
      agentKind: 'claude-code',
      workingDir: '/repo',
    });
    const keyAcct2 = buildSlashCommandCacheKey({
      accountScope: 'cn:user-2',
      executorId: 'dev-a',
      agentKind: 'claude-code',
      workingDir: '/repo',
    });
    const keyDevB = buildSlashCommandCacheKey({
      accountScope: 'cn:user-1',
      executorId: 'dev-b',
      agentKind: 'claude-code',
      workingDir: '/repo',
    });
    const genBefore = getSlashCommandCacheGeneration();
    expect(writeSlashCommandCache(keyAcct1, { commands: [learnOfficial] }, genBefore)).toBe(true);
    expect(writeSlashCommandCache(keyAcct2, { commands: [userSkill] }, genBefore)).toBe(true);
    expect(writeSlashCommandCache(keyDevB, { commands: [builtinCompact] }, genBefore)).toBe(true);

    expect(readSlashCommandCache(keyAcct1)?.commands).toEqual([learnOfficial]);
    expect(readSlashCommandCache(keyAcct2)?.commands).toEqual([userSkill]);
    evictSlashCommandCacheForDevice('dev-a');
    expect(readSlashCommandCache(keyAcct1)).toBeNull();
    expect(readSlashCommandCache(keyAcct2)).toBeNull();
    expect(readSlashCommandCache(keyDevB)?.commands).toEqual([builtinCompact]);

    // Logout / account switch increments generation so in-flight writes from the prior account are dropped
    resetSlashCommandCache();
    expect(writeSlashCommandCache(keyAcct1, { commands: [learnOfficial] }, genBefore)).toBe(false);
    expect(readSlashCommandCache(keyAcct1)).toBeNull();
  });

  it('preserves last-known commands when one or both sources fail during refresh', () => {
    const previous = {
      commands: mergeSlashCommands([], [builtinCompact], [learnOfficial, userSkill]),
      agentBuiltin: [builtinCompact],
      agentSkill: [learnOfficial, userSkill],
      builtinOk: true,
      skillOk: true,
    };

    // Skill refresh times out while builtin succeeds -> skills are preserved
    const partialFail = reconcileSlashCommandsRefresh(previous, {
      commands: [builtinCompact],
      agentBuiltin: [builtinCompact],
      agentSkill: [],
      builtinOk: true,
      skillOk: false,
    });
    expect(partialFail.commands.map((c) => c.name)).toEqual(['learn', 'git-commit', 'compact']);

    // Both fail -> full previous snapshot preserved
    const fullFail = reconcileSlashCommandsRefresh(previous, {
      commands: [],
      agentBuiltin: [],
      agentSkill: [],
      builtinOk: false,
      skillOk: false,
    });
    expect(fullFail).toBe(previous);
  });

  it('tracks 30s freshness TTL, keeps incomplete writes stale, and fences in-flight writes across device eviction', () => {
    const keyBorrowed = buildSlashCommandCacheKey({
      accountScope: 'cn:user-1',
      executorId: 'dev-exec',
      agentKind: 'acp',
      workingDir: '/repo',
      pluginEngineActive: true,
      agentDeviceId: 'dev-agent',
    });
    const gen = getSlashCommandCacheGeneration();
    const execGen = getSlashCommandDeviceGeneration('dev-exec');
    const agentGen = getSlashCommandDeviceGeneration('dev-agent');

    expect(
      writeSlashCommandCache(keyBorrowed, { commands: [learnOfficial] }, gen, {
        now: 10_000,
        expectedDeviceGenerations: [
          ['dev-exec', execGen],
          ['dev-agent', agentGen],
        ],
      }),
    ).toBe(true);
    expect(readSlashCommandCacheEntry(keyBorrowed, 10_000 + SLASH_COMMAND_CACHE_TTL_MS - 1)?.fresh).toBe(true);
    expect(readSlashCommandCacheEntry(keyBorrowed, 10_000 + SLASH_COMMAND_CACHE_TTL_MS)?.fresh).toBe(false);

    expect(
      writeSlashCommandCache(keyBorrowed, { commands: [userSkill], skillOk: false }, gen, {
        now: 10_000,
        fresh: false,
      }),
    ).toBe(true);
    const staleEntry = readSlashCommandCacheEntry(keyBorrowed, 10_000);
    expect(staleEntry?.result.commands).toEqual([userSkill]);
    expect(staleEntry?.fresh).toBe(false);

    evictSlashCommandCacheForDevice('dev-agent');
    expect(readSlashCommandCache(keyBorrowed)).toBeNull();
    expect(
      writeSlashCommandCache(keyBorrowed, { commands: [learnOfficial] }, gen, {
        now: 12_000,
        expectedDeviceGenerations: [
          ['dev-exec', execGen],
          ['dev-agent', agentGen],
        ],
      }),
    ).toBe(false);
    expect(readSlashCommandCache(keyBorrowed)).toBeNull();
  });
});

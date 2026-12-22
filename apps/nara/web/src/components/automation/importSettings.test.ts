import { describe, expect, it } from 'vitest';
import type { PendingAutomation } from '../../automationHost';
import { readImportSettings } from './importSettings';

const item = (patch: Partial<PendingAutomation>): PendingAutomation => ({
  id: 'a',
  name: 'Notes',
  prompt: '',
  cronExpr: '0 9 * * *',
  timezone: null,
  recurring: true,
  manual: false,
  intervalMs: null,
  agentKind: null,
  model: null,
  command: null,
  other: [],
  ...patch,
});

describe('readImportSettings', () => {
  it('puts the settings the editor knows into its own words', () => {
    expect(
      readImportSettings(
        item({
          timezone: 'UTC',
          agentKind: 'codex',
          model: 'gpt-6',
          other: [
            ['useWorktree', 'true'],
            ['silentWhenIdle', 'true'],
            ['persistentSession', 'true'],
            ['notify', '{"desktop":true,"feishu":false}'],
            ['preRunHook.timeoutMs', '60000'],
          ],
        }),
      ),
    ).toEqual({
      chips: ['worktree', 'quiet', 'keepOne', 'notify'],
      labels: ['UTC', 'Codex', 'gpt-6'],
      timeoutMs: 60_000,
      raw: [],
    });
  });

  it('keeps everything it has no exact words for', () => {
    const other: [string, string][] = [
      ['providerId', 'custom'],
      ['notify', '{"desktop":true,"feishu":true}'],
      ['useWorktree', '"yes"'],
      ['preRunHook.timeoutMs', '1500'],
      ['constructor', 'x'],
    ];
    const settings = readImportSettings(item({ agentKind: 'acp', other }));
    expect(settings.chips).toEqual([]);
    expect(settings.timeoutMs).toBeNull();
    expect(settings.raw).toEqual([['agentKind', 'acp'], ...other]);
  });

  it('keeps the exact time when the words leave it out', () => {
    expect(readImportSettings(item({ recurring: false })).raw).toEqual([['cronExpr', '0 9 * * *']]);
    expect(readImportSettings(item({ cronExpr: '', intervalMs: 90_500 })).raw).toEqual([
      ['intervalMs', '90500'],
    ]);
    expect(readImportSettings(item({ intervalMs: 3_600_000 })).raw).toEqual([['cronExpr', '0 9 * * *']]);
  });
});

import { describe, expect, it } from 'vitest';
import {
  buildActivitySummary,
  buildTranscriptItems,
  describeToolCall,
  formatActivityVerb,
} from './transcriptModel';

describe('transcriptModel (Amp-style tool activity grouping)', () => {
  it('pairs plain-string tool_result rows with tool_use by toolUseId and never leaks them as prose', () => {
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Check worktree status' },
      { id: 'th1', role: 'thinking', content: 'Let me inspect git worktrees first.' },
      {
        id: 'tu1',
        toolUseId: 'call_1',
        role: 'tool_use',
        content: {
          toolName: 'git worktree list --porcelain && echo "=== DETAILS ==="',
          acpKind: 'execute',
          input: {},
        },
      },
      {
        id: 'tr1',
        toolUseId: 'call_1',
        role: 'tool_result',
        content: 'Created At: 2026-11-28T21:17:46-05:00\nCommand exited with code 127.\n\nCommand output:\n## main...origin/main',
      },
      {
        id: 'tu2',
        toolUseId: 'call_2',
        role: 'tool_use',
        content: {
          toolName: 'Bash',
          input: { command: 'git worktree list' },
        },
      },
      {
        id: 'tr2',
        toolUseId: 'call_2',
        role: 'tool_result',
        content: '/workspace/cindy 5f8e5af [main]',
      },
      { id: 'a1', role: 'assistant', content: 'Everything is clean.' },
    ]);

    expect(items.map((i) => i.kind)).toEqual(['user', 'activity', 'assistant']);
    const act = items[1]!;
    expect(act.kind).toBe('activity');
    if (act.kind === 'activity') {
      expect(act.running).toBe(false);
      expect(buildActivitySummary(act.steps, act.running)).toBe('Ran 2 commands');
      expect(act.steps).toHaveLength(3); // thinking + 2 commands
      expect(act.steps[1]).toMatchObject({
        category: 'command',
        verb: 'Ran',
        monoTarget: true,
        isError: true,
      });
      expect(act.steps[1]?.outputText).toContain('Command exited with code 127');
      expect(act.steps[2]).toMatchObject({
        category: 'command',
        verb: 'Ran',
        target: 'git worktree list',
        isError: false,
      });
    }
  });

  it('produces Amp-style multi-category summaries like "Ran 3 commands, ran 1 search, read 2 files"', () => {
    const steps = [
      describeToolCall({ id: '1', toolName: 'Bash', input: { command: 'eza -l drafts | tail -15' } }),
      describeToolCall({ id: '2', toolName: 'Grep', input: { path: 'drafts', pattern: 'foo|bar' } }),
      describeToolCall({ id: '3', toolName: 'Read', input: { file_path: '/workspace/a.md' } }),
      describeToolCall({ id: '4', toolName: 'read_file', input: { Path: '/workspace/b.md' } }),
      describeToolCall({ id: '5', toolName: 'exec', input: { displayCommand: 'rg -l test drafts' } }),
      describeToolCall({ id: '6', toolName: 'run_command', input: { CommandLine: 'python3 -I script.py' } }),
    ];

    expect(buildActivitySummary(steps, false)).toBe('Ran 3 commands, ran 1 search, read 2 files');
    expect(buildActivitySummary(steps, false, 'zh-CN')).toBe('运行了 3 条命令，执行了 1 次搜索，读取了 2 个文件');
    expect(formatActivityVerb(steps[0]!, 'zh-CN')).toBe('运行');
    expect(formatActivityVerb(steps[1]!, 'zh-CN')).toBe('检索');
    expect(formatActivityVerb(steps[2]!, 'zh-CN')).toBe('读取');
    expect(steps[1]).toMatchObject({ verb: 'Grep', target: 'drafts "foo|bar"', monoTarget: false });
    expect(steps[2]).toMatchObject({ verb: 'Read', target: 'a.md', monoTarget: false });
  });

  it('preserves unrecognized assistant JSON object replies as fenced JSON instead of dropping them', () => {
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Return JSON' },
      { id: 'a1', role: 'assistant', content: '{"result":42,"ok":true}' },
    ]);

    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ kind: 'assistant' });
    if (items[1]?.kind === 'assistant') {
      expect(items[1].text).toContain('```json');
      expect(items[1].text).toContain('"result": 42');
    }
  });

  it('marks only the unsettled executing tool step as running during an active turn', () => {
    const items = buildTranscriptItems(
      [
        { id: 'u1', role: 'user', content: 'Run tests' },
        {
          id: 'tu1',
          toolUseId: 'c1',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/workspace/package.json' } },
        },
        {
          id: 'tr1',
          toolUseId: 'c1',
          role: 'tool_result',
          content: '{"name":"@cindy/nara"}',
        },
        {
          id: 'tu2',
          toolUseId: 'c2',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'pnpm --filter @cindy/nara test' } },
        },
      ],
      null,
      true,
    );

    const act = items[1]!;
    expect(act.kind).toBe('activity');
    if (act.kind === 'activity') {
      expect(act.running).toBe(true);
      expect(act.steps[0]?.running).toBe(false);
      expect(act.steps[1]?.running).toBe(true);
    }
  });

  it('preserves unrecognized JSON array replies for both user and assistant messages', () => {
    const items = buildTranscriptItems(
      [
        {
          id: 'user-arr-json',
          role: 'user',
          content: '[{"query":"status"}]',
        },
        {
          id: 'arr-json',
          role: 'assistant',
          content: '[{"result":42},{"result":43}]',
        },
      ],
      null,
      false,
    );
    expect(items).toHaveLength(2);
    expect(items[0]?.kind).toBe('user');
    if (items[0]?.kind === 'user') {
      expect(items[0].text).toContain('"query": "status"');
    }
    expect(items[1]?.kind).toBe('assistant');
    if (items[1]?.kind === 'assistant') {
      expect(items[1].text).toContain('"result": 42');
      expect(items[1].text).toContain('"result": 43');
    }
  });

  // Basis: User messages persisted with images/files JSON envelopes or content-block arrays must render
  // structured attachments instead of dropping them or dumping raw JSON when text is empty.
  // Coverage gap: prior tests only exercised plain-text user strings and generic JSON arrays.
  // Minimal failing input: user message with `{ text: '', images: [{ url, originalName }], files: [{ name, path }] }`.
  // Tier: unit
  it('extracts images and files from persisted user envelopes and attachment-only messages without dumping JSON', () => {
    const items = buildTranscriptItems([
      {
        id: 'u-img-only',
        role: 'user',
        content: JSON.stringify({
          text: '',
          images: [
            {
              url: 'cindy-media://sha256/abc.png',
              originalName: 'mockup.png',
              mimeType: 'image/png',
              size: 12000,
              sha256: 'a'.repeat(64),
            },
          ],
          files: [],
        }),
      },
      {
        id: 'u-mixed',
        role: 'user',
        content: JSON.stringify({
          text: 'Check both files',
          images: [{ url: 'xdt-image://img-1', name: 'legacy.jpg' }],
          files: [{ name: 'report.pdf', path: '/tmp/report.pdf', size: 42000 }],
        }),
      },
      {
        id: 'u-blocks',
        role: 'user',
        content: [
          { type: 'image', path: 'cindy-media://sha256/def.webp', originalName: 'shot.webp', mimeType: 'image/webp' },
          { type: 'file', path: '/work/README.md', originalName: 'README.md' },
          { type: 'text', text: 'From blocks' },
        ],
      },
    ]);

    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({
      kind: 'user',
      key: 'u-img-only',
      text: '',
      images: [
        {
          url: 'cindy-media://sha256/abc.png',
          name: 'mockup.png',
          mimeType: 'image/png',
          size: 12000,
          sha256: 'a'.repeat(64),
        },
      ],
    });
    expect(items[1]).toEqual({
      kind: 'user',
      key: 'u-mixed',
      text: 'Check both files',
      images: [{ url: 'xdt-image://img-1', name: 'legacy.jpg' }],
      files: [{ name: 'report.pdf', path: '/tmp/report.pdf', size: 42000 }],
    });
    expect(items[2]).toEqual({
      kind: 'user',
      key: 'u-blocks',
      text: 'From blocks',
      images: [{ url: 'cindy-media://sha256/def.webp', name: 'shot.webp', mimeType: 'image/webp' }],
      files: [{ name: 'README.md', path: '/work/README.md' }],
    });
  });
});

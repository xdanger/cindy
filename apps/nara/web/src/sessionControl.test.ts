import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { describe, expect, it, vi } from 'vitest';
import { atResourceText, atResourcesFromFiles, detectAtTrigger, filterAtResources } from './atMentionEditor';
import { resolveGoalView } from './components/composer/GoalBar';
import { goalTurnChoices } from './components/composer/GoalDialog';
import { collectSentPrompts } from './components/thread/usePromptHistory';
import { queueMoveLimit } from './components/thread/useQueueHold';
import { parseSessionAction } from './components/thread/useSessionActions';
import { applyDemoQueueHold, scanDemoAtResources } from './dev/demoSessionControl';
import { createMarkdownComposerExtensions, parseMarkdownToDoc } from './markdownComposerSchema';
import {
  createEndpointInvoker,
  HOST_ENDPOINTS,
  type EndpointHost,
  type EndpointTimeoutTable,
} from './net/endpoints';
import { parseAgentCapabilities } from './net/deviceConfig/parsers';
import { readRemotePush } from './net/remoteEvents';
import { buildQueuedMessagePayload } from './net/runtime/helpers';
import { parseAtResources, parseSessionReviewResult, parseThreadGoal } from './sessionControl';
import type { TranscriptItem } from './transcriptModel';
import type { NaraSlashCommand } from './slashCommands';
import { unclaimedSessionCommands } from './useSlashCommands';

const schema = getSchema(createMarkdownComposerExtensions(''));

function atEnd(markdown: string) {
  const doc = parseMarkdownToDoc(markdown, schema);
  return detectAtTrigger(EditorState.create({ doc, selection: TextSelection.atEnd(doc) }));
}

function endpoint(name: keyof typeof HOST_ENDPOINTS, reply: () => Promise<unknown>) {
  const invoke = vi.fn(reply);
  const host = {
    controller: { invoke },
    runOrProxy: (_method: string, _args: unknown[], localFn: () => unknown) => localFn(),
    applyInputProjection: (_threadId: string, projection: unknown) => ({
      inputProjection: projection,
    }),
  } as unknown as EndpointHost;
  const call = createEndpointInvoker(
    name,
    HOST_ENDPOINTS[name] as never,
    { runnerInvoke: 5_000, reviewStartRpc: 5_000 } as unknown as EndpointTimeoutTable,
  ) as (host: EndpointHost, ...args: unknown[]) => Promise<unknown>;
  return {
    call: (...args: unknown[]) => call(host, ...args),
    sent: () => (invoke.mock.calls.at(-1) as unknown[] | undefined)?.slice(1, 3),
  };
}

describe('session control wire', () => {
  it('reads a goal and refuses unknown shapes', () => {
    expect(
      parseThreadGoal({ objective: ' Ship ', status: 'active', turnsUsed: 2, maxTurns: 10 }),
    ).toMatchObject({ objective: 'Ship', status: 'active', turnsUsed: 2, maxTurns: 10 });
    expect(parseThreadGoal({ objective: 'Ship', status: 'later' })).toBeNull();
    expect(parseThreadGoal(null)).toBeNull();
    expect(
      readRemotePush({
        deviceId: 'dev-1',
        channel: 'maker:goal:status-changed',
        payload: { sessionId: 's-1', goal: null },
      }),
    ).toMatchObject({ kind: 'goal-status-changed', threadId: 'dev-1::s-1', goal: null });
  });

  it('tells a refused scan from an empty one', () => {
    expect(parseAtResources({ success: false, items: [] })).toBeNull();
    expect(parseAtResources({ success: true, items: [] })).toEqual([]);
    expect(
      parseAtResources({ success: true, items: [{ type: 'dir', relPath: 'src/ui/' }, { type: 'x' }] }),
    ).toEqual([{ type: 'dir', relPath: 'src/ui', name: 'ui' }]);
  });

  it('accepts a review only with a run', () => {
    expect(parseSessionReviewResult({ ok: true, runId: 'r-1' })).toEqual({
      ok: true,
      runId: 'r-1',
      reviewerSessionId: null,
    });
    expect(parseSessionReviewResult({ ok: true })).toEqual({ ok: false });
  });

  it('knows plan mode only when the host reports it', () => {
    expect(parseAgentCapabilities({ planMode: { supported: true } })?.planMode).toBe(true);
    expect(parseAgentCapabilities({ planMode: { supported: false } })?.planMode).toBe(false);
    expect(parseAgentCapabilities({ hasFastMode: true })?.planMode).toBeUndefined();
  });

  it('leaves plan mode out of a send unless it was chosen', () => {
    const createOpts = (planMode?: boolean) =>
      buildQueuedMessagePayload({ text: 'go', ...(planMode === undefined ? {} : { planMode }) })
        .createOpts as Record<string, unknown>;
    expect(createOpts()).not.toHaveProperty('planMode');
    expect(createOpts(true).planMode).toBe(true);
    expect(createOpts(false).planMode).toBe(false);
  });

  it('releases one held message or the whole hold, depending on the host', async () => {
    const hold = endpoint('setQueuedInputHold', async () => null);
    await hold.call('dev-1::s-1', 'q-1', true, true);
    expect(hold.sent()).toEqual(['maker:input:set-hold', ['s-1', 'q-1']]);
    await hold.call('dev-1::s-1', 'q-1', false, true);
    expect(hold.sent()).toEqual([
      'maker:input:set-hold',
      ['s-1', null, { releaseClientId: 'q-1' }],
    ]);
    await hold.call('dev-1::s-1', 'q-1', false, false);
    expect(hold.sent()).toEqual(['maker:input:set-hold', ['s-1', null]]);
  });

  it('leaves the limits to the device until one is picked, and says so when there is none', async () => {
    const set = endpoint('setThreadGoal', async () => ({}));
    await set.call('dev-1::s-1', 'Ship');
    expect(set.sent()).toEqual(['maker:goal:set', [{ sessionId: 's-1', objective: 'Ship' }]]);
    await set.call('dev-1::s-1', 'Ship', null);
    expect(set.sent()?.[1]).toMatchObject([{ limits: { maxTurns: null } }]);
    await set.call('dev-1::s-1', 'Ship', 10);
    expect(set.sent()?.[1]).toMatchObject([{ limits: { maxTurns: 10 } }]);
  });

  it('hides goals and mentions on hosts without the channel', async () => {
    const refuse = async () => {
      throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] nope'), { code: 'CHANNEL_NOT_ALLOWED' });
    };
    expect(await endpoint('getThreadGoal', refuse).call('dev-1::s-1')).toEqual({
      supported: false,
      goal: null,
    });
    expect(await endpoint('scanAtResources', refuse).call('dev-1', 'codex', '/w', '')).toBeNull();
  });
});

describe('@ mentions', () => {
  it('opens on a word that starts with @ and nowhere else', () => {
    expect(atEnd('look at @src/ma')).toEqual({ kind: 'at', query: 'src/ma', from: 9 });
    expect(atEnd('@')).toEqual({ kind: 'at', query: '', from: 1 });
    expect(atEnd('me@example').kind).toBe('none');
    expect(atEnd('@src done').kind).toBe('none');
    expect(atEnd('`@src`').kind).toBe('none');
  });

  it('puts the closest name first and quotes a path with spaces', () => {
    const items = parseAtResources({
      success: true,
      items: scanDemoAtResources(['src/app/main.ts', 'docs/main.ts/readme.md', 'main.ts'], ''),
    })!;
    expect(filterAtResources(items, 'main.ts', 2).map((item) => item.relPath)).toEqual([
      'main.ts',
      'docs/main.ts',
    ]);
    expect(atResourceText({ type: 'dir', name: 'src', relPath: 'src' })).toBe('@src/ ');
    expect(atResourceText({ type: 'file', name: 'a b.md', relPath: 'a b.md' })).toBe('@"a b.md" ');
  });
});

describe('session actions', () => {
  it('reads an action only when the whole message is one', () => {
    expect(parseSessionAction('/plan')).toEqual({ name: 'plan', argument: '' });
    expect(parseSessionAction('/Goal keep CI green')).toEqual({
      name: 'goal',
      argument: 'keep CI green',
    });
    expect(parseSessionAction('/review auth')).toEqual({ name: 'review', argument: 'auth' });
    expect(parseSessionAction('/plan the release')).toBeNull();
    expect(parseSessionAction('/clear everything')).toBeNull();
    expect(parseSessionAction('please /clear')).toBeNull();
    expect(parseSessionAction('/pr')).toBeNull();
  });

  it('steps aside for an agent command with the same name', () => {
    const own = (['plan', 'compact', 'review'] as const).map((name) => ({
      kind: 'desktop' as const,
      name,
      description: '',
    }));
    const roster: NaraSlashCommand[] = [
      { kind: 'agent-builtin', name: 'Compact', description: '' },
      { kind: 'agent-skill', name: 'audit', source: 'user', runtimeCommandName: 'review' },
    ];
    expect(unclaimedSessionCommands(own, roster).map((command) => command.name)).toEqual(['plan']);
  });
});

describe('composer state', () => {
  it('recalls only what the user wrote', () => {
    const user = (key: string, text: string, extra = {}) =>
      ({ kind: 'user', key, text, ...extra }) as TranscriptItem;
    expect(
      collectSentPrompts([
        user('1', 'first'),
        user('2', 'first'),
        user('3', 'from a routine', { automationOrigin: { id: 'a' } }),
        user('4', ' '),
        user('5', 'second'),
      ]),
    ).toEqual(['first', 'second']);
  });

  it('lets rows move past a held one only when holds are per message', () => {
    const pendingQueue = [
      { clientId: 'a', text: 'a' },
      { clientId: 'b', text: 'b', held: true },
      { clientId: 'c', text: 'c' },
    ];
    expect(queueMoveLimit({ pendingQueue })).toBe(1);
    expect(queueMoveLimit({ pendingQueue, queueHoldPerMessage: true })).toBe(3);
  });

  it('keeps the other holds when one message is released', () => {
    const projection = {
      queueHoldPerMessage: true,
      pendingQueue: [{ clientId: 'a', held: true }, { clientId: 'b', held: true }],
    };
    expect(applyDemoQueueHold(projection, null, 'a').pendingQueue).toEqual([
      { clientId: 'a' },
      { clientId: 'b', held: true },
    ]);
  });

  it('offers the action a goal can take', () => {
    const goal = parseThreadGoal({ objective: 'Ship', status: 'active' })!;
    expect(resolveGoalView(goal).action).toBe('pause');
    expect(resolveGoalView({ ...goal, waitingSince: 1 }).action).toBe('wake');
    expect(resolveGoalView({ ...goal, status: 'blocked' })).toMatchObject({
      tone: 'attention',
      action: 'resume',
    });
    expect(resolveGoalView({ ...goal, status: 'budgetLimited' }).action).toBeNull();
    expect(goalTurnChoices(12)).toEqual([null, 10, 12, 25, 50]);
  });
});

describe('files offered from the device file list', () => {
  it('offers each folder once, and files by their name', () => {
    const items = atResourcesFromFiles(['src/app/main.ts', 'src/app/view.ts', 'README.md']);
    expect(items.filter((item) => item.type === 'dir').map((item) => item.relPath)).toEqual([
      'src',
      'src/app',
    ]);
    expect(filterAtResources(items, 'view', 5)[0]).toEqual({
      type: 'file',
      name: 'view.ts',
      relPath: 'src/app/view.ts',
    });
  });

  it('prefers the spelling that was typed when two names look the same', () => {
    const [composed, stored] = ['café.md', 'café.md'.normalize('NFD')];
    const names = (files: string[], query: string) =>
      filterAtResources(atResourcesFromFiles(files), query, 5).map((item) => item.name);
    expect(names([composed, stored], stored)).toEqual([stored, composed]);
    expect(names([stored, composed], composed)).toEqual([composed, stored]);
    const partial = '각.md'.normalize('NFD');
    expect(names([partial], partial.slice(0, 2))).toEqual([partial]);
  });

  it.each(['보고서.pdf', 'ガイド.md', 'Résumé.md'])('matches %s however the name is stored or typed', (name) => {
    const [composed, stored] = [name.normalize('NFC'), name.normalize('NFD')];
    for (const file of [composed, stored]) {
      const items = atResourcesFromFiles([`docs/x${file}`, `docs/${file}`, 'docs/other.txt']);
      for (const query of [composed.slice(0, 2), name.slice(0, 2).normalize('NFD'), composed.toUpperCase()]) {
        expect(filterAtResources(items, query, 5).map((item) => item.relPath)).toEqual([
          `docs/${file}`,
          `docs/x${file}`,
        ]);
      }
    }
  });
});

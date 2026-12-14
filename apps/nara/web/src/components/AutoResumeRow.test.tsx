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
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

import { I18nProvider, LOCALE_STORAGE_KEY } from '../i18n';
import { normalizeInputProjection } from '../inputProjection';
import { buildTranscriptItems, type TranscriptItem } from '../transcriptModel';
import { flattenMessage } from '../transcript/flatten';
import { isUserTurnBoundaryMessage } from '../transcript/turnUsage';
import type { RawMessage } from '../types';
import { TranscriptItemRow } from './thread/TranscriptItemRow';

const noopPreviewImage = () => {};

const user = (id: string, content = 'Follow up on the PR'): RawMessage => ({
  id,
  clientId: id,
  role: 'user',
  content,
});

const assistant = (id: string, content = 'Checking CI status.', agentMeta?: Record<string, unknown>): RawMessage => ({
  id,
  clientId: id,
  role: 'assistant',
  content,
  ...(agentMeta ? { agentMeta } : {}),
});

const errorMsg = (
  id: string,
  message = 'The request failed during streaming.',
  reason: string | null = 'upstream-stream-interrupted',
  extra: Record<string, unknown> = {},
): RawMessage => ({
  id,
  clientId: id,
  role: 'error',
  content: {
    message,
    ...(reason ? { reason } : {}),
    ...extra,
  },
});

const autoResumeMsg = (
  id: string,
  info: Record<string, unknown> = { reason: 'network-recovery', attempt: 1, maxAttempts: 3, sessionTotal: 1 },
  outcome?: 'succeeded' | 'failed',
  content = '[UI_ACTION_TRIGGER] The previous turn errored partway through.',
): RawMessage => ({
  id,
  clientId: id,
  role: 'user',
  content,
  agentMeta: {
    autoResume: true,
    autoResumeInfo: info,
    ...(outcome ? { autoResumeOutcome: outcome } : {}),
  },
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderItem(item: TranscriptItem) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(
      <I18nProvider>
        <TranscriptItemRow
          item={item}
          executorId="runner-1"
          executorOnline={true}
          visible={true}
          onPreviewImage={noopPreviewImage}
        />
      </I18nProvider>,
    );
  });
  return container;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe('auto-resume flattening and error folding', () => {
  it('flattens user autoResume turns with metadata even when content is empty and strips trigger prompt text', () => {
    const [event] = flattenMessage(
      autoResumeMsg('r1', { reason: 'network-recovery', attempt: 2, maxAttempts: 3, sessionTotal: 4 }, 'succeeded', ''),
      0,
    );
    expect(event).toEqual({
      kind: 'auto_resume',
      key: 'r1',
      info: {
        networkRecovery: true,
        attempt: 2,
        maxAttempts: 3,
        sessionTotal: 4,
        outcome: 'succeeded',
      },
    });

    const [errEvent] = flattenMessage(
      errorMsg('e1', 'dispatch trace', 'upstream-server-error', { diagnosticOnly: true }),
      1,
    );
    expect(errEvent).toEqual({
      kind: 'error',
      key: 'e1',
      text: 'dispatch trace',
      reason: 'upstream-server-error',
      diagnosticOnly: true,
    });
    const [legacyEvent] = flattenMessage(
      {
        id: 'r-legacy',
        role: 'user',
        content: '',
        agentMeta: {
          systemCardType: 'auto-resume',
          systemCardData: { reason: 'network-recovery', attempt: 1, maxAttempts: 3, outcome: 'succeeded' },
        },
      },
      2,
    );
    expect(legacyEvent).toEqual({
      kind: 'auto_resume',
      key: 'r-legacy',
      info: {
        networkRecovery: true,
        attempt: 1,
        maxAttempts: 3,
        outcome: 'succeeded',
      },
    });
  });

  it('preserves the first folded error timestamp as the preceding activity closing time without adding retry wait', () => {
    const items = buildTranscriptItems([
      user('ask'),
      { id: 'tu-1', clientId: 'tu-1', toolUseId: 'call-1', role: 'tool_use', content: { toolName: 'Bash', input: { command: 'pnpm test' } }, createdAt: 1_700_000_001_000 },
      { ...errorMsg('e1'), createdAt: 1_700_000_005_000 },
      { ...autoResumeMsg('r1'), createdAt: 1_700_000_015_000 },
    ]);
    expect(items.map((item) => item.kind)).toEqual(['user', 'activity', 'auto_resume']);
    const activity = items[1];
    expect(activity?.kind).toBe('activity');
    if (activity?.kind === 'activity') {
      expect(activity.durationMs).toBe(4_000);
    }
  });

  it('merges a live autoResumePending projection into a matching persisted continuation without duplicating rows', () => {
    const messages = [
      user('ask'),
      errorMsg('e1'),
      autoResumeMsg('r1', { reason: 'network-recovery', attempt: 1, maxAttempts: 3 }),
    ];
    const merged = buildTranscriptItems(messages, null, true, {
      autoResumePending: { networkRecovery: true, attempt: 1, maxAttempts: 3 },
    });
    expect(merged.map((item) => item.key)).toEqual(['ask', 'r1']);
    expect(merged[1]?.kind === 'auto_resume' && merged[1].pending).toBe(true);
    expect(merged[1]?.kind === 'auto_resume' && merged[1].info.hasFoldedError).toBe(true);

    const distinct = buildTranscriptItems(messages, null, true, {
      autoResumePending: { networkRecovery: true, attempt: 2, maxAttempts: 3 },
    });
    expect(distinct.map((item) => item.key)).toEqual(['ask', 'r1', 'auto-resume-pending']);
  });
  it('folds a preceding recovered error into the auto-resume row and passes interruption reason and text', () => {
    const items = buildTranscriptItems([
      user('ask'),
      assistant('reply'),
      errorMsg('failed'),
      autoResumeMsg('resume', {
        reason: 'network-recovery',
        attempt: 1,
        maxAttempts: 3,
        error: 'The request failed during streaming.',
      }),
      assistant('continued', 'Both comments are addressed.'),
    ]);
    expect(items.map((item) => item.key)).toEqual(['ask', 'reply', 'resume', 'continued']);
    const resume = items[2];
    expect(resume?.kind).toBe('auto_resume');
    if (resume?.kind === 'auto_resume') {
      expect(resume.info).toMatchObject({
        networkRecovery: true,
        hasFoldedError: true,
        interruptionReason: 'upstream-stream-interrupted',
        error: 'The request failed during streaming.',
        attempt: 1,
        maxAttempts: 3,
      });
      expect(resume.info.foldedErrors).toBeUndefined();
    }
  });

  it('fills missing auto-resume error text from the folded error without fabricating an interruptionReason', () => {
    const items = buildTranscriptItems([
      user('ask'),
      errorMsg('failed', 'socket hang up', null),
      autoResumeMsg('resume'),
    ]);
    const resume = items[1];
    expect(resume?.kind).toBe('auto_resume');
    if (resume?.kind === 'auto_resume') {
      expect(resume.info.error).toBe('socket hang up');
      expect(resume.info.hasFoldedError).toBe(true);
      expect(resume.info.interruptionReason).toBeUndefined();
    }
  });

  it('retains multiple distinct preceding error texts so none are dropped on expansion', () => {
    const items = buildTranscriptItems([
      user('ask'),
      errorMsg('e1', 'HTTP 502 Bad Gateway', 'upstream-server-error'),
      errorMsg('e2', 'The request failed during streaming.', 'upstream-stream-interrupted'),
      autoResumeMsg('resume'),
    ]);
    expect(items.map((item) => item.key)).toEqual(['ask', 'resume']);
    const resume = items[1];
    expect(resume?.kind).toBe('auto_resume');
    if (resume?.kind === 'auto_resume') {
      expect(resume.info.interruptionReason).toBe('upstream-stream-interrupted');
      expect(resume.info.error).toBe('The request failed during streaming.');
      expect(resume.info.foldedErrors).toEqual([
        'HTTP 502 Bad Gateway',
        'The request failed during streaming.',
      ]);
      const host = renderItem(resume);
      const toggle = host.querySelector<HTMLButtonElement>('button')!;
      act(() => toggle.click());
      const blocks = [...host.querySelectorAll('pre')].map((node) => node.textContent);
      expect(blocks).toEqual(['HTTP 502 Bad Gateway', 'The request failed during streaming.']);
    }
  });

  it('folds intermediate retried errors while keeping the final unrecovered terminal error visible', () => {
    const items = buildTranscriptItems([
      user('ask'),
      errorMsg('e1'),
      autoResumeMsg('r1', { reason: 'network-recovery', attempt: 1, maxAttempts: 3 }, 'failed'),
      errorMsg('e2'),
      autoResumeMsg('r2', { reason: 'network-recovery', attempt: 2, maxAttempts: 3 }, 'failed'),
      errorMsg('e3'),
      autoResumeMsg('r3', { reason: 'network-recovery', attempt: 3, maxAttempts: 3 }, 'failed'),
      errorMsg('e4', 'Final failure'),
    ]);
    expect(items.map((item) => item.key)).toEqual(['ask', 'r1', 'r2', 'r3', 'e4']);
    expect(items[4]).toEqual({
      kind: 'error',
      key: 'e4',
      text: 'Final failure',
      reason: 'upstream-stream-interrupted',
    });
  });

  it('folds preceding errors across route_divider and task_move notes and into auto-resume-pending', () => {
    const acrossSwitch = buildTranscriptItems([
      user('ask'),
      errorMsg('failed'),
      {
        id: 'switch',
        clientId: 'switch',
        role: 'agent_switch',
        content: { fromAgentKind: 'codex', toAgentKind: 'claude-code' },
      },
      autoResumeMsg('resume'),
    ]);
    expect(acrossSwitch.map((item) => item.key)).toEqual(['ask', 'switch', 'resume']);

    const acrossMove = buildTranscriptItems([
      user('ask'),
      errorMsg('failed'),
      assistant('move', '', { taskMove: { from: 'Laptop', to: 'Studio' } }),
      autoResumeMsg('resume'),
    ]);
    expect(acrossMove.map((item) => item.key)).toEqual(['ask', 'move', 'resume']);

    const projection = normalizeInputProjection({
      pendingQueue: [],
      autoResumePending: { attempt: 1, maxAttempts: 3 },
    });
    expect(projection?.autoResumePending).toEqual({ attempt: 1, maxAttempts: 3 });

    const pendingMessages = [user('ask'), errorMsg('failed')];
    const intoPending = buildTranscriptItems(pendingMessages, null, true, {
      autoResumePending: projection?.autoResumePending,
    });
    expect(intoPending.map((item) => item.key)).toEqual(['ask', 'auto-resume-pending']);
    expect(intoPending[1]?.kind === 'auto_resume' && intoPending[1].pending).toBe(true);
    if (intoPending[1]?.kind === 'auto_resume') {
      const host = renderItem(intoPending[1]);
      const toggle = host.querySelector<HTMLButtonElement>('button')!;
      expect(toggle.textContent).toBe('Reconnecting (1/3)');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.querySelector('[aria-live="polite"]')?.textContent).toBe('Reconnecting (1/3)');
      const rail = document.getElementById(toggle.getAttribute('aria-controls')!)!;
      expect(rail.getAttribute('aria-live')).toBeNull();
      expect(rail.getAttribute('hidden')).toBe('until-found');
      act(() => toggle.click());
      expect(rail.hasAttribute('hidden')).toBe(false);
      expect(rail.textContent).toContain('The request failed during streaming.');
    }
    const afterCancel = buildTranscriptItems(pendingMessages, null, false, {
      autoResumePending: null,
    });
    expect(afterCancel.map((item) => item.key)).toEqual(['ask', 'failed']);
  });

  it('drops app-exit-interrupted and diagnosticOnly errors before auto-resume without copying them into the row', () => {
    const items = buildTranscriptItems([
      user('ask'),
      errorMsg('exit', 'Interrupted because the app quit', 'app-exit-interrupted'),
      errorMsg('diag', 'internal diagnostic trace', 'upstream-server-error', { diagnosticOnly: true }),
      autoResumeMsg('resume', { reason: 'app-exit', attempt: 1, maxAttempts: 3 }),
    ]);
    expect(items.map((item) => item.key)).toEqual(['ask', 'resume']);
    const resume = items[1];
    expect(resume?.kind).toBe('auto_resume');
    if (resume?.kind === 'auto_resume') {
      expect(resume.info).toEqual({ attempt: 1, maxAttempts: 3 });
    }
  });

  it('keeps errors visible when trailing or followed by a normal user or assistant message', () => {
    expect(buildTranscriptItems([user('ask'), errorMsg('failed')]).map((item) => item.key)).toEqual([
      'ask',
      'failed',
    ]);
    expect(
      buildTranscriptItems([user('ask'), errorMsg('failed'), user('again', 'Retry')]).map((item) => item.key),
    ).toEqual(['ask', 'failed', 'again']);
    expect(
      buildTranscriptItems([user('ask'), errorMsg('failed'), assistant('note', 'Still here'), autoResumeMsg('r1')]).map(
        (item) => item.key,
      ),
    ).toEqual(['ask', 'failed', 'note', 'r1']);
  });
});

describe('turnUsage boundary and aggregation across auto-resume', () => {
  it('treats agentMeta.autoResume and legacy systemCardType auto-resume as non-boundary messages', () => {
    expect(isUserTurnBoundaryMessage(user('u1'))).toBe(true);
    expect(isUserTurnBoundaryMessage(autoResumeMsg('r1'))).toBe(false);
    expect(
      isUserTurnBoundaryMessage({
        id: 'r-legacy',
        role: 'user',
        content: '',
        agentMeta: { systemCardType: 'auto-resume' },
      }),
    ).toBe(false);
  });

  it('aggregates assistant turnUsage tokens across an auto-resume continuation turn', () => {
    const items = buildTranscriptItems([
      user('u1'),
      assistant('a1', 'Part 1', {
        turnUsageDetails: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      }),
      errorMsg('e1'),
      autoResumeMsg('r1', { reason: 'network-recovery', attempt: 1, maxAttempts: 3 }, 'succeeded'),
      assistant('a2', 'Part 2', {
        turnUsageDetails: { inputTokens: 1500, outputTokens: 300, totalTokens: 1800 },
      }),
    ]);
    const finalAssistant = items.find((item) => item.key === 'a2');
    expect(finalAssistant?.kind).toBe('assistant');
    if (finalAssistant?.kind === 'assistant') {
      expect(finalAssistant.usage).toMatchObject({
        aggregated: true,
        inputTokens: 2500,
        outputTokens: 500,
        totalTokens: 3000,
      });
    }
  });
});

describe('AutoResumeRow rendering', () => {
  it.each([
    {
      name: 'stream interruption reason code',
      info: {
        networkRecovery: true as const,
        attempt: 1,
        maxAttempts: 3,
        outcome: 'succeeded' as const,
        interruptionReason: 'upstream-stream-interrupted',
        error: 'The request failed during streaming.',
      },
      expected: 'Stream interrupted · resumed (1/3)',
    },
    {
      name: 'legacy stream interruption message without reason code',
      info: {
        networkRecovery: true as const,
        attempt: 1,
        maxAttempts: 3,
        outcome: 'succeeded' as const,
        error: 'stream disconnected before completion: stream closed before response.completed',
      },
      expected: 'Stream interrupted · resumed (1/3)',
    },
    {
      name: 'idle timeout interruption',
      info: {
        networkRecovery: true as const,
        attempt: 1,
        maxAttempts: 3,
        outcome: 'succeeded' as const,
        interruptionReason: 'upstream_response_idle_timeout',
        error: 'No response from upstream',
      },
      expected: 'No response · resumed (1/3)',
    },
    {
      name: 'server error interruption with failed outcome',
      info: {
        networkRecovery: true as const,
        attempt: 2,
        maxAttempts: 3,
        outcome: 'failed' as const,
        interruptionReason: 'upstream-server-error',
        error: 'Internal server error',
      },
      expected: 'Service error · failed (2/3)',
    },
    {
      name: 'pending network recovery interruption',
      pending: true as const,
      info: {
        networkRecovery: true as const,
        attempt: 1,
        maxAttempts: 3,
        interruptionReason: 'upstream-stream-interrupted',
        error: 'The request failed during streaming.',
      },
      expected: 'Stream interrupted · reconnecting (1/3)',
    },
    {
      name: 'network fallback interruption',
      info: {
        networkRecovery: true as const,
        attempt: 1,
        maxAttempts: 3,
        outcome: 'succeeded' as const,
        error: 'TypeError: fetch failed',
      },
      expected: 'Network restored · resumed (1/3)',
    },
  ])('displays terse interruption label for $name', ({ info, pending, expected }) => {
    const host = renderItem({
      kind: 'auto_resume',
      key: 'r1',
      clientId: 'r1',
      ...(pending ? { pending: true } : {}),
      info,
    });
    const button = host.querySelector<HTMLButtonElement>('button')!;
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.textContent).toBe(expected);
  });

  it('reveals redacted folded error text and clickable links when expanded, and opens on beforematch', () => {
    const host = renderItem({
      kind: 'auto_resume',
      key: 'r1',
      clientId: 'r1',
      info: {
        networkRecovery: true,
        attempt: 1,
        maxAttempts: 3,
        outcome: 'succeeded',
        hasFoldedError: true,
        interruptionReason: 'upstream-stream-interrupted',
        error:
          'Stream failed.\nAuthorization: Bearer test-token-value-123456\nSee https://status.example.com/incidents/42?token=secret-param',
      },
    });
    const toggle = host.querySelector<HTMLButtonElement>('button')!;
    const controlsId = toggle.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const rail = document.getElementById(controlsId!)!;
    expect(rail.getAttribute('hidden')).toBe('until-found');
    expect(rail.textContent).not.toContain('test-token-value-123456');
    expect(rail.textContent).not.toContain('secret-param');

    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(rail.hasAttribute('hidden')).toBe(false);
    expect(rail.textContent).toContain('Stream failed.');
    expect(rail.textContent).toContain('[REDACTED]');
    const link = host.querySelector<HTMLAnchorElement>('a')!;
    expect(link).toBeTruthy();
    expect(link.getAttribute('href')).toContain('https://status.example.com/incidents/42');
    expect(link.getAttribute('href')).not.toContain('secret-param');

    act(() => toggle.click());
    expect(rail.getAttribute('hidden')).toBe('until-found');
    act(() => {
      rail.dispatchEvent(new Event('beforematch'));
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(rail.hasAttribute('hidden')).toBe(false);
  });

  it('renders bare auto-resume rows statically and updates when memoized info changes', () => {
    const host = renderItem({ kind: 'auto_resume', key: 'r-static', info: {} });
    expect(host.querySelector('button')).toBeNull();
    expect(host.textContent).toBe('Empty response · resumed');

    renderItem({
      kind: 'auto_resume',
      key: 'r-static',
      info: {
        hasFoldedError: true,
        error: 'socket hang up',
        attempt: 1,
        maxAttempts: 3,
        sessionTotal: 2,
      },
    });
    const toggle = host.querySelector<HTMLButtonElement>('button')!;
    expect(toggle.textContent).toBe('Auto-resumed');
    act(() => toggle.click());
    expect(host.textContent).toContain('socket hang up');
    expect(host.textContent).toContain('Attempt 1/3');
    expect(host.textContent).toContain('2 reconnects');

    renderItem({
      kind: 'auto_resume',
      key: 'r-static',
      info: { hasFoldedError: true, error: 'socket hang up', attempt: 1, maxAttempts: 3, sessionTotal: 1 },
    });
    expect(host.textContent).toMatch(/1 reconnect$/);
  });
});

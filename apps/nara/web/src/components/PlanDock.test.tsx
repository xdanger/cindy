// @vitest-environment jsdom
// Basis: the web client showed no task list at all, while the desktop pins the agent's current
//   plan above the composer. The dock must show the plan the agent is on now and nothing else:
//   not a subagent's list, not a plan a later request replaced, not one that was over on load.
// Coverage gap: maker-shared tests cover plan grouping on desktop-shaped rows; nothing covered
//   Nara's raw rows and live stream entering that scan, or what the dock puts on screen.
// Minimal failing input: one stored `update_plan` call with two steps. The dock must read "0/2"
//   and name the step in progress.
// Tier: unit (real component, real plan from `deriveThreadPlan`, in-memory rows)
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

import {
  applyLivePlanRewrite,
  deriveThreadPlan,
  replayLivePlanRewrites,
  type DeriveThreadPlanOptions,
  type ThreadPlan,
} from '../agentPlan';
import { I18nProvider } from '../i18n';
import type { LiveStreamingInput, LiveStreamingTool } from '../transcriptModel';
import type { RawMessage } from '../types';
import { PlanDock } from './PlanDock';

type Status = 'pending' | 'in_progress' | 'completed';
const steps = (...statuses: Status[]) =>
  statuses.map((status, index) => ({ step: `step ${index + 1}`, status }));

const user = (id: string, agentMeta?: Record<string, unknown>): RawMessage => ({
  id,
  clientId: id,
  role: 'user',
  content: `request ${id}`,
  ...(agentMeta ? { agentMeta } : {}),
});
const updatePlan = (
  toolUseId: string,
  statuses: Status[],
  extra?: Record<string, unknown>,
): RawMessage => ({
  id: `${toolUseId}-row`,
  toolUseId,
  role: 'tool_use',
  content: { toolName: 'update_plan', input: { plan: steps(...statuses) }, ...extra },
});
const todoWrite = (
  toolUseId: string,
  statuses: Status[],
  agentMeta?: Record<string, unknown>,
): RawMessage => ({
  id: `${toolUseId}-row`,
  toolUseId,
  role: 'tool_use',
  content: {
    toolName: 'TodoWrite',
    input: { todos: statuses.map((status, index) => ({ content: `todo ${index + 1}`, status })) },
  },
  ...(agentMeta ? { agentMeta } : {}),
});
const live = (
  entries: Array<{ tool: LiveStreamingTool; updatedLive?: boolean }>,
): LiveStreamingInput => ({
  text: '',
  thinking: '',
  tools: entries.map((entry) => entry.tool),
  timeline: entries.map((entry, index) => ({ kind: 'tool_use', key: `live-${index}`, ...entry })),
});
const progressOf = (plan: ThreadPlan | null) =>
  plan ? plan.todos.map((todo) => todo.status) : null;

describe('deriveThreadPlan', () => {
  it('reads the current plan from a stored call, and from tool blocks inside an assistant message', () => {
    const stored = deriveThreadPlan([user('u1'), updatePlan('p1', ['completed', 'in_progress', 'pending'])]);
    expect(progressOf(stored)).toEqual(['completed', 'in_progress', 'pending']);
    expect(stored?.todos[1]?.content).toBe('step 2');
    expect(stored?.retired).toBe(false);

    const nested = deriveThreadPlan([
      user('u1'),
      {
        id: 'a1',
        role: 'assistant',
        content: [
          { type: 'text', text: 'on it' },
          {
            type: 'tool_use',
            id: 'p1',
            name: 'TodoWrite',
            input: { todos: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }] },
          },
        ],
      },
    ]);
    expect(progressOf(nested)).toEqual(['in_progress', 'pending']);
  });

  it('does not pin a one-step plan', () => {
    expect(deriveThreadPlan([user('u1'), updatePlan('p1', ['in_progress'])])).toBeNull();
  });

  it('follows a streaming call before its row is stored, under the key the stored row keeps', () => {
    const tool: LiveStreamingTool = {
      name: 'update_plan',
      toolUseId: 'p1',
      input: { plan: steps('in_progress', 'pending') },
    };
    const streaming = deriveThreadPlan([user('u1')], live([{ tool }]), { inTurn: true });
    expect(progressOf(streaming)).toEqual(['in_progress', 'pending']);
    const stored = deriveThreadPlan([user('u1'), updatePlan('p1', ['in_progress', 'pending'])]);
    expect(streaming?.key).toBe(stored?.key);
  });

  it('lets a live rewrite of a stored call win, and ignores a live echo that changed nothing', () => {
    const messages = [user('u1'), updatePlan('p1', ['in_progress', 'pending'])];
    const newer: LiveStreamingTool = {
      name: 'update_plan',
      toolUseId: 'p1',
      input: { plan: steps('completed', 'in_progress') },
    };
    expect(progressOf(deriveThreadPlan(messages, live([{ tool: newer, updatedLive: true }])))).toEqual([
      'completed',
      'in_progress',
    ]);
    // Without the rewrite mark the entry is the announcement the stored row came from. Here its
    // input is made older than the row to prove the row is what gets shown.
    const echo: LiveStreamingTool = {
      name: 'update_plan',
      toolUseId: 'p1',
      input: { plan: steps('pending', 'pending') },
    };
    expect(progressOf(deriveThreadPlan(messages, live([{ tool: echo }])))).toEqual(['in_progress', 'pending']);
  });

  it('keeps a live rewrite of the stored Codex plan after the stream has moved on', () => {
    // Codex rewrites one call per turn and the host only announces the rewrite as a live event.
    // Once that event leaves the stream (a thread opened mid-run never had it there, and a stored
    // reply trims it), the row is all that is left, so the row itself must take the rewrite.
    const stored = [user('u1'), updatePlan('plan:t1', ['in_progress', 'pending'])];
    const rewritten = applyLivePlanRewrite(stored, {
      name: 'update_plan',
      toolUseId: 'plan:t1',
      input: { plan: steps('completed', 'in_progress') },
    });
    expect(progressOf(deriveThreadPlan(rewritten, null, { inTurn: true }))).toEqual(['completed', 'in_progress']);

    // The same event again changes nothing, and other calls leave the plan row alone.
    expect(
      applyLivePlanRewrite(rewritten, {
        name: 'update_plan',
        toolUseId: 'plan:t1',
        input: { plan: steps('completed', 'in_progress') },
      }),
    ).toBe(rewritten);
    expect(applyLivePlanRewrite(rewritten, { name: 'Bash', toolUseId: 'plan:t1', input: { command: 'ls' } })).toBe(rewritten);

    // A rewrite after the host closed the row means the turn went on: the plan is open again.
    const closed = [user('u1'), updatePlan('plan:t1', ['completed', 'in_progress'], { terminalPlanSnapshot: true })];
    const reopened = applyLivePlanRewrite(closed, {
      name: 'update_plan',
      toolUseId: 'plan:t1',
      input: { plan: steps('completed', 'in_progress') },
    });
    expect(deriveThreadPlan(closed)?.retired).toBe(true);
    expect(deriveThreadPlan(reopened, null, { inTurn: true })?.retired).toBe(false);
  });

  it('puts a rewrite back on top of a history read that started before it', () => {
    // The read left before the rewrite and answers with the older row.
    const answer = [user('u1'), updatePlan('plan:t1', ['in_progress', 'pending'])];
    const rewrites = [
      { threadId: 'dev-1::s1', rev: 8, event: { name: 'update_plan', toolUseId: 'plan:t1', input: { plan: steps('completed', 'in_progress') } } },
    ];
    expect(progressOf(deriveThreadPlan(replayLivePlanRewrites(answer, rewrites, 'dev-1::s1', 7)))).toEqual([
      'completed',
      'in_progress',
    ]);
    // A read that started after the rewrite already saw it, or something newer: it stands.
    expect(replayLivePlanRewrites(answer, rewrites, 'dev-1::s1', 8)).toBe(answer);
    // Another thread's rewrite never applies.
    expect(replayLivePlanRewrites(answer, rewrites, 'dev-1::s2', 0)).toBe(answer);
  });

  it('reads a Claude task list whose result is stored as JSON text', () => {
    const plan = deriveThreadPlan([
      user('u1'),
      { id: 'tl-use', toolUseId: 'tl1', role: 'tool_use', content: { toolName: 'TaskList', input: {} } },
      {
        id: 'tl-result',
        toolUseId: 'tl1',
        role: 'tool_result',
        content: JSON.stringify({
          tasks: [
            { id: '1', subject: 'first', status: 'completed' },
            { id: '2', subject: 'second', status: 'in_progress' },
          ],
        }),
      },
    ]);
    expect(plan?.todos.map((todo) => `${todo.status}:${todo.content}`)).toEqual([
      'completed:first',
      'in_progress:second',
    ]);
  });

  it('keeps a subagent list, stored or streaming, away from the main plan', () => {
    const messages = [
      user('u1'),
      todoWrite('p1', ['in_progress', 'pending']),
      todoWrite('sub1', ['completed', 'completed', 'in_progress'], { parentToolUseId: 'toolu_agent1' }),
    ];
    expect(progressOf(deriveThreadPlan(messages))).toEqual(['in_progress', 'pending']);
    const liveSub: LiveStreamingTool = {
      name: 'TodoWrite',
      toolUseId: 'sub2',
      input: { todos: [{ content: 'x', status: 'in_progress' }, { content: 'y', status: 'pending' }, { content: 'z', status: 'pending' }] },
      agentMeta: { parentToolUseId: 'toolu_agent1' },
    };
    expect(progressOf(deriveThreadPlan(messages, live([{ tool: liveSub }])))).toEqual(['in_progress', 'pending']);
  });

  it.each<[string, RawMessage[], DeriveThreadPlanOptions, boolean]>([
    ['an unfinished plan stays open after its turn stops', [user('u1'), updatePlan('p1', ['completed', 'in_progress'])], {}, false],
    ['a new request retires the previous plan', [user('u1'), updatePlan('p1', ['completed', 'in_progress']), user('u2')], {}, true],
    ['a steer message does not retire it', [user('u1'), updatePlan('p1', ['completed', 'in_progress']), user('u2', { delivery: 'steer' })], {}, false],
    ['a scheduled run does not retire it', [user('u1'), updatePlan('p1', ['completed', 'in_progress']), user('u2', { origin: { kind: 'scheduler' } })], {}, false],
    ['a fully checked list is over', [user('u1'), todoWrite('p1', ['completed', 'completed'])], {}, true],
    ['a fully checked Codex plan stays up while its turn runs', [user('u1'), updatePlan('p1', ['completed', 'completed'])], { inTurn: true }, false],
    ['a plan the host closed with its turn is over, even with steps left', [user('u1'), updatePlan('p1', ['completed', 'in_progress'], { terminalPlanSnapshot: true })], {}, true],
    ['a failed Codex turn keeps its fully checked plan up', [user('u1'), updatePlan('p1', ['completed', 'completed'], { turnCompleted: false })], {}, false],
  ])('%s', (_name, messages, options, retired) => {
    expect(deriveThreadPlan(messages, null, options)?.retired).toBe(retired);
  });
});

describe('PlanDock', () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = (plan: ThreadPlan | null, props: { running?: boolean; hidden?: boolean } = {}) =>
    act(() => {
      root.render(
        <I18nProvider>
          <PlanDock plan={plan} running={props.running ?? false} hidden={props.hidden} />
        </I18nProvider>,
      );
    });
  const dock = () => container.querySelector<HTMLElement>('[data-plan-dock]');
  const head = () => container.querySelector<HTMLButtonElement>('.nara-plan-head')!;
  const stepRows = () =>
    [...container.querySelectorAll<HTMLElement>('[data-plan-status]')].map(
      (el) => `${el.dataset.planStatus}:${el.querySelector('.nara-plan-step-text')?.textContent}`,
    );
  const planOf = (...statuses: Status[]) => deriveThreadPlan([user('u1'), updatePlan('p1', statuses)])!;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.useRealTimers();
  });

  it('rests as one row with the count and the step in hand, and opens into the full list', () => {
    render(planOf('completed', 'in_progress', 'pending'));
    expect(head().textContent).toBe('1/3step 2');
    expect(head().getAttribute('aria-expanded')).toBe('false');
    expect(stepRows()).toEqual([]);

    act(() => head().click());
    expect(head().getAttribute('aria-expanded')).toBe('true');
    expect(stepRows()).toEqual(['completed:step 1', 'in_progress:step 2', 'pending:step 3']);
  });

  it('remembers that the list was opened', () => {
    render(planOf('in_progress', 'pending'));
    act(() => head().click());
    act(() => root.unmount());
    root = createRoot(container);
    render(planOf('in_progress', 'pending'));
    expect(stepRows()).toHaveLength(2);
  });

  it('names the next step when nothing is marked in progress', () => {
    render(planOf('completed', 'pending', 'pending'));
    expect(head().textContent).toBe('1/3step 2');
  });

  it('never shows a plan that was already over when the thread opened', () => {
    render(deriveThreadPlan([user('u1'), updatePlan('p1', ['completed', 'in_progress']), user('u2')]));
    expect(dock()).toBeNull();
  });

  it('shows a plan finishing on screen for a moment, then leaves', () => {
    render(deriveThreadPlan([user('u1'), todoWrite('p1', ['completed', 'in_progress'])]));
    expect(head().textContent).toContain('1/2');

    render(deriveThreadPlan([user('u1'), todoWrite('p1', ['completed', 'in_progress']), todoWrite('p2', ['completed', 'completed'])]));
    expect(head().textContent).toContain('2/2');
    act(() => void vi.advanceTimersByTime(1_900));
    expect(dock()).not.toBeNull();
    act(() => void vi.advanceTimersByTime(200));
    expect(dock()).toBeNull();
  });

  it('gives way while something else owns the bottom area, and returns after', () => {
    const plan = planOf('in_progress', 'pending');
    render(plan, { hidden: true });
    expect(dock()).toBeNull();
    render(plan);
    expect(dock()).not.toBeNull();
  });

  it('renders concentric integer-sized SVGs for in-progress and matching ring SVG for pending steps', () => {
    const plan = planOf('completed', 'in_progress', 'pending');
    render(plan, { running: true });
    act(() => head().click());

    const activeRow = container.querySelector<HTMLElement>('[data-plan-status="in_progress"]')!;
    const activeIcon = activeRow.querySelector<HTMLElement>('.nara-plan-step-icon.is-current')!;
    expect(activeIcon.classList.contains('is-running')).toBe(true);
    const ring = activeIcon.querySelector('svg[data-plan-step-ring="true"]');
    const dotWrapper = activeIcon.querySelector('span.nara-plan-step-light[data-plan-step-light-dot="true"]');
    const dotSvg = dotWrapper?.querySelector('svg');
    const ringCircle = ring?.querySelector('circle');
    const dotCircle = dotSvg?.querySelector('circle');

    expect(ring?.getAttribute('width')).toBe('16');
    expect(ring?.getAttribute('height')).toBe('16');
    expect(ring?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(dotSvg?.getAttribute('width')).toBe('16');
    expect(dotSvg?.getAttribute('height')).toBe('16');
    expect(dotSvg?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(ringCircle?.getAttribute('cx')).toBe('12');
    expect(ringCircle?.getAttribute('cy')).toBe('12');
    expect(ringCircle?.getAttribute('stroke')).toBe('currentColor');
    expect(dotCircle?.getAttribute('cx')).toBe('12');
    expect(dotCircle?.getAttribute('cy')).toBe('12');
    expect(dotCircle?.getAttribute('fill')).toBe('currentColor');

    const pendingRing = container.querySelector('[data-plan-status="pending"] .nara-plan-step-icon.is-pending svg');
    const pendingCircle = pendingRing?.querySelector('circle');
    expect(pendingRing?.getAttribute('width')).toBe('16');
    expect(pendingRing?.getAttribute('height')).toBe('16');
    expect(pendingRing?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(pendingCircle?.getAttribute('cx')).toBe('12');
    expect(pendingCircle?.getAttribute('cy')).toBe('12');
    expect(pendingCircle?.getAttribute('stroke')).toBe('currentColor');

    render(plan, { running: false });
    expect(activeIcon.classList.contains('is-running')).toBe(false);
    expect(activeIcon.querySelector('[data-plan-step-light-dot="true"]')).not.toBeNull();
  });
});

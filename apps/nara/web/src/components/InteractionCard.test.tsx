// @vitest-environment jsdom
// Basis: Pending interaction cards and inline transcript history cards must never expose raw JSON dumps, must show desktop-only guidance for opaque host confirmations, and must submit accurate structured decisions for remote-actionable interactions (permission, ask_user_question, plan_review, plugin_setup, and remote ghost_grant_confirm).
// Coverage gap: Nara had no component tests for InteractionCard or transcript ask_user/plan_review cards, allowing raw JSON fallbacks and missing interaction flows to ship unnoticed.
// Minimal failing input: Mounting InteractionCard with an opaque ghost_grant_confirm projection, a remote-enabled ghost_grant_confirm snapshot, an ask_user_question with ACP prefix + multiSelect, and a high-risk permission request.
// Tier: unit
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyAskUserCard } from '@cindy/maker-shared/interaction';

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

import { I18nProvider } from '../i18n';
import { ThreadLiveStateStore } from '../net/threadLiveState';
import type { PendingInteractionEntry } from '../types';
import {
  InteractionCard,
  TranscriptAskUserCard,
  TranscriptPlanReviewCard,
} from './InteractionCard';

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('InteractionCard and transcript history cards', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('nara-locale', 'en');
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

  const renderNode = (node: React.ReactNode) => {
    act(() => {
      root.render(<I18nProvider>{node}</I18nProvider>);
    });
  };

  it('renders opaque desktop-only ghost_grant_confirm cleanly without leaking raw JSON or opaque requestId', () => {
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ghost_grant_confirm',
        requestId: 'desktop-confirm-f2e66f72958d1733a55eeb1a88dc726de71db193088178f689209a7eea3b4bbb',
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={vi.fn(async () => {})} />);

    expect(container.textContent).toContain('File access confirmation');
    expect(container.textContent).toContain('Desktop');
    expect(container.textContent).toContain('Confirm in Cindy on your computer to continue.');
    expect(container.textContent).not.toContain('desktop-confirm-f2e66f7');
    expect(container.querySelector('pre')).toBeNull();
  });

  it('renders interactive ghost_grant_confirm when host sets remoteConfirmSupported and submits allowDirs', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ghost_grant_confirm',
        requestId: 'ghost-grant-1',
        remoteConfirmSupported: true,
        ghostId: 'cindy-github',
        ghostName: 'GitHub',
        lane: 'attachments',
        items: [
          {
            name: 'report.png',
            absPath: '/Users/demo/Desktop/report.png',
            size: 2048,
            mimeType: 'image/png',
          },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).toContain('GitHub requests file access');
    expect(container.textContent).toContain('/Users/demo/Desktop/report.png');
    expect(container.textContent).toContain('2.0 KB');

    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    act(() => {
      checkbox.click();
    });

    const allowBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Allow'),
    );
    expect(allowBtn).toBeDefined();
    await act(async () => {
      allowBtn!.click();
    });

    expect(onResolve).toHaveBeenCalledWith('ghost-grant-1', {
      kind: 'ghost_grant_confirm',
      confirmed: true,
      allowDirs: true,
    });
  });

  it('strips ACP question prefix, avoids duplicate header, and submits selected option or custom answer', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'acp-elicitation-1',
        questions: [
          {
            id: 'q1',
            header: 'Which option do you prefer?',
            question: 'The agent has a question.\n\nWhich option do you prefer?',
            options: [
              { label: 'Option A', description: 'Fastest path' },
              { label: 'Option B' },
            ],
            multiSelect: false,
          },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).not.toContain('The agent has a question.');
    expect(container.querySelector('.nara-icard-qheader')).toBeNull();
    expect(container.textContent).toContain('Fastest path');

    const radioButtons = [...container.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
    expect(radioButtons).toHaveLength(2);
    act(() => {
      radioButtons[0]!.click();
    });
    expect(radioButtons[0]!.getAttribute('aria-checked')).toBe('true');

    // Typing a custom answer clears single-select radio highlight and submits custom text.
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    act(() => {
      setNativeInputValue(input, 'Custom choice');
    });
    expect(radioButtons[0]!.getAttribute('aria-checked')).toBe('false');

    const submitBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Submit'),
    );
    await act(async () => {
      submitBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith('acp-elicitation-1', {
      kind: 'ask_user_question',
      answers: { q1: 'Custom choice' },
    });
  });

  it('arms high-risk shell permissions for two-step confirmation before resolving', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'permission',
        requestId: 'perm-1',
        toolName: 'Bash',
        input: { command: 'git reset --hard HEAD' },
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).toContain('High risk');
    const allowBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Allow'),
    );
    expect(allowBtn).toBeDefined();

    // First click arms confirmation instead of immediately approving.
    await act(async () => {
      allowBtn!.click();
    });
    expect(onResolve).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Confirm allow');

    // Second click sends the allow decision.
    const confirmBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Confirm allow'),
    );
    await act(async () => {
      confirmBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith(
      'perm-1',
      expect.objectContaining({ kind: 'permission', behavior: 'allow' }),
    );
  });

  it('offers session-scoped Always allow for non-high-risk permissions', async () => {
    const onResolve = vi.fn(async () => {});
    const suggestion = { type: 'addRules', destination: 'session', rules: [{ toolName: 'Read' }] };
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'permission',
        requestId: 'perm-2',
        toolName: 'Read',
        input: { file_path: '/work/README.md' },
        suggestions: [suggestion],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    const alwaysBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Always allow'),
    );
    expect(alwaysBtn).toBeDefined();
    await act(async () => {
      alwaysBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith(
      'perm-2',
      expect.objectContaining({
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [suggestion],
      }),
    );
  });

  it('renders plugin_setup steps and allows remote cancellation when cancel-only', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'plugin_setup',
        requestId: 'setup-1',
        revision: 2,
        ghost: { id: 'xd-feishu', name: 'XD Feishu' },
        steps: [
          { id: 's1', groupId: 'g1', groupMode: 'all', title: 'Sign in', description: '', phase: 'pending' },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).toContain('Set up XD Feishu');
    expect(container.textContent).toContain('Sign in');
    const cancelBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Cancel request'),
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith('setup-1', {
      kind: 'plugin_setup',
      action: 'cancel',
      expectedRevision: 2,
    });
  });

  it('renders TranscriptAskUserCard and TranscriptPlanReviewCard cleanly without JSON', () => {
    const classification = classifyAskUserCard({
      status: 'answered',
      questions: [{ id: 'q1', question: 'Confirm `ghost_grant_confirm` scope?' }],
      answers: { q1: 'Do both' },
    });
    renderNode(
      <>
        <TranscriptAskUserCard classification={classification} />
        <TranscriptPlanReviewCard
          status="approved"
          plan="# Ready"
          planFilePath="/work/plan.md"
        />
      </>,
    );

    expect(container.textContent).toContain('Answered');
    expect(container.textContent).toContain('Do both');
    expect(container.textContent).toContain('Plan review');
    expect(container.textContent).toContain('Approved');
    expect(container.textContent).toContain('plan.md');
    expect(container.querySelector('.nara-tcard-toggle')?.getAttribute('aria-label')).toBe('Expand');
    expect(container.querySelector('pre')).toBeNull();
  });

  it('withholds Allow for unverified custom-market plugin installs and preserves IM source context', () => {
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'permission',
        requestId: 'perm-plugin-unverified',
        toolName: 'cindy.plugin.install',
        description: 'Feishu · Alice: Install helper\n\nInstall custom plugin',
        metadata: { imSourceDescription: 'Feishu · Alice: Install helper' },
        input: {
          ghost_id: 'custom-helper',
          version: '1.0.0',
          operation: 'install',
          origin: 'custom-market',
        },
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={vi.fn(async () => {})} />);

    expect(container.textContent).toContain('Feishu · Alice: Install helper');
    expect(container.textContent).toContain('verified repository');
    const buttons = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons.some((label) => label?.includes('Deny'))).toBe(true);
    expect(buttons.some((label) => label?.includes('Allow'))).toBe(false);
  });

  it('allows custom-market plugin installs when host provides a valid host/owner/repo source identity', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'permission',
        requestId: 'perm-plugin-verified',
        toolName: 'cindy.plugin.install',
        input: {
          ghost_id: 'custom-helper',
          version: '1.2.0',
          operation: 'install',
          origin: 'custom-market',
          source: {
            kind: 'git',
            repository: 'github.com/acme/plugins',
            ref: 'main',
            sourceId: '_abcDEF0123456789-xyzA',
          },
        },
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    expect(container.textContent).toContain('github.com/acme/plugins (main)');
    const allowBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Allow'),
    );
    expect(allowBtn).toBeDefined();
    await act(async () => {
      allowBtn!.click();
    });
    expect(onResolve).toHaveBeenCalledWith(
      'perm-plugin-verified',
      expect.objectContaining({ kind: 'permission', behavior: 'allow' }),
    );
  });

  it('handles prototype-named and __proto__ question IDs safely when submitting and skipping', async () => {
    const onResolve = vi.fn(async () => {});
    const entry: PendingInteractionEntry = {
      request: {
        kind: 'ask_user_question',
        requestId: 'acp-proto-1',
        questions: [
          { id: '__proto__', question: 'Proto field?' },
          { id: 'constructor', question: 'Constructor name?' },
          { id: 'toString', question: 'Format?' },
        ],
      },
    };
    renderNode(<InteractionCard entry={entry} onResolve={onResolve} />);

    const inputs = [...container.querySelectorAll('input[type="text"]')] as HTMLInputElement[];
    expect(inputs).toHaveLength(3);
    act(() => {
      setNativeInputValue(inputs[0]!, 'proto-answer');
    });

    const submitBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Submit'),
    ) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });
    expect(onResolve).toHaveBeenCalledTimes(1);
    const [, submittedDecision] = onResolve.mock.calls[0] as unknown as [
      string,
      { kind: string; answers: Record<string, string> },
    ];
    expect(submittedDecision.kind).toBe('ask_user_question');
    expect(Object.prototype.hasOwnProperty.call(submittedDecision.answers, '__proto__')).toBe(true);
    expect(submittedDecision.answers['__proto__']).toBe('proto-answer');

    const skipBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Skip'),
    );
    expect(skipBtn).toBeDefined();
    await act(async () => {
      skipBtn!.click();
    });
    expect(onResolve).toHaveBeenLastCalledWith('acp-proto-1', {
      kind: 'ask_user_question',
      answers: {},
      skippedKeys: ['__proto__', 'constructor', 'toString'],
    });
  });

  it('updates same-requestId plugin_setup revisions in ThreadLiveStateStore instead of keeping revision 1', () => {
    const store = new ThreadLiveStateStore();
    store.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 'sess-1',
      request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 },
    });
    const updated = store.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 'sess-1',
      request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 2 },
    });
    expect(updated?.pendingInteractions).toHaveLength(1);
    expect(updated?.pendingInteractions[0]?.request?.revision).toBe(2);
  });
});

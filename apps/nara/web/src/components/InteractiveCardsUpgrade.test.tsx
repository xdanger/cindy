// @vitest-environment jsdom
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

import { PLUGIN_OAUTH_CHANNEL } from '@cindy/device-link';
import { I18nProvider } from '../i18n';
import { clearAllInteractionDrafts, issueConfirmDraftStore } from '../interactionQuestionModel';
import { createDemoPluginOauthHost } from '../dev/demoPluginOauth';
import type { DemoThreadRecord } from '../dev/demoSeed';
import { shouldOptimisticallyDropInteraction } from '../threadSessionStore';
import { isUserTurnBoundaryMessage } from '../transcript/turnUsage';
import { buildTranscriptItems } from '../transcriptModel';
import type { InteractionRequest, PendingInteractionEntry } from '../types';
import {
  CollapsedInteractionBar,
  InteractionCard,
  TranscriptInputHandoffRecordRow,
  formatInteractionNotificationSummary,
} from './InteractionCard';
import { normalizeIssuePublicName } from './interactions/IssueConfirmInteractionCard';

const TEST_AUTH = {
  deviceId: 'demo-web-device-01',
  region: 'global' as const,
  userId: 'demo-user-01',
};

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  let elapsed = 0;
  while (!predicate()) {
    if (elapsed > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    elapsed += 50;
  }
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeIssueReq(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-issue-1',
    kind: 'issue_confirm',
    remoteConfirmSupported: true,
    draft: {
      title: 'Reconnect drops pending card',
      body: '### Details\nTicket expires after wake.\n\n## 相关日志\n```text\nclose=4001\n```',
      type: 'bug',
    },
    submissionIdentity: { kind: 'platform', login: 'cindy-bot' },
    githubUserIdentity: { kind: 'github-user', login: 'alexchen' },
    suggestedPublicName: 'Alex',
    env: {
      appVersion: '0.18.0',
      platform: 'darwin',
      arch: 'arm64',
      osVersion: '15.3',
      harness: 'claude-code',
      modelId: 'claude-opus-5-5',
      region: 'global',
    },
    ...overrides,
  };
}

function makeHandoffReq(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-handoff-1',
    kind: 'input_handoff',
    revision: 1,
    phase: 'ready',
    remoteInput: true,
    liveView: true,
    purpose: 'Sign in to GitHub',
    source: { app: 'Chrome', origin: 'https://github.com' },
    deviceCode: {
      code: 'WDJB-MJHT',
      url: 'https://github.com/login/device',
      origin: 'https://github.com',
    },
    controls: [
      { id: 'email', kind: 'text', label: 'Email', contentType: 'email' },
      { id: 'password', kind: 'text', label: 'Password', contentType: 'password' },
    ],
    ...overrides,
  };
}

function makePluginSetupReq(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-plugin-1',
    kind: 'plugin_setup',
    revision: 1,
    remoteOauth: true,
    remoteSecret: true,
    remoteConnection: true,
    ghost: { id: 'github', name: 'GitHub' },
    intro: 'Connect GitHub to run repo tools.',
    steps: [
      {
        id: 'step-secret',
        title: 'Webhook secret',
        description: 'Stored encrypted on host.',
        phase: 'pending',
        action: {
          kind: 'inline_form',
          id: 'inline_form:webhook_secret',
          form: {
            fields: [
              {
                label: 'Secret token',
                description: 'Verify incoming hooks.',
                maxLength: 64,
              },
            ],
          },
        },
      },
      {
        id: 'step-conn',
        title: 'Enterprise instance',
        description: 'Self-hosted GitHub.',
        phase: 'pending',
        action: {
          kind: 'manage_connection',
          id: 'manage_connection:connection:ghe',
        },
      },
      {
        id: 'step-oauth',
        title: 'GitHub OAuth',
        description: 'Connect your GitHub account.',
        phase: 'pending',
        action: {
          kind: 'oauth_connect',
          id: 'oauth_connect:github',
        },
      },
      {
        id: 'step-desktop',
        title: 'Local keychain',
        description: 'Requires macOS keychain.',
        phase: 'pending',
        action: {
          kind: 'open_plugin_settings',
          id: 'open_plugin_settings:keychain',
        },
      },
    ],
    ...overrides,
  };
}

function makeDemoHostFor(
  req: InteractionRequest,
  deviceId = 'runner-1',
  keySeed?: string,
  oauthOfferTtlMs?: number,
  oauthMode?: 'device' | 'loopback',
) {
  const rec: DemoThreadRecord = {
    thread: {
      id: `${deviceId}::sess-1`,
      sessionId: 'sess-1',
      executorId: deviceId,
      executorName: 'Studio Mac',
      executorOnline: true,
      title: 'Test thread',
      preview: null,
      workingDir: '/work',
      projectDir: '/work',
      projectName: 'work',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      status: 'active',
      pinned: false,
      running: false,
      needsYou: true,
      waitingOn: 'user',
      pendingInteractionCount: 1,
      createdAt: 1000,
      updatedAt: 2000,
    },
    inTurn: false,
    messages: [],
    pendingInteractions: [{ request: req }],
  };
  const records = new Map([[rec.thread.id, rec]]);
  const pushed: Array<{ channel: string; payload: unknown }> = [];
  const host = createDemoPluginOauthHost({
    records,
    peerDeviceId: TEST_AUTH.deviceId,
    userId: TEST_AUTH.userId,
    region: () => TEST_AUTH.region,
    keySeed,
    oauthOfferTtlMs,
    oauthMode,
    pushRemote: (_deviceId, channel, payload) => {
      pushed.push({ channel, payload });
    },
  });
  return {
    rec,
    pushed,
    host,
    invoke: async (deviceId: string, raw: unknown) => host.handle(deviceId, raw),
  };
}

describe('Upgraded interactive remote cards', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    clearAllInteractionDrafts();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    clearAllInteractionDrafts();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mount(node: React.ReactElement) {
    await act(async () => {
      root.render(<I18nProvider initialLocale="en">{node}</I18nProvider>);
      await Promise.resolve();
    });
  }

  it('normalizes issue public names and rejects control characters or oversize values', () => {
    expect(normalizeIssuePublicName('  Alex Chen  ')).toBe('Alex Chen');
    expect(normalizeIssuePublicName('   ')).toBeNull();
    expect(normalizeIssuePublicName('Alex\nBot')).toBeNull();
    expect(normalizeIssuePublicName('Alex\u2028Bot')).toBeNull();
    expect(normalizeIssuePublicName('a'.repeat(101))).toBeNull();
  });

  it('edits, validates, switches identity, submits exact payload, cancels, and falls back for issue_confirm', async () => {
    const resolved: Array<{ requestId: string; decision: unknown }> = [];
    const req = makeIssueReq();

    await mount(
      <InteractionCard
        entry={{ request: req }}
        threadId="runner-1::s-issue"
        onResolve={async (requestId, decision) => {
          resolved.push({ requestId, decision });
        }}
      />,
    );

    expect(container.textContent).toContain('Submit feedback');
    expect(container.textContent).toContain('Reconnect drops pending card');
    expect(container.textContent).toContain('related client logs');

    const editBtn = container.querySelector('button[aria-label="Edit"]') as HTMLButtonElement;
    await act(async () => {
      editBtn.click();
    });

    const featureRadio = [...container.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes('Feature'),
    ) as HTMLButtonElement;
    const titleInput = container.querySelector('input.nara-icard-input') as HTMLInputElement;
    const bodyInput = container.querySelector('textarea.nara-icard-textarea') as HTMLTextAreaElement;
    await act(async () => {
      featureRadio.click();
      setInputValue(titleInput, 'Add network switch recovery');
      setInputValue(bodyInput, 'Keep pending cards synced across Wi-Fi switches.');
    });

    expect(issueConfirmDraftStore.get('runner-1::s-issue', req.requestId)).toMatchObject({
      title: 'Add network switch recovery',
      type: 'feature',
    });

    const doneEditingBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Done editing'),
    ) as HTMLButtonElement;
    await act(async () => {
      doneEditingBtn.click();
    });

    const identityToggle = [...container.querySelectorAll('.nara-icard-disclosure-row')][0] as HTMLButtonElement;
    await act(async () => {
      identityToggle.click();
    });

    const publicNameInput = container.querySelector('input.nara-icard-input') as HTMLInputElement;
    await act(async () => {
      setInputValue(publicNameInput, '   ');
    });
    const publishBtn = container.querySelector('button.nara-icard-btn.is-primary') as HTMLButtonElement;
    expect(publishBtn.disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    const anonBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Use Anonymous'),
    ) as HTMLButtonElement;
    await act(async () => {
      anonBtn.click();
    });
    expect(publishBtn.disabled).toBe(false);

    await act(async () => {
      publishBtn.click();
    });
    expect(resolved).toEqual([
      {
        requestId: 'req-issue-1',
        decision: {
          kind: 'issue_confirm',
          confirmed: true,
          title: 'Add network switch recovery',
          body: 'Keep pending cards synced across Wi-Fi switches.',
          type: 'feature',
          submissionIdentity: { kind: 'platform', login: 'cindy-bot' },
          publicName: 'Anonymous',
          uiLanguage: 'en',
        },
      },
    ]);

    resolved.length = 0;
    const req2 = makeIssueReq({ requestId: 'req-issue-2' });
    await mount(
      <InteractionCard
        entry={{ request: req2 }}
        threadId="runner-1::s-issue"
        onResolve={async (requestId, decision) => {
          resolved.push({ requestId, decision });
        }}
      />,
    );
    const idBtn2 = [...container.querySelectorAll('.nara-icard-disclosure-row')][0] as HTMLButtonElement;
    await act(async () => {
      idBtn2.click();
    });
    const ghOpt = [...container.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes('@alexchen'),
    ) as HTMLButtonElement;
    await act(async () => {
      ghOpt.click();
    });
    const publish2 = container.querySelector('button.nara-icard-btn.is-primary') as HTMLButtonElement;
    await act(async () => {
      publish2.click();
    });
    expect(resolved[0]?.decision).toEqual({
      kind: 'issue_confirm',
      confirmed: true,
      title: req2.draft!.title,
      body: req2.draft!.body,
      type: 'bug',
      submissionIdentity: { kind: 'github-user', login: 'alexchen' },
      uiLanguage: 'en',
    });
    expect(resolved[0]?.decision).not.toHaveProperty('publicName');

    resolved.length = 0;
    const cancelBtn = container.querySelector('button.nara-icard-btn.is-ghost') as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
    });
    expect(resolved[0]?.decision).toEqual({ kind: 'issue_confirm', confirmed: false });

    await mount(
      <InteractionCard
        entry={{ request: makeIssueReq({ remoteConfirmSupported: false }) }}
        onResolve={async () => undefined}
      />,
    );
    expect(container.textContent).toContain('Feedback confirmation');
    expect(container.textContent).toContain('Desktop');
  });

  it('submits encrypted input_handoff form, claims quietly on edit, handles picture tap & revision bump, and respects optimistic drop guard', async () => {
    expect(shouldOptimisticallyDropInteraction({ kind: 'issue_confirm', confirmed: true })).toBe(true);
    expect(shouldOptimisticallyDropInteraction({ kind: 'input_handoff', action: 'claim' })).toBe(false);
    expect(shouldOptimisticallyDropInteraction({ kind: 'plugin_setup', action: 'cancel' })).toBe(false);

    const req = makeHandoffReq();
    const { host, invoke, pushed } = makeDemoHostFor(req);
    const decisions: unknown[] = [];

    await mount(
      <InteractionCard
        entry={{ request: req }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={invoke}
        onResolve={async (_id, decision) => {
          decisions.push(decision);
        }}
      />,
    );

    expect(container.textContent).toContain('Sign in to GitHub');
    expect(container.textContent).toContain('WDJB-MJHT');

    const emailInput = container.querySelector('input[type="email"]') as HTMLInputElement;
    const passInput = container.querySelector('input[type="password"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(emailInput, 'alex@example.com');
      setInputValue(passInput, 's3cr3t!');
    });
    expect(decisions).toEqual([
      { kind: 'input_handoff', action: 'claim', expectedRevision: 1 },
    ]);

    const eyeBtn = container.querySelector('.nara-icard-input-eye') as HTMLButtonElement;
    await act(async () => {
      eyeBtn.click();
    });
    expect(passInput.type).toBe('text');

    const submitBtn = container.querySelector('button[data-handoff-submit]') as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    await waitFor(() => pushed.length >= 1);

    expect(pushed.length).toBeGreaterThanOrEqual(1);
    const nextSnap = (pushed[0]!.payload as { request: InteractionRequest }).request;
    expect(nextSnap.phase).toBe('finishing');
    expect(nextSnap.revision).toBe(2);

    decisions.length = 0;
    await mount(
      <InteractionCard
        entry={{ request: nextSnap }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={invoke}
        onResolve={async (_id, decision) => {
          decisions.push(decision);
        }}
      />,
    );
    const stayBtn = container.querySelector('button.nara-icard-btn.is-secondary') as HTMLButtonElement;
    const doneBtn = container.querySelector('button.nara-icard-btn.is-primary') as HTMLButtonElement;
    await act(async () => {
      stayBtn.click();
    });
    await act(async () => {
      doneBtn.click();
    });
    expect(decisions).toEqual([
      { kind: 'input_handoff', action: 'stay', expectedRevision: 2 },
      { kind: 'input_handoff', action: 'done', expectedRevision: 2 },
    ]);

    await mount(
      <InteractionCard
        entry={{
          request: makeHandoffReq({
            requestId: 'req-handoff-held',
            holder: { deviceId: 'other-phone', name: 'Alex iPhone', platform: 'mobile' },
          }),
        }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        onResolve={async (_id, decision) => {
          decisions.push(decision);
        }}
      />,
    );
    expect(container.textContent).toContain('Alex iPhone');

    await mount(
      <InteractionCard
        entry={{
          request: makeHandoffReq({
            requestId: 'req-handoff-warn',
            source: { app: 'Chrome', origin: 'http://192.168.1.5', warning: 'insecure' },
          }),
        }}
        executorId="runner-1"
        executorOnline={false}
        authIdentity={TEST_AUTH}
        onResolve={async () => undefined}
      />,
    );
    expect(container.querySelector('.nara-icard-callout.is-caution')).not.toBeNull();
    expect(
      (container.querySelector('button[data-handoff-submit]') as HTMLButtonElement).disabled,
    ).toBe(true);

    const picReq = makeHandoffReq({
      requestId: 'req-handoff-pic',
      revision: 1,
      picture: true,
      holder: { deviceId: TEST_AUTH.deviceId, name: 'Cindy Web', platform: 'desktop' },
      controls: [{ id: '__picture_text', kind: 'text', label: 'Field', contentType: 'text' }],
    });
    const spoofedDemo = makeDemoHostFor(picReq, 'runner-1', 'spoofed');
    await mount(
      <InteractionCard
        entry={{ request: picReq }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={spoofedDemo.invoke}
        onResolve={async () => undefined}
      />,
    );
    const spoofOpenBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show this step'),
    ) as HTMLButtonElement;
    await act(async () => {
      spoofOpenBtn.click();
    });
    await waitFor(() =>
      (container.textContent ?? '').includes('authorization identity changed'),
    );
    spoofedDemo.host.dispose();

    const picDemo = makeDemoHostFor(picReq, 'runner-pic-1');
    await mount(
      <InteractionCard
        entry={{ request: picReq }}
        executorId="runner-pic-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={picDemo.invoke}
        onResolve={async () => undefined}
      />,
    );
    const picOpenBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show this step'),
    ) as HTMLButtonElement;
    await act(async () => {
      picOpenBtn.click();
    });
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);
    const picImg = container.querySelector('img.nara-icard-picture-img') as HTMLImageElement | null;
    expect(picImg).not.toBeNull();
    expect(picImg!.src).toContain('data:image/jpeg;base64,');

    const picBtn = container.querySelector('button.nara-icard-picture-btn') as HTMLButtonElement;
    vi.spyOn(picImg!, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      picBtn.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 50 }),
      );
    });
    await waitFor(() => picDemo.pushed.length >= 1);
    const rev2Pic = (picDemo.pushed[0]!.payload as { request: InteractionRequest }).request;
    expect(rev2Pic.revision).toBe(2);

    await mount(
      <InteractionCard
        entry={{ request: rev2Pic }}
        executorId="runner-pic-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={picDemo.invoke}
        onResolve={async () => undefined}
      />,
    );
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);
    expect(container.querySelector('img.nara-icard-picture-img')).not.toBeNull();

    picDemo.host.dispose();
    host.dispose();
  });

  it('runs encrypted plugin_setup secret, connection, oauth device code, loopback fallback, and cancel', async () => {
    const req = makePluginSetupReq();
    const { host, invoke, pushed } = makeDemoHostFor(req);
    const decisions: unknown[] = [];
    let openedRemoteDesktop = false;
    vi.spyOn(window, 'open').mockReturnValue(null);

    await mount(
      <InteractionCard
        entry={{ request: req }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={invoke}
        onOpenRemoteDesktop={() => {
          openedRemoteDesktop = true;
        }}
        onResolve={async (_id, decision) => {
          decisions.push(decision);
        }}
      />,
    );

    expect(container.textContent).toContain('Set up GitHub');
    expect(container.textContent).toContain('0/4');

    const secretInput = container.querySelector('input[type="password"]') as HTMLInputElement;
    const secretForm = secretInput.closest('form') as HTMLFormElement;
    await act(async () => {
      setInputValue(secretInput, 'whsec_test_12345');
    });
    await act(async () => {
      secretForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await waitFor(() => pushed.length >= 1 && !container.querySelector('.nara-icard-breathe-dot'));

    const afterSecret = (pushed[pushed.length - 1]!.payload as { request: InteractionRequest })
      .request;
    expect((afterSecret.steps?.[0] as { phase?: string })?.phase).toBe('satisfied');

    await mount(
      <InteractionCard
        entry={{ request: afterSecret }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={invoke}
        onOpenRemoteDesktop={() => {
          openedRemoteDesktop = true;
        }}
        onResolve={async (_id, decision) => {
          decisions.push(decision);
        }}
      />,
    );

    const connHostInput = container.querySelector('input[placeholder="example.com"]') as HTMLInputElement;
    const connForm = connHostInput.closest('form') as HTMLFormElement;
    const connTokenInput = connForm.querySelector('input[type="password"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(connHostInput, 'not a valid host/path');
      setInputValue(connTokenInput, 'tok_1');
    });
    await act(async () => {
      connForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    await act(async () => {
      setInputValue(connHostInput, 'https://ghe.example.com');
    });
    await act(async () => {
      connForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await waitFor(() => pushed.length >= 2 && !container.querySelector('.nara-icard-breathe-dot'));
    const afterConn = (pushed[pushed.length - 1]!.payload as { request: InteractionRequest })
      .request;
    expect((afterConn.steps?.[1] as { phase?: string })?.phase).toBe('satisfied');

    await mount(
      <InteractionCard
        entry={{ request: afterConn }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={invoke}
        onOpenRemoteDesktop={() => {
          openedRemoteDesktop = true;
        }}
        onResolve={async (_id, decision) => {
          decisions.push(decision);
        }}
      />,
    );

    const connectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Connect account'),
    ) as HTMLButtonElement;
    expect(connectBtn.disabled).toBe(false);
    await act(async () => {
      connectBtn.click();
    });
    await waitFor(() => (container.textContent ?? '').includes('NARA-8421'));

    const openPageBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Open authorization page'),
    ) as HTMLButtonElement;
    await act(async () => {
      openPageBtn.click();
    });
    await waitFor(() => {
      const last = (pushed[pushed.length - 1]?.payload as { request?: InteractionRequest })?.request;
      return (last?.steps?.[2] as { phase?: string } | undefined)?.phase === 'satisfied';
    });
    const afterOauth = (pushed[pushed.length - 1]!.payload as { request: InteractionRequest })
      .request;
    expect((afterOauth.steps?.[2] as { phase?: string })?.phase).toBe('satisfied');

    const rdBtn = container.querySelector('.nara-icard-quiet-link') as HTMLButtonElement;
    await act(async () => {
      rdBtn.click();
    });
    expect(openedRemoteDesktop).toBe(true);

    const cancelBtn = container.querySelector(
      '.nara-icard-footer-actions button.is-secondary',
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
    });
    expect(decisions).toEqual([
      {
        kind: 'plugin_setup',
        action: 'cancel',
        expectedRevision: afterConn.revision,
      },
    ]);

    host.dispose();
  });

  it('keeps rename_sessions_confirm and mcp_setup desktop-only, formats summaries, and renders transcript input-handoff record rows', async () => {
    const renameEntry: PendingInteractionEntry = {
      request: { requestId: 'req-ren', kind: 'rename_sessions_confirm' },
    };
    await mount(<InteractionCard entry={renameEntry} onResolve={async () => undefined} />);
    expect(container.textContent).toContain('Session rename confirmation');
    expect(container.textContent).toContain('Desktop');

    const mcpEntry: PendingInteractionEntry = {
      request: { requestId: 'req-mcp', kind: 'mcp_setup' },
    };
    await mount(<InteractionCard entry={mcpEntry} onResolve={async () => undefined} />);
    expect(container.textContent).toContain('MCP setup confirmation');
    expect(container.textContent).toContain('Desktop');

    await mount(
      <CollapsedInteractionBar
        entry={{ request: makeHandoffReq() }}
        pendingCount={2}
        onExpand={() => undefined}
      />,
    );
    expect(container.textContent).toContain('Sign in to GitHub');
    expect(container.textContent).toContain('+1');

    const tr = (key: string) => key;
    expect(formatInteractionNotificationSummary(makeHandoffReq(), tr as never)).toBe(
      'Sign in to GitHub',
    );
    expect(
      formatInteractionNotificationSummary(
        { requestId: 'req-mcp', kind: 'mcp_setup' },
        tr as never,
      ),
    ).toBe('thread.interaction.mcpSetupDesktopTitle');

    const syntheticHandoffMsg = {
      id: 'h1',
      clientId: 'input-handoff-result:req-h-prev',
      role: 'user' as const,
      content:
        '[UI_ACTION_TRIGGER][Input handoff ended] status=succeeded steps=2 origin=https://github.com/login answered_on="Cindy Web"',
      createdAt: 2_000,
    };
    const userPastedHandoffMsg = {
      id: 'u-pasted',
      role: 'user' as const,
      content: '[Input handoff ended] status=succeeded steps=1 origin=https://example.com',
      createdAt: 2_500,
    };
    const attachedMsg = {
      id: 'u-attached',
      clientId: 'input-handoff-result:req-h-att',
      role: 'user' as const,
      content: {
        text: '[UI_ACTION_TRIGGER][Input handoff ended] status=succeeded steps=1',
        attachments: [{ name: 'log.txt', path: '/tmp/log.txt', mimeType: 'text/plain', size: 10 }],
      },
      createdAt: 2_750,
    };
    expect(isUserTurnBoundaryMessage(syntheticHandoffMsg)).toBe(false);
    expect(isUserTurnBoundaryMessage(userPastedHandoffMsg)).toBe(true);
    expect(isUserTurnBoundaryMessage(attachedMsg)).toBe(true);

    const transcript = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Sign in please', createdAt: 1_000 },
      syntheticHandoffMsg,
      userPastedHandoffMsg,
      { id: 'a1', role: 'assistant', content: 'Signed in.', createdAt: 3_000 },
    ]);
    expect(transcript.map((item) => item.kind)).toEqual([
      'user',
      'input_handoff_record',
      'user',
      'assistant',
    ]);
    const recItem = transcript[1]!;
    expect(recItem.kind).toBe('input_handoff_record');
    if (recItem.kind === 'input_handoff_record') {
      await mount(
        <TranscriptInputHandoffRecordRow
          record={recItem.record}
          createdAtMs={recItem.createdAtMs}
        />,
      );
      expect(container.textContent).toContain('Finished 2 input steps on Cindy Web');
      expect(container.textContent).toContain('github.com');
    }
    expect(PLUGIN_OAUTH_CHANNEL).toBe('device-link:plugin-oauth:v3');
  });

  it('handles handoff agent warnings, recoverable failure, focus advancement on Enter, non-blocking claim, reconnect reload, aspect-ratio tap mapping, and scoped live view', async () => {
    const req = makeHandoffReq({
      requestId: 'req-handoff-warn-2',
      agentControlled: true,
      agentPicture: true,
      failure: 'origin_changed',
    });
    const { host, invoke, pushed } = makeDemoHostFor(req, 'runner-warn-1');
    const bgActions: unknown[] = [];
    const liveViews: Array<{ requestId: string; title?: string }> = [];

    await mount(
      <InteractionCard
        entry={{ request: req }}
        executorId="runner-warn-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={invoke}
        onOpenHandoffLiveView={(requestId, title) => {
          liveViews.push({ requestId, title });
        }}
        onResolve={(_id, decision) => {
          bgActions.push(decision);
          return new Promise<void>(() => undefined);
        }}
      />,
    );

    expect(container.textContent).toContain('from a screenshot the agent took');
    expect(container.textContent).not.toContain('The agent opened this screen.');
    expect(container.textContent).toContain('The page changed before Cindy could fill it');

    const emailInput = container.querySelector('input[type="email"]') as HTMLInputElement;
    const passInput = container.querySelector('input[type="password"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(emailInput, 'alex@example.com');
    });
    expect(bgActions).toEqual([
      { kind: 'input_handoff', action: 'claim', expectedRevision: 1 },
    ]);
    expect(emailInput.disabled).toBe(false);
    expect(passInput.disabled).toBe(false);

    emailInput.focus();
    await act(async () => {
      emailInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(passInput);
    expect(pushed.length).toBe(0);

    const liveViewBtn = [...container.querySelectorAll('button.nara-icard-quiet-link')].find((b) =>
      b.textContent?.includes('Live View'),
    ) as HTMLButtonElement;
    await act(async () => {
      liveViewBtn.click();
    });
    expect(liveViews).toEqual([{ requestId: 'req-handoff-warn-2', title: 'Chrome' }]);

    await mount(
      <InteractionCard
        entry={{
          request: makeHandoffReq({
            requestId: 'req-handoff-agent-only',
            agentControlled: true,
          }),
        }}
        executorId="runner-warn-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        onResolve={async () => undefined}
      />,
    );
    expect(container.textContent).toContain('The agent opened this screen.');

    const picReq = makeHandoffReq({
      requestId: 'req-handoff-pic-aspect',
      revision: 1,
      picture: true,
      holder: { deviceId: TEST_AUTH.deviceId, name: 'Cindy Web', platform: 'desktop' },
      controls: [{ id: '__picture_text', kind: 'text', label: 'Field', contentType: 'text' }],
    });
    const picDemo = makeDemoHostFor(picReq, 'runner-pic-aspect');
    let invokeCount = 0;
    const trackedInvoke = async (deviceId: string, raw: unknown) => {
      if ((raw as { op?: string })?.op === 'hello') invokeCount += 1;
      return picDemo.invoke(deviceId, raw);
    };
    await mount(
      <InteractionCard
        entry={{ request: picReq }}
        executorId="runner-pic-aspect"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={trackedInvoke}
        onResolve={async () => undefined}
      />,
    );
    const aspectOpenBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show this step'),
    ) as HTMLButtonElement;
    await act(async () => {
      aspectOpenBtn.click();
    });
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);
    const firstInvokeCount = invokeCount;

    await mount(
      <InteractionCard
        entry={{ request: picReq }}
        executorId="runner-pic-aspect"
        executorOnline={false}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={trackedInvoke}
        onResolve={async () => undefined}
      />,
    );
    expect(container.querySelector('img.nara-icard-picture-img')).toBeNull();

    await mount(
      <InteractionCard
        entry={{ request: picReq }}
        executorId="runner-pic-aspect"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={trackedInvoke}
        onResolve={async () => undefined}
      />,
    );
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);
    expect(invokeCount).toBeGreaterThan(firstInvokeCount);

    const picImg = container.querySelector('img.nara-icard-picture-img') as HTMLImageElement;
    const picBtn = container.querySelector('button.nara-icard-picture-btn') as HTMLButtonElement;
    Object.defineProperty(picImg, 'naturalWidth', { value: 200, configurable: true });
    Object.defineProperty(picImg, 'naturalHeight', { value: 100, configurable: true });
    vi.spyOn(picImg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 200,
      right: 200,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await act(async () => {
      picBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 10 }));
    });
    expect(picDemo.pushed.length).toBe(0);

    await act(async () => {
      picBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 100 }));
    });
    await waitFor(() => picDemo.pushed.length >= 1);
    expect(picDemo.pushed.length).toBe(1);

    picDemo.host.dispose();
    host.dispose();
  });

  it('keeps running remote plugin_setup steps classified as remote and expires unopened OAuth prompts', async () => {
    const runningReq = makePluginSetupReq({
      requestId: 'req-plugin-running',
      steps: [
        {
          id: 'step-oauth',
          title: 'GitHub OAuth',
          description: 'Connect your GitHub account.',
          phase: 'waiting_external',
          action: {
            kind: 'oauth_connect',
            id: 'oauth_connect:github',
          },
        },
      ],
    });
    await mount(
      <InteractionCard
        entry={{ request: runningReq }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        onResolve={async () => undefined}
      />,
    );
    expect(container.textContent).toContain('Waiting for authorization…');
    expect(container.textContent).not.toContain('Desktop');
    expect(container.textContent).not.toContain('Finish this step on your computer.');

    const expiringReq = makePluginSetupReq({
      requestId: 'req-plugin-expiring',
      steps: [
        {
          id: 'step-oauth',
          title: 'GitHub OAuth',
          description: 'Connect your GitHub account.',
          phase: 'pending',
          action: {
            kind: 'oauth_connect',
            id: 'oauth_connect:github',
          },
        },
      ],
    });
    const expiringDemo = makeDemoHostFor(expiringReq, 'runner-exp-1', undefined, 120);
    let exchangeCount = 0;
    const wrappedInvoke = async (deviceId: string, raw: unknown) => {
      if ((raw as { op?: string })?.op === 'exchange') exchangeCount += 1;
      return expiringDemo.invoke(deviceId, raw);
    };

    await mount(
      <InteractionCard
        entry={{ request: expiringReq }}
        executorId="runner-exp-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={wrappedInvoke}
        onResolve={async () => undefined}
      />,
    );

    const connectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Connect account'),
    ) as HTMLButtonElement;
    await act(async () => {
      connectBtn.click();
    });
    await waitFor(() => (container.textContent ?? '').includes('Setup timed out. Try again.'), 3000);
    expect(container.textContent).toContain('Setup timed out. Try again.');
    expect(exchangeCount).toBeGreaterThanOrEqual(4);
    expect(
      [...container.querySelectorAll('button')].some((b) =>
        b.textContent?.includes('Connect account'),
      ),
    ).toBe(true);
    expiringDemo.host.dispose();
  });

  it('gates picture loading on card visibility, cancels stale in-flight picture loads on revision change, recovers picture after failed decision, and validates handoff input limits before starting transactions', async () => {
    const picReq = makeHandoffReq({
      requestId: 'req-handoff-vis',
      revision: 1,
      picture: true,
      controls: [{ id: '__picture_text', kind: 'text', label: 'Field', contentType: 'text' }],
    });
    const visDemo = makeDemoHostFor(picReq, 'runner-vis-1');
    let visHelloCount = 0;
    const visInvoke = async (deviceId: string, raw: unknown) => {
      if ((raw as { op?: string })?.op === 'hello') visHelloCount += 1;
      return visDemo.invoke(deviceId, raw);
    };

    await mount(
      <InteractionCard
        entry={{ request: picReq }}
        executorId="runner-vis-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={visInvoke}
        onResolve={async () => undefined}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(visHelloCount).toBe(0);

    const openStepBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show this step'),
    ) as HTMLButtonElement;
    expect(openStepBtn).toBeDefined();
    await act(async () => {
      openStepBtn.click();
    });
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);
    expect(visHelloCount).toBe(1);

    await mount(
      <InteractionCard
        entry={{ request: picReq }}
        executorId="runner-vis-1"
        executorOnline={true}
        active={false}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={visInvoke}
        onResolve={async () => undefined}
      />,
    );
    expect(container.querySelector('img.nara-icard-picture-img')).toBeNull();

    let failDecision = true;
    await mount(
      <InteractionCard
        entry={{ request: picReq }}
        executorId="runner-vis-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={visInvoke}
        onResolve={async () => {
          if (failDecision) throw new Error('network error');
        }}
      />,
    );
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);
    const backBtn = [...container.querySelectorAll('button.nara-icard-quiet-link')].find((b) =>
      b.textContent?.includes('Back to form'),
    ) as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
    });
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null && visHelloCount >= 3);
    failDecision = false;
    const recoveredImg = container.querySelector('img.nara-icard-picture-img') as HTMLImageElement;
    const recoveredBtn = container.querySelector('button.nara-icard-picture-btn') as HTMLButtonElement;
    vi.spyOn(recoveredImg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      recoveredBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 50 }));
    });
    await waitFor(() => visDemo.pushed.length >= 1);
    expect(visDemo.pushed.length).toBe(1);
    visDemo.host.dispose();

    const inflightPicReq = makeHandoffReq({
      requestId: 'req-handoff-race',
      revision: 1,
      picture: true,
      holder: { deviceId: TEST_AUTH.deviceId, name: 'Cindy Web', platform: 'desktop' },
      controls: [{ id: '__picture_text', kind: 'text', label: 'Field', contentType: 'text' }],
    });
    const raceDemo = makeDemoHostFor(inflightPicReq, 'runner-race-1');
    let releaseExchange!: () => void;
    let pausedOnce = false;
    const raceInvoke = async (deviceId: string, raw: unknown) => {
      const op = (raw as { op?: string })?.op;
      if (op === 'exchange' && !pausedOnce) {
        pausedOnce = true;
        await new Promise<void>((resolve) => {
          releaseExchange = resolve;
        });
      }
      return raceDemo.invoke(deviceId, raw);
    };
    await mount(
      <InteractionCard
        entry={{ request: inflightPicReq }}
        executorId="runner-race-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={raceInvoke}
        onResolve={async () => undefined}
      />,
    );
    const raceOpenBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show this step'),
    ) as HTMLButtonElement;
    await act(async () => {
      raceOpenBtn.click();
    });
    await waitFor(() => typeof releaseExchange === 'function');
    const switchedFormReq = makeHandoffReq({
      requestId: 'req-handoff-race',
      revision: 2,
      picture: undefined,
    });
    raceDemo.rec.pendingInteractions = [{ request: switchedFormReq }];
    await mount(
      <InteractionCard
        entry={{ request: switchedFormReq }}
        executorId="runner-race-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={raceInvoke}
        onResolve={async () => undefined}
      />,
    );
    const raceEmail = container.querySelector('input[type="email"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(raceEmail, 'race@example.com');
    });
    releaseExchange();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(raceEmail.value).toBe('race@example.com');
    const raceSubmit = container.querySelector('button[data-handoff-submit]') as HTMLButtonElement;
    await act(async () => {
      raceSubmit.click();
    });
    await waitFor(() => raceDemo.pushed.length >= 1);
    expect((raceDemo.pushed[0]!.payload as { request: InteractionRequest }).request.phase).toBe(
      'finishing',
    );
    raceDemo.host.dispose();

    const limitReq = makeHandoffReq({
      requestId: 'req-handoff-limits',
      controls: [
        { id: 'f1', kind: 'text', label: 'Field 1', contentType: 'text', multiline: true },
        { id: 'f2', kind: 'text', label: 'Field 2', contentType: 'text', multiline: true },
        { id: 'f3', kind: 'text', label: 'Field 3', contentType: 'text', multiline: true },
      ],
    });
    let limitInvokeCount = 0;
    await mount(
      <InteractionCard
        entry={{ request: limitReq }}
        executorId="runner-limit-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={async () => {
          limitInvokeCount += 1;
          return {};
        }}
        onResolve={async () => undefined}
      />,
    );
    const areas = [...container.querySelectorAll('textarea')] as HTMLTextAreaElement[];
    const oversizedOne = 'a'.repeat(4097);
    await act(async () => {
      setInputValue(areas[0]!, oversizedOne);
    });
    const limitSubmit = container.querySelector('button[data-handoff-submit]') as HTMLButtonElement;
    await act(async () => {
      limitSubmit.click();
    });
    expect(limitInvokeCount).toBe(0);
    expect(areas[0]!.value).toBe(oversizedOne);
    expect(container.textContent).toContain('4096');

    const chunk3000 = 'b'.repeat(3000);
    await act(async () => {
      setInputValue(areas[0]!, chunk3000);
      setInputValue(areas[1]!, chunk3000);
      setInputValue(areas[2]!, chunk3000);
    });
    await act(async () => {
      limitSubmit.click();
    });
    expect(limitInvokeCount).toBe(0);
    expect(areas[0]!.value).toBe(chunk3000);
    expect(container.textContent).toContain('8192');
  });

  it('reloads picture and accepts a second tap when host advances revision before status settles, and preserves loopback OAuth fallback across failed revisions', async () => {
    const step1Pic = makeHandoffReq({
      requestId: 'req-handoff-seq',
      revision: 1,
      picture: true,
      holder: { deviceId: TEST_AUTH.deviceId, name: 'Cindy Web', platform: 'desktop' },
      controls: [{ id: '__picture_text', kind: 'text', label: 'Field', contentType: 'text' }],
    });
    const seqDemo = makeDemoHostFor(step1Pic, 'runner-seq-1');
    let exchangeSeq = 0;
    let releaseFinalStatus!: () => void;
    let pushedEarly = false;
    const seqInvoke = async (deviceId: string, raw: unknown) => {
      const op = (raw as { op?: string })?.op;
      if (op === 'exchange') exchangeSeq += 1;
      if (op === 'exchange' && exchangeSeq === 5 && !pushedEarly) {
        pushedEarly = true;
        await new Promise<void>((resolve) => {
          releaseFinalStatus = resolve;
        });
      }
      return seqDemo.invoke(deviceId, raw);
    };

    await mount(
      <InteractionCard
        entry={{ request: step1Pic }}
        executorId="runner-seq-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={seqInvoke}
        onResolve={async () => undefined}
      />,
    );
    const seqOpenBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show this step'),
    ) as HTMLButtonElement;
    await act(async () => {
      seqOpenBtn.click();
    });
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);
    const img1 = container.querySelector('img.nara-icard-picture-img') as HTMLImageElement;
    const btn1 = container.querySelector('button.nara-icard-picture-btn') as HTMLButtonElement;
    vi.spyOn(img1, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      btn1.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 50 }));
    });
    await waitFor(() => seqDemo.pushed.length >= 1 && typeof releaseFinalStatus === 'function');
    const step2Pic = (seqDemo.pushed[0]!.payload as { request: InteractionRequest }).request;
    expect(step2Pic.revision).toBe(2);

    await mount(
      <InteractionCard
        entry={{ request: step2Pic }}
        executorId="runner-seq-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={seqInvoke}
        onResolve={async () => undefined}
      />,
    );
    releaseFinalStatus();

    await waitFor(() => {
      const btn = container.querySelector('button.nara-icard-picture-btn') as HTMLButtonElement | null;
      return btn !== null && !btn.disabled;
    });
    const img2 = container.querySelector('img.nara-icard-picture-img') as HTMLImageElement;
    const btn2 = container.querySelector('button.nara-icard-picture-btn') as HTMLButtonElement;
    vi.spyOn(img2, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      btn2.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 50 }));
    });
    await waitFor(() => seqDemo.pushed.length >= 2);
    expect((seqDemo.pushed[1]!.payload as { request: InteractionRequest }).request.revision).toBe(3);
    seqDemo.host.dispose();

    const loopbackReq = makePluginSetupReq({
      requestId: 'req-plugin-loopback',
      revision: 1,
      steps: [
        {
          id: 'step-oauth',
          title: 'Google OAuth',
          description: 'Connect Google.',
          phase: 'pending',
          action: { kind: 'oauth_connect', id: 'oauth_connect:google' },
        },
      ],
    });
    const loopbackDemo = makeDemoHostFor(loopbackReq, 'runner-lb-1', undefined, undefined, 'loopback');
    let openedDesktop = false;
    await mount(
      <InteractionCard
        entry={{ request: loopbackReq }}
        executorId="runner-lb-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={loopbackDemo.invoke}
        onOpenRemoteDesktop={() => {
          openedDesktop = true;
        }}
        onResolve={async () => undefined}
      />,
    );
    const lbConnectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Connect account'),
    ) as HTMLButtonElement;
    await act(async () => {
      lbConnectBtn.click();
    });
    await waitFor(() => (container.textContent ?? '').includes('callback on the computer'));

    const failedRev2 = {
      ...loopbackReq,
      revision: 2,
      steps: [
        {
          id: 'step-oauth',
          title: 'Google OAuth',
          description: 'Connect Google.',
          phase: 'failed',
          errorCode: 'AUTH_CANCELLED',
          action: { kind: 'oauth_connect', id: 'oauth_connect:google' },
        },
      ],
    };
    await mount(
      <InteractionCard
        entry={{ request: failedRev2 }}
        executorId="runner-lb-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={loopbackDemo.invoke}
        onOpenRemoteDesktop={() => {
          openedDesktop = true;
        }}
        onResolve={async () => undefined}
      />,
    );
    expect(container.textContent).toContain('callback on the computer');
    const desktopBtn = container.querySelector('.nara-icard-quiet-link') as HTMLButtonElement | null;
    expect(desktopBtn).not.toBeNull();
    await act(async () => {
      desktopBtn!.click();
    });
    expect(openedDesktop).toBe(true);

    const satisfiedRev3 = {
      ...loopbackReq,
      revision: 3,
      steps: [
        {
          id: 'step-oauth',
          title: 'Google OAuth',
          description: 'Connect Google.',
          phase: 'satisfied',
          action: { kind: 'oauth_connect', id: 'oauth_connect:google' },
        },
      ],
    };
    await mount(
      <InteractionCard
        entry={{ request: satisfiedRev3 }}
        executorId="runner-lb-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={loopbackDemo.invoke}
        onOpenRemoteDesktop={() => undefined}
        onResolve={async () => undefined}
      />,
    );
    expect(container.textContent).not.toContain('callback on the computer');
    expect(container.querySelector('.nara-icard-quiet-link')).toBeNull();
    loopbackDemo.host.dispose();
  });

  it('pauses plugin_setup OAuth status polling while hidden and resumes without cancelling', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const oauthReq = makePluginSetupReq({
      requestId: 'req-plugin-pause-poll',
      steps: [
        {
          id: 'step-oauth',
          title: 'GitHub OAuth',
          description: 'Connect your GitHub account.',
          phase: 'pending',
          action: { kind: 'oauth_connect', id: 'oauth_connect:github' },
        },
      ],
    });
    const demo = makeDemoHostFor(oauthReq, 'runner-pause-1');
    let exchangeCount = 0;
    const trackedInvoke = async (deviceId: string, raw: unknown) => {
      if ((raw as { op?: string })?.op === 'exchange') exchangeCount += 1;
      return demo.invoke(deviceId, raw);
    };

    await mount(
      <InteractionCard
        entry={{ request: oauthReq }}
        executorId="runner-pause-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={trackedInvoke}
        onResolve={async () => undefined}
      />,
    );

    const connectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Connect account'),
    ) as HTMLButtonElement;
    await act(async () => {
      connectBtn.click();
    });
    await waitFor(() => (container.textContent ?? '').includes('NARA-8421'));

    const openPageBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Open authorization page'),
    ) as HTMLButtonElement;
    await act(async () => {
      openPageBtn.click();
    });
    await waitFor(() => demo.pushed.length >= 1);

    await mount(
      <InteractionCard
        entry={{ request: oauthReq }}
        executorId="runner-pause-1"
        executorOnline={true}
        active={false}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={trackedInvoke}
        onResolve={async () => undefined}
      />,
    );
    const exchangesWhileHiddenStart = exchangeCount;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(exchangeCount).toBe(exchangesWhileHiddenStart);

    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await mount(
      <InteractionCard
        entry={{ request: oauthReq }}
        executorId="runner-pause-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={trackedInvoke}
        onResolve={async () => undefined}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(exchangeCount).toBe(exchangesWhileHiddenStart);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      const last = (demo.pushed[demo.pushed.length - 1]?.payload as { request?: InteractionRequest })
        ?.request;
      return (last?.steps?.[0] as { phase?: string } | undefined)?.phase === 'satisfied';
    });
    expect(exchangeCount).toBeGreaterThan(exchangesWhileHiddenStart);

    if (prevVisibility) {
      Object.defineProperty(document, 'visibilityState', prevVisibility);
    } else {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
    demo.host.dispose();

    const secretReq = makePluginSetupReq({
      requestId: 'req-plugin-secret-hidden',
      steps: [
        {
          id: 'step-secret',
          title: 'Webhook secret',
          description: 'Stored encrypted on host.',
          phase: 'pending',
          action: {
            kind: 'inline_form',
            id: 'inline_form:webhook_secret',
            form: {
              fields: [{ label: 'Secret token', description: '', maxLength: 64 }],
            },
          },
        },
      ],
    });
    const secretDemo = makeDemoHostFor(secretReq, 'runner-secret-hidden');
    await mount(
      <InteractionCard
        entry={{ request: secretReq }}
        executorId="runner-secret-hidden"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={secretDemo.invoke}
        onResolve={async () => undefined}
      />,
    );
    const secInput = container.querySelector('input[type="password"]') as HTMLInputElement;
    const secForm = secInput.closest('form') as HTMLFormElement;
    await act(async () => {
      setInputValue(secInput, 'whsec_hidden_delivery');
    });
    await act(async () => {
      secForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await mount(
      <InteractionCard
        entry={{ request: secretReq }}
        executorId="runner-secret-hidden"
        executorOnline={true}
        active={false}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={secretDemo.invoke}
        onResolve={async () => undefined}
      />,
    );
    await waitFor(() => {
      const last = (secretDemo.pushed[secretDemo.pushed.length - 1]?.payload as {
        request?: InteractionRequest;
      })?.request;
      return (last?.steps?.[0] as { phase?: string } | undefined)?.phase === 'satisfied';
    });
    secretDemo.host.dispose();
  });

  it('requires explicit per-card activation even when holder matches shared deviceId, renders and gates Live View in picture and QR footers, and preserves exact-ID dedupe without swallowing ID-less post-handoff reads', async () => {
    const sharedHolderPicReq = makeHandoffReq({
      requestId: 'req-handoff-shared-tab',
      revision: 1,
      picture: true,
      liveView: true,
      holder: { deviceId: TEST_AUTH.deviceId, name: 'Cindy Web', platform: 'desktop' },
      controls: [{ id: '__picture_text', kind: 'text', label: 'Field', contentType: 'text' }],
    });
    const sharedDemo = makeDemoHostFor(sharedHolderPicReq, 'runner-shared-1');
    let sharedHelloCount = 0;
    let holdTapCallback = false;
    let releaseTapCallback!: () => void;
    const sharedInvoke = async (deviceId: string, raw: unknown) => {
      const op = (raw as { op?: string })?.op;
      if (op === 'hello') sharedHelloCount += 1;
      if (op === 'exchange' && holdTapCallback) {
        holdTapCallback = false;
        await new Promise<void>((resolve) => {
          releaseTapCallback = resolve;
        });
      }
      return sharedDemo.invoke(deviceId, raw);
    };
    const liveViewCalls: Array<{ requestId: string; title?: string }> = [];

    await mount(
      <InteractionCard
        entry={{ request: sharedHolderPicReq }}
        executorId="runner-shared-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={sharedInvoke}
        onOpenHandoffLiveView={(requestId, title) => {
          liveViewCalls.push({ requestId, title });
        }}
        onResolve={async () => undefined}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(sharedHelloCount).toBe(0);
    const openSharedBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show this step'),
    ) as HTMLButtonElement | undefined;
    expect(openSharedBtn).toBeDefined();

    const picLiveViewBtn = [...container.querySelectorAll('button.nara-icard-quiet-link')].find(
      (b) => b.textContent?.includes('Live View'),
    ) as HTMLButtonElement | undefined;
    expect(picLiveViewBtn).toBeDefined();
    expect(picLiveViewBtn!.disabled).toBe(false);
    await act(async () => {
      picLiveViewBtn!.click();
    });
    expect(liveViewCalls).toEqual([{ requestId: 'req-handoff-shared-tab', title: 'Chrome' }]);

    await act(async () => {
      openSharedBtn!.click();
    });
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);
    const shownImg = container.querySelector('img.nara-icard-picture-img') as HTMLImageElement;
    const shownBtn = container.querySelector('button.nara-icard-picture-btn') as HTMLButtonElement;
    vi.spyOn(shownImg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    holdTapCallback = true;
    await act(async () => {
      shownBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 50 }));
    });
    const sendingLiveBtn = [...container.querySelectorAll('button.nara-icard-quiet-link')].find(
      (b) => b.textContent?.includes('Live View'),
    ) as HTMLButtonElement | undefined;
    expect(sendingLiveBtn?.disabled).toBe(true);
    if (typeof releaseTapCallback === 'function') releaseTapCallback();

    await mount(
      <InteractionCard
        entry={{ request: sharedHolderPicReq }}
        executorId="runner-shared-1"
        executorOnline={false}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={sharedInvoke}
        onOpenHandoffLiveView={(requestId, title) => {
          liveViewCalls.push({ requestId, title });
        }}
        onResolve={async () => undefined}
      />,
    );
    const offlinePicLiveBtn = [...container.querySelectorAll('button.nara-icard-quiet-link')].find(
      (b) => b.textContent?.includes('Live View'),
    ) as HTMLButtonElement | undefined;
    expect(offlinePicLiveBtn?.disabled).toBe(true);

    await mount(
      <InteractionCard
        entry={{
          request: {
            ...sharedHolderPicReq,
            holder: { deviceId: 'other-phone', name: 'Phone', platform: 'mobile' },
          },
        }}
        executorId="runner-shared-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        onOpenHandoffLiveView={(requestId, title) => {
          liveViewCalls.push({ requestId, title });
        }}
        onResolve={async () => undefined}
      />,
    );
    expect(
      [...container.querySelectorAll('button.nara-icard-quiet-link')].some((b) =>
        b.textContent?.includes('Live View'),
      ),
    ).toBe(false);

    liveViewCalls.length = 0;
    const qrLiveReq = makeHandoffReq({
      requestId: 'req-handoff-qr-live',
      revision: 1,
      picture: true,
      qr: 'scan',
      liveView: true,
      controls: [],
    });
    await mount(
      <InteractionCard
        entry={{ request: qrLiveReq }}
        executorId="runner-shared-1"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        onOpenHandoffLiveView={(requestId, title) => {
          liveViewCalls.push({ requestId, title });
        }}
        onResolve={async () => undefined}
      />,
    );
    const qrLiveBtn = [...container.querySelectorAll('button.nara-icard-quiet-link')].find((b) =>
      b.textContent?.includes('Live View'),
    ) as HTMLButtonElement | undefined;
    expect(qrLiveBtn).toBeDefined();
    await act(async () => {
      qrLiveBtn!.click();
    });
    expect(liveViewCalls).toEqual([{ requestId: 'req-handoff-qr-live', title: 'Chrome' }]);
    sharedDemo.host.dispose();

    const dedupeItems = buildTranscriptItems(
      [
        { id: 'u1', role: 'user', content: 'Sign in and read README', createdAt: 1_000 },
        {
          id: 't1',
          toolUseId: 'tu-overlap-1',
          role: 'tool_use',
          content: { toolName: 'Read', input: { path: '/a/README.md' } },
          createdAt: 1_500,
        },
        {
          id: 'tr1',
          toolUseId: 'tu-overlap-1',
          role: 'tool_result',
          content: 'ok',
          createdAt: 1_600,
        },
        {
          id: 'h1',
          clientId: 'input-handoff-result:req-h-dedupe',
          role: 'user',
          content:
            '[UI_ACTION_TRIGGER][Input handoff ended] status=succeeded steps=1 origin=https://github.com answered_on="Cindy Web"',
          createdAt: 2_000,
        },
      ],
      {
        text: '',
        thinking: '',
        tools: [
          {
            toolUseId: 'tu-overlap-1',
            name: 'Read',
            input: { path: '/a/README.md' },
          },
          {
            name: 'Read',
            input: { path: '/b/README.md' },
          },
        ],
      },
      true,
    );
    const allActivitySteps = dedupeItems.flatMap((item) =>
      item.kind === 'activity' ? item.steps : [],
    );
    expect(allActivitySteps.map((s) => s.filePath)).toEqual(['/a/README.md', '/b/README.md']);
    expect(allActivitySteps.filter((s) => s.toolUseId === 'tu-overlap-1')).toHaveLength(1);
    expect(dedupeItems.some((item) => item.kind === 'input_handoff_record')).toBe(true);
  });

  it('preserves issue_confirm edit state across equivalent refreshes, disables competing plugin setup steps when host is running, disables conflicting picture actions during send, and resets picture password visibility on new revisions', async () => {
    await mount(
      <InteractionCard
        entry={{ request: makeIssueReq({ requestId: 'req-issue-refresh' }) }}
        threadId="runner-1::s-refresh"
        onResolve={async () => undefined}
      />,
    );
    const editBtn = container.querySelector('button[aria-label="Edit"]') as HTMLButtonElement;
    await act(async () => {
      editBtn.click();
    });
    expect(container.querySelector('textarea.nara-icard-textarea')).not.toBeNull();
    await mount(
      <InteractionCard
        entry={{ request: makeIssueReq({ requestId: 'req-issue-refresh' }) }}
        threadId="runner-1::s-refresh"
        onResolve={async () => undefined}
      />,
    );
    expect(container.querySelector('textarea.nara-icard-textarea')).not.toBeNull();

    const multiRunningReq = makePluginSetupReq({
      requestId: 'req-plugin-other-device',
      steps: [
        {
          id: 'step-oauth',
          title: 'GitHub OAuth',
          description: 'Authorizing elsewhere.',
          phase: 'action_running',
          action: { kind: 'oauth_connect', id: 'oauth_connect:github' },
        },
        {
          id: 'step-secret',
          title: 'Webhook secret',
          description: 'Stored encrypted on host.',
          phase: 'pending',
          action: {
            kind: 'inline_form',
            id: 'inline_form:webhook_secret',
            form: { fields: [{ label: 'Secret token', description: '', maxLength: 64 }] },
          },
        },
      ],
    });
    await mount(
      <InteractionCard
        entry={{ request: multiRunningReq }}
        executorId="runner-1"
        executorOnline={true}
        authIdentity={TEST_AUTH}
        onResolve={async () => undefined}
      />,
    );
    const otherSecretInput = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(otherSecretInput.disabled).toBe(true);
    const cancelBtn = container.querySelector(
      '.nara-icard-footer-actions button.is-secondary',
    ) as HTMLButtonElement;
    expect(cancelBtn.disabled).toBe(false);

    const pwPicReq1 = makeHandoffReq({
      requestId: 'req-handoff-pw-pic',
      revision: 1,
      picture: true,
      liveView: true,
      controls: [{ id: 'typed', kind: 'text', label: 'Password', contentType: 'password' }],
    });
    const pwDemo = makeDemoHostFor(pwPicReq1, 'runner-pw-pic');
    let holdPwCallback = false;
    let releasePwCallback!: () => void;
    const pwInvoke = async (deviceId: string, raw: unknown) => {
      if ((raw as { op?: string })?.op === 'exchange' && holdPwCallback) {
        holdPwCallback = false;
        await new Promise<void>((resolve) => {
          releasePwCallback = resolve;
        });
      }
      return pwDemo.invoke(deviceId, raw);
    };
    await mount(
      <InteractionCard
        entry={{ request: pwPicReq1 }}
        executorId="runner-pw-pic"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={pwInvoke}
        onOpenHandoffLiveView={() => undefined}
        onResolve={async () => undefined}
      />,
    );
    const openPwPicBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show this step'),
    ) as HTMLButtonElement;
    await act(async () => {
      openPwPicBtn.click();
    });
    await waitFor(() => container.querySelector('img.nara-icard-picture-img') !== null);

    const pwEyeBtn = container.querySelector('.nara-icard-input-eye') as HTMLButtonElement;
    const pwInput = container.querySelector('input.nara-icard-input') as HTMLInputElement;
    await act(async () => {
      pwEyeBtn.click();
    });
    expect(pwInput.type).toBe('text');

    holdPwCallback = true;
    const picBtn = container.querySelector('button.nara-icard-picture-btn') as HTMLButtonElement;
    const picImg = container.querySelector('img.nara-icard-picture-img') as HTMLImageElement;
    vi.spyOn(picImg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      picBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 50 }));
    });
    const backWhileSending = [...container.querySelectorAll('button.nara-icard-quiet-link')].find(
      (b) => b.textContent?.includes('Back to form'),
    ) as HTMLButtonElement;
    const doneWhileSending = [...container.querySelectorAll('button.nara-icard-btn.is-primary')].find(
      (b) => b.textContent?.includes('Hand Back'),
    ) as HTMLButtonElement;
    const skipWhileSending = container.querySelector(
      '.nara-icard-footer-actions button.is-ghost',
    ) as HTMLButtonElement;
    expect(backWhileSending.disabled).toBe(true);
    expect(doneWhileSending.disabled).toBe(true);
    expect(skipWhileSending.disabled).toBe(false);

    const pwPicReq2 = { ...pwPicReq1, revision: 2 };
    await mount(
      <InteractionCard
        entry={{ request: pwPicReq2 }}
        executorId="runner-pw-pic"
        executorOnline={true}
        active={true}
        authIdentity={TEST_AUTH}
        pluginOauthInvoke={pwInvoke}
        onOpenHandoffLiveView={() => undefined}
        onResolve={async () => undefined}
      />,
    );
    if (typeof releasePwCallback === 'function') releasePwCallback();
    await waitFor(() => {
      const input = container.querySelector('input.nara-icard-input') as HTMLInputElement | null;
      return input !== null && !input.disabled;
    });
    const pwInputRev2 = container.querySelector('input.nara-icard-input') as HTMLInputElement;
    expect(pwInputRev2.type).toBe('password');
    pwDemo.host.dispose();
  });

  it('aligns handoff finishing countdown to second boundaries, pauses while hidden, and catches up on return', async () => {
    vi.useFakeTimers();
    const start = new Date('2026-12-12T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const prevHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const setVis = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    try {
      const req = makeHandoffReq({
        requestId: 'req-finishing-hidden',
        phase: 'finishing',
        finishingUntil: start + 5_400,
      });
      await mount(
        <InteractionCard
          entry={{ request: req }}
          executorId="runner-finishing"
          executorOnline={true}
          active={true}
          authIdentity={TEST_AUTH}
          pluginOauthInvoke={async () => ({})}
          onResolve={async () => undefined}
        />,
      );

      expect(container.textContent).toContain('6');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(399);
      });
      expect(container.textContent).toContain('6');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(container.textContent).toContain('5');

      act(() => setVis('hidden'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(container.textContent).toContain('5');

      act(() => setVis('visible'));
      expect(container.textContent).toContain('0');
    } finally {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      if (prevHidden) Object.defineProperty(document, 'hidden', prevHidden);
      else delete (document as { hidden?: unknown }).hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      vi.useRealTimers();
    }
  });
});

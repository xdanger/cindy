// @vitest-environment jsdom
// Basis: Nara drew what a collaboration Worker or Lead sent into a thread as the viewer's own
//   message, in the right-hand bubble. Rows an agent sent now sit on the reply side under the
//   sender's name (docs/product-rules/message-source.md: the label comes from host-stamped data).
// Coverage gap: transcriptModel.test.ts and MarkdownProse.test.tsx only cover rows the viewer
//   wrote; nothing read `agentMeta.origin` for collaboration or cross-task senders.
// Minimal failing input: a `role: 'user'` row whose content is `{"orcaSource":"worker",…}` and
//   whose origin is `{ kind: 'orca', senderLabel: 'developer' }` rendered `.nara-msg-user-bubble`.
// Tier: unit (jsdom; the rows are rendered through ThreadView's real row component)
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

import { I18nProvider } from '../i18n';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import { buildTranscriptItems, type TranscriptItem } from '../transcriptModel';
import { api } from '../api';
import { resolveMessageSenderHome, resolveMessageSenderTarget, type MessageSenderHome } from '../orca';
import type { RawMessage, UnifiedThread } from '../types';
import { TranscriptItemRow } from './thread/TranscriptItemRow';

const orcaRow = (
  source: 'lead' | 'worker',
  text: string,
  origin?: Record<string, unknown>,
): RawMessage => ({
  id: 'm-1',
  clientId: 'm-1',
  role: 'user',
  content: JSON.stringify({ orcaSource: source, content: text }),
  ...(origin ? { agentMeta: { origin: { kind: 'orca', ...origin } } } : {}),
});

const plainRow = (text: string, agentMeta?: Record<string, unknown>): RawMessage => ({
  id: 'm-1',
  clientId: 'm-1',
  role: 'user',
  content: text,
  ...(agentMeta ? { agentMeta } : {}),
});

const SENDER_THREAD = {
  id: 'dev-2::s-w9',
  sessionId: 's-w9',
  executorId: 'dev-2',
  executorOnline: true,
  workingDir: '/work',
  projectDir: '/work',
  remoteHostId: null,
} as UnifiedThread;

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function userItem(row: RawMessage): Extract<TranscriptItem, { kind: 'user' }> {
  const item = buildTranscriptItems([row])[0];
  if (item?.kind !== 'user') throw new Error('expected one user row');
  return item;
}

describe('Messages another agent sent into a thread', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function renderRow(
    row: RawMessage,
    onOpenSender?: (sender: MessageSender) => void,
    senderHome?: MessageSenderHome,
    extra?: Partial<Extract<TranscriptItem, { kind: 'user' }>>,
  ): void {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <TranscriptItemRow
            item={{ ...userItem(row), ...extra }}
            executorId="dev-1"
            executorOnline
            workingDir="/work"
            visible
            onPreviewImage={() => {}}
            onOpenSender={onOpenSender}
            senderHome={senderHome}
          />
        </I18nProvider>,
      );
    });
  }

  function openMessage(): void {
    act(() => container.querySelector<HTMLButtonElement>('button.nara-msg-agent-who')!.click());
  }

  const cases: Array<[string, RawMessage, MessageSender | undefined]> = [
    ['what the viewer typed', plainRow('ship it'), undefined],
    [
      'a Worker report',
      orcaRow('worker', 'done', { senderLabel: 'developer', senderSessionId: 's-w1' }),
      { kind: 'worker', role: 'developer', sessionId: 's-w1' },
    ],
    [
      'a Worker whose role the host could not find',
      orcaRow('worker', 'done', { senderLabel: 'Worker', senderSessionId: 's-w1' }),
      { kind: 'worker', sessionId: 's-w1' },
    ],
    ['a typed message that only looks like a Worker’s', orcaRow('worker', 'done'), undefined],
    [
      'the Lead, inside a Worker thread',
      orcaRow('lead', 'next step', { senderLabel: 'Lead', senderSessionId: 's-lead' }),
      { kind: 'lead', sessionId: 's-lead' },
    ],
    [
      'several automatic reports merged into one row',
      orcaRow('worker', 'a\n\nb', {
        senderLabel: '',
        senderSessionId: 's-w1',
        autoBridge: true,
        autoBridgeBatchCount: 3,
      }),
      { kind: 'workers', count: 3 },
    ],
    [
      'another task on another device',
      plainRow('please review', {
        origin: { kind: 'session', senderSessionId: 'dev-2::s-9', senderSessionTitle: 'Release notes' },
      }),
      { kind: 'task', title: 'Release notes', sessionId: 's-9', deviceId: 'dev-2' },
    ],
    [
      'a Worker report naming the message it answers',
      orcaRow('worker', 'done', { senderLabel: 'developer', senderSessionId: 's-w1', senderMessageClientId: 'm-42' }),
      { kind: 'worker', role: 'developer', sessionId: 's-w1', messageClientId: 'm-42' },
    ],
    [
      'another task naming the message that sent this one',
      plainRow('please review', {
        origin: { kind: 'session', senderSessionId: 'dev-2::s-9', senderMessageClientId: 'u-7' },
      }),
      { kind: 'task', sessionId: 's-9', deviceId: 'dev-2', messageClientId: 'u-7' },
    ],
    [
      'the owner speaking to the group’s Cindy',
      plainRow('summarise this', {
        origin: {
          kind: 'session',
          groupRequest: { groupId: 'g-1', groupName: 'Team', speakerId: 'u-1', speakerName: 'Kim' },
        },
      }),
      undefined,
    ],
    [
      'a plugin dispatching from a task',
      plainRow('sync', {
        origin: { kind: 'session', senderSessionId: 's-9' },
        sourcePlugin: { pluginId: 'acme-sync', name: 'Sync' },
      }),
      undefined,
    ],
  ];

  it.each(cases)('attributes %s', (_name, row, sender) => {
    expect(userItem(row).sender).toEqual(sender);
  });

  it('shows a Worker report under the Worker’s name instead of in the viewer’s bubble', () => {
    renderRow(orcaRow('worker', 'Frame time is **3.99 ms**.', { senderLabel: 'developer' }), () => {});

    expect(container.querySelector('.nara-msg-user-bubble')).toBeNull();
    expect(container.querySelector('.nara-msg-agent-name')?.textContent).toBe('developer');
    expect(container.querySelector('.nara-msg-agent-content strong')?.textContent).toBe('3.99 ms');
    // The host named no sending task, so there is nowhere to go.
    expect(container.querySelector('.nara-msg-agent-open')).toBeNull();
  });

  it('reads a file the sender names on the sender’s device, never on the receiving one', async () => {
    const report = orcaRow('worker', '![shot](/work/shots/bridge.png)', {
      senderLabel: 'art',
      senderSessionId: 'dev-2::s-w9',
    });
    const fetched = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockResolvedValue({ url: 'data:image/webp;base64,AA==', mimeType: 'image/webp', size: 2 });

    const homeOf = (...known: UnifiedThread[]) =>
      resolveMessageSenderHome(
        { executorId: 'dev-1', executorOnline: true },
        resolveMessageSenderTarget({ executorId: 'dev-1' }, userItem(report).sender!, []),
        (threadId) => known.find((thread) => thread.id === threadId),
      );

    // Until the sender's thread is known, its device counts as unreachable: nothing is fetched.
    renderRow(report, undefined, homeOf());
    openMessage();
    await settle();
    expect(fetched).not.toHaveBeenCalled();

    renderRow(report, undefined, homeOf(SENDER_THREAD));
    await settle();
    expect(fetched.mock.calls.map(([executorId]) => executorId)).toEqual(['dev-2']);
  });

  it('fetches a picture in the text only once the message is opened', async () => {
    const fetched = vi
      .spyOn(api, 'fetchRemoteMedia')
      .mockResolvedValue({ url: 'data:image/webp;base64,AA==', mimeType: 'image/webp', size: 2 });

    renderRow(orcaRow('worker', '![shot](/work/shots/bridge.png)', { senderLabel: 'art' }));
    await settle();
    expect(fetched).not.toHaveBeenCalled();

    openMessage();
    await settle();
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['[Auto-bridged: worker 已完成，系统自动回传结果]', 'Sent automatically on finish'],
    ['[Auto-bridged: worker 异常终止]', 'Stopped with an error'],
  ])('reads the host’s %s line as an icon, not as text', (marker, label) => {
    renderRow(orcaRow('worker', `${marker}\n\nAll three shots match.`, { senderLabel: 'art', autoBridge: true }));

    expect(container.querySelector('.nara-msg-agent-content')?.textContent).toBe('All three shots match.');
    expect(container.querySelector('.nara-msg-agent-auto')?.getAttribute('aria-label')).toBe(label);
  });

  it('keeps a bracketed opening line the host did not stamp as automatic', () => {
    renderRow(orcaRow('worker', '[Auto-bridged: quoted by the Worker]\n\nbody', { senderLabel: 'art' }));

    expect(container.querySelector('.nara-msg-agent-content')?.textContent).toContain('[Auto-bridged: quoted');
    expect(container.querySelector('.nara-msg-agent-auto')).toBeNull();
  });

  it('shows one line until its header is clicked, then the whole message in a box, and closes again', () => {
    renderRow(orcaRow('worker', 'long report', { senderLabel: 'developer', senderSessionId: 's-w1' }), () => {});

    const header = container.querySelector<HTMLButtonElement>('button.nara-msg-agent-who')!;
    const box = container.querySelector<HTMLElement>('.nara-msg-agent-box')!;
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.getAttribute('aria-controls')).toBe(box.id);
    expect(box.getAttribute('hidden')).toBe('until-found');
    expect(container.querySelector('.nara-msg-agent-open')).not.toBeNull();

    act(() => header.click());
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(box.hasAttribute('hidden')).toBe(false);
    expect(box.textContent).toBe('long report');

    act(() => header.click());
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(box.getAttribute('hidden')).toBe('until-found');
  });

  it('brings the box into view when opened by hand, and leaves the page alone when found by search', () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    renderRow(orcaRow('worker', 'needle in the report', { senderLabel: 'developer' }));
    const box = container.querySelector<HTMLElement>('.nara-msg-agent-box')!;

    act(() => void box.dispatchEvent(new Event('beforematch')));
    expect(scrollIntoView).not.toHaveBeenCalled();

    openMessage();
    openMessage();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('opens when the browser finds text inside the closed message', () => {
    renderRow(orcaRow('worker', 'needle in the report', { senderLabel: 'developer' }));

    const box = container.querySelector<HTMLElement>('.nara-msg-agent-box')!;
    act(() => void box.dispatchEvent(new Event('beforematch')));
    expect(box.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('button.nara-msg-agent-who')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps what the sender attached in view while the text is closed', () => {
    renderRow(orcaRow('worker', 'see the shot', { senderLabel: 'art' }), undefined, undefined, {
      files: [{ name: 'shot.psd', path: '/work/shots/shot.psd' }],
    });

    expect(container.querySelector('.nara-msg-agent-box')?.getAttribute('hidden')).toBe('until-found');
    expect(container.querySelector('.nara-msg-agent-extras')).not.toBeNull();
  });

  it('opens the sender’s thread from the link beside its name', () => {
    const onOpenSender = vi.fn();
    renderRow(
      orcaRow('worker', 'done', { senderLabel: 'developer', senderSessionId: 's-w1' }),
      onOpenSender,
    );

    act(() => container.querySelector<HTMLButtonElement>('.nara-msg-agent-open')!.click());
    expect(onOpenSender).toHaveBeenCalledWith({ kind: 'worker', role: 'developer', sessionId: 's-w1' });
  });

  it('hands the sender’s source message to the link beside its name', () => {
    const onOpenSender = vi.fn();
    renderRow(
      plainRow('please review', {
        origin: { kind: 'session', senderSessionId: 'dev-2::s-9', senderMessageClientId: 'u-7' },
      }),
      onOpenSender,
    );

    act(() => container.querySelector<HTMLButtonElement>('.nara-msg-agent-open')!.click());
    expect(onOpenSender).toHaveBeenCalledWith({ kind: 'task', sessionId: 's-9', deviceId: 'dev-2', messageClientId: 'u-7' });
  });

  it('renders Orca follow-up event summary as plain text and suppresses privileged links in details', () => {
    const onOpenSettingsLink = vi.fn(async () => {});
    const onOpenFile = vi.fn();
    const text = [
      'CI check **failed** on [PR #42](https://evil.example) with $x^2$',
      [
        'External: [PR #42](https://github.com/example/repo/pull/42)',
        'Settings: [Open settings](cindy://settings/providers)',
        'Session: [Jump](cindy://session/s-other)',
        'Internal: [Status](/status/devices)',
        'Local file: [Secret](/etc/hosts)',
        '```cindy-handoff\n{"sessionId":"s-other","title":"Secret"}\n```',
      ].join('\n\n'),
    ].join('\n\n');
    const row = orcaRow('worker', text, {
      senderLabel: 'ci-watcher',
      senderSessionId: 's-w4',
      autoBridge: true,
      followUpEvent: true,
    });
    const item = userItem(row);
    expect(item.followUpEvent).toBe(true);

    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <TranscriptItemRow
            item={item}
            executorId="dev-1"
            executorOnline
            workingDir="/work"
            visible
            onPreviewImage={() => {}}
            onOpenFile={onOpenFile}
            onOpenSettingsLink={onOpenSettingsLink}
          />
        </I18nProvider>,
      );
    });

    const summaryEl = container.querySelector('.nara-msg-agent-followup-summary');
    expect(summaryEl).not.toBeNull();
    expect(summaryEl?.childElementCount).toBe(0);
    expect(summaryEl?.textContent).toBe('CI check **failed** on [PR #42](https://evil.example) with $x^2$');

    const anchors = [...container.querySelectorAll('.nara-msg-agent-content a')].map((a) =>
      a.getAttribute('href'),
    );
    expect(anchors).toEqual(['https://github.com/example/repo/pull/42']);
    expect(container.querySelector('.nara-md-file-link')).toBeNull();
    expect(container.querySelector('.nara-handoff-card')).toBeNull();
    expect(container.textContent).toContain('Open settings');
    expect(container.textContent).toContain('Jump');
    expect(container.textContent).toContain('Secret');
    expect(onOpenSettingsLink).not.toHaveBeenCalled();
    expect(onOpenFile).not.toHaveBeenCalled();
  });
});

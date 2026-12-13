// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_COLLECTION } from '@cindy/device-link';
import {
  GHOST_CARD_FORM_MAX_VALUE,
  pendingGhostCardFormDelivery,
  type MailCardData,
} from '@cindy/maker-shared/ghost-card-form';
import { api } from '../../api';
import { ghostCardStore } from '../../ghostCards/useGhostCard';
import { I18nProvider } from '../../i18n';
import { GhostCardForm } from './GhostCardForm';
import { GhostToolCard } from './GhostToolCard';
import { MailHtmlPreview } from './MailHtmlPreview';
import { PluginCardActions } from './PluginCardActions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MAIL_KEY = '11111111-2222-4333-8444-555555555555';

function makeMailCard(overrides: Partial<MailCardData> = {}): MailCardData {
  const fields = overrides.fields ?? [
    { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
    { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
    { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
    { name: 'subject', label: 'Subject', value: 'Cindy v0.21 release' },
    { name: 'bodyHtml', label: 'Body', value: '<p>Hello team</p>', kind: 'mail-html' },
    { name: 'body', label: 'Body', value: 'Hello team', kind: 'hidden' },
  ];
  return {
    accountId: 'work',
    draftId: 'draft-42',
    key: MAIL_KEY,
    from: 'Alex <alex@cindy.app>',
    fromLabel: 'From',
    sendLabel: 'Send',
    status: 'Draft',
    state: 'draft',
    attachments: [],
    fields,
    ...overrides,
  };
}

describe('MailHtmlPreview', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    ghostCardStore.dispose();
  });

  function mount(node: React.ReactNode) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root!.render(<I18nProvider>{node}</I18nProvider>);
    });
  }

  it('uses allow-same-origin without allow-scripts, enforces script-src none CSP, resolves cindy-media images, and gates external images', async () => {
    const imgUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const revoke = vi.fn();
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const fetchMediaSpy = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:demo-inline-img',
      mimeType: 'image/png',
      size: pngBytes.byteLength,
      revoke,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(pngBytes, { headers: { 'content-type': 'image/png' } }),
    );

    const html =
      '<p>Hi <img src="cid:chart" alt="Chart"><img src="https://tracker.example/pixel.png" alt="Ext"><a href="https://runcindy.com">Docs</a><script>window.__xss=1</script></p>';

    mount(
      <MailHtmlPreview
        value={html}
        images={[{ cid: 'chart', url: imgUrl }]}
        deviceId="dev-1"
        online
        reading
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMediaSpy).toHaveBeenCalledWith(
      'dev-1',
      imgUrl,
      expect.objectContaining({ thumbnail: true }),
    );
    expect(revoke).toHaveBeenCalledTimes(1);

    const iframe = container!.querySelector('iframe.nara-gcard-mail-iframe') as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-scripts');

    const srcDoc = iframe.getAttribute('srcdoc') ?? '';
    expect(srcDoc).toContain("script-src 'none'");
    expect(srcDoc).not.toContain('window.__xss');
    expect(srcDoc).not.toContain('https://tracker.example/pixel.png"');

    const extBtn = container!.querySelector<HTMLButtonElement>('.nara-gcard-mail-ext-bar button');
    expect(extBtn).not.toBeNull();
    expect(extBtn?.textContent).toContain('Load external images');

    act(() => {
      extBtn!.click();
    });
    const nextIframe = container!.querySelector('iframe.nara-gcard-mail-iframe') as HTMLIFrameElement;
    const nextSrcDoc = nextIframe.getAttribute('srcdoc') ?? '';
    expect(nextSrcDoc).toContain('https://tracker.example/pixel.png');
    expect(nextSrcDoc).toContain('data:image/png;base64,iVBORw0KGgo=');
  });

  it('opens outbound links with noopener,noreferrer in reading mode and emits serialized edits in editable mode', () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const onChange = vi.fn();

    mount(
      <MailHtmlPreview
        value='<p>Visit <a href="https://runcindy.com/docs">Nara</a></p>'
        reading
      />,
    );

    const readFrame = container!.querySelector('iframe') as HTMLIFrameElement;
    const fakeDoc = new DOMParser().parseFromString(
      readFrame.getAttribute('srcdoc') ?? '',
      'text/html',
    );
    Object.defineProperty(readFrame, 'contentDocument', {
      value: fakeDoc,
      configurable: true,
    });
    act(() => {
      readFrame.dispatchEvent(new Event('load'));
    });

    const link = fakeDoc.querySelector('a') as HTMLAnchorElement;
    expect(link).not.toBeNull();
    act(() => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(openSpy).toHaveBeenCalledWith(
      'https://runcindy.com/docs',
      '_blank',
      'noopener,noreferrer',
    );

    act(() => {
      root!.unmount();
    });
    root = createRoot(container!);

    mount(
      <MailHtmlPreview
        value="<p>Initial body</p>"
        onChange={onChange}
      />,
    );
    const editFrame = container!.querySelector('iframe') as HTMLIFrameElement;
    const editDoc = new DOMParser().parseFromString(
      editFrame.getAttribute('srcdoc') ?? '',
      'text/html',
    );
    Object.defineProperty(editFrame, 'contentDocument', {
      value: editDoc,
      configurable: true,
    });
    act(() => {
      editFrame.dispatchEvent(new Event('load'));
    });
    expect(editDoc.body.contentEditable).toBe('true');

    const p = editDoc.querySelector('p');
    expect(p).not.toBeNull();
    p!.textContent = 'Updated body';
    act(() => {
      editDoc.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalled();
    const [nextHtml, nextText] = onChange.mock.calls[onChange.mock.calls.length - 1]!;
    expect(nextHtml).toContain('Updated body');
    expect(nextText).toContain('Updated body');

    onChange.mockClear();
    const editP = editDoc.querySelector('p')!;
    editP.textContent = 'x'.repeat(17_000);
    act(() => {
      editDoc.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(editDoc.body.textContent).toContain('Updated body');
    expect(editDoc.body.textContent?.length).toBeLessThan(16_000);
  });

  it('does not restart inline image downloads when re-rendered with an equivalent images array', async () => {
    const imgUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    let resolveFetch!: (val: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    const fetchMediaSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    mount(
      <MailHtmlPreview
        value='<p><img src="cid:logo"></p>'
        images={[{ cid: 'logo', url: imgUrl }]}
        deviceId="dev-1"
        online
        reading
      />,
    );
    expect(fetchMediaSpy).toHaveBeenCalledTimes(1);

    mount(
      <MailHtmlPreview
        value='<p><img src="cid:logo"></p>'
        images={[{ cid: 'logo', url: imgUrl }]}
        deviceId="dev-1"
        online
        reading
      />,
    );
    expect(fetchMediaSpy).toHaveBeenCalledTimes(1);
    const signal = fetchMediaSpy.mock.calls[0]?.[2]?.signal;
    expect(signal?.aborted).toBe(false);

    resolveFetch({ url: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png', size: 8, revoke: vi.fn() });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it('preserves validated external image references when editing HTML mail without loading external images', () => {
    const onChange = vi.fn();
    const initial =
      '<p>Hello <img src="https://cdn.example.com/banner.png" alt="Banner"></p>';
    mount(<MailHtmlPreview value={initial} onChange={onChange} />);

    const iframe = container!.querySelector('iframe.nara-gcard-mail-iframe') as HTMLIFrameElement;
    const srcDoc = iframe.getAttribute('srcdoc') ?? '';
    expect(srcDoc).toContain("img-src data: cindy-media:;");
    expect(srcDoc).not.toMatch(/\ssrc="/);
    expect(srcDoc).toContain('data-cindy-mail-external-src="https://cdn.example.com/banner.png"');

    const editDoc = new DOMParser().parseFromString(srcDoc, 'text/html');
    Object.defineProperty(iframe, 'contentDocument', { value: editDoc, configurable: true });
    act(() => {
      iframe.dispatchEvent(new Event('load'));
    });
    const run = editDoc.querySelector('[data-cindy-mail-run]')!;
    expect(run).not.toBeNull();
    run.textContent = 'Updated ';
    act(() => {
      editDoc.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    const [nextHtml] = onChange.mock.calls[0]!;
    expect(nextHtml).toContain('Updated');
    expect(nextHtml).toContain('src="https://cdn.example.com/banner.png"');
    expect(nextHtml).not.toContain('data-cindy-mail-external-src');

    act(() => {
      root!.unmount();
    });
    root = createRoot(container!);

    const cidOnChange = vi.fn();
    mount(
      <MailHtmlPreview
        value='<p>Chart <img src="cid:chart-1" alt="Chart"></p>'
        images={[]}
        onChange={cidOnChange}
      />,
    );
    const cidIframe = container!.querySelector('iframe.nara-gcard-mail-iframe') as HTMLIFrameElement;
    const cidDoc = new DOMParser().parseFromString(
      cidIframe.getAttribute('srcdoc') ?? '',
      'text/html',
    );
    const cidImg = cidDoc.querySelector('img[data-cindy-mail-cid="chart-1"]') as HTMLImageElement;
    expect(cidImg).not.toBeNull();
    cidImg.setAttribute('src', 'data:image/png;base64,iVBORw0KGgo=');
    Object.defineProperty(cidIframe, 'contentDocument', { value: cidDoc, configurable: true });
    act(() => {
      cidIframe.dispatchEvent(new Event('load'));
    });
    const cidRun = cidDoc.querySelector('[data-cindy-mail-run]')!;
    cidRun.textContent = 'Edited chart ';
    act(() => {
      cidDoc.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(cidOnChange).toHaveBeenCalledTimes(1);
    const [cidHtml] = cidOnChange.mock.calls[0]!;
    expect(cidHtml).toContain('src="cid:chart-1"');
    expect(cidHtml).not.toContain('data:image/png;base64,iVBORw0KGgo=');
  });
});

describe('MailCardView & PluginCardActions mail states', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    ghostCardStore.dispose();
  });

  function mount(node: React.ReactNode) {
    if (!container) {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() => {
      root!.render(<I18nProvider>{node}</I18nProvider>);
    });
  }

  it('renders pendingSend countdown with enabled Cancel and Send now fill button while inputs remain locked', () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-12T10:00:00.000Z').getTime();
    vi.setSystemTime(now);

    const mail = makeMailCard({
      state: 'sending',
      status: 'Sending…',
      pendingSend: {
        deadline: now + 6_000,
        label: 'Sending in {seconds}s',
        cancelLabel: 'Cancel',
        sendNowLabel: 'Send now',
      },
    });
    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'm-send-1',
          form: mail.fields,
          mail,
          items: [
            { id: `mail:cancel:${MAIL_KEY}`, label: 'Cancel', disabled: false },
            { id: `mail:now:${MAIL_KEY}`, label: 'Send now', disabled: false, primary: true },
          ],
        }}
        deviceId="dev-1"
        sessionId="sess-mail"
        callId="call-mail-1"
        online
        visible
      />,
    );

    expect(container!.querySelector('.nara-gcard-mail-countdown')?.textContent).toContain(
      'Sending in 6s',
    );
    const sendNowBtn = container!.querySelector<HTMLButtonElement>('.nara-gcard-send-now-btn');
    expect(sendNowBtn).not.toBeNull();
    expect(sendNowBtn?.disabled).toBe(false);
    expect(sendNowBtn?.querySelector('.nara-gcard-send-now-fill')).not.toBeNull();

    const cancelBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Cancel',
    );
    expect(cancelBtn?.disabled).toBe(false);

    const subjectInput = container!.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    expect(subjectInput.disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(container!.querySelector('.nara-gcard-mail-countdown')?.textContent).toContain(
      'Sending in 4s',
    );
  });

  it('renders sent (read-only + Continue), deleted (no footer), and superseded/legacy GhostMailHistory', () => {
    const sentMail = makeMailCard({ state: 'sent', status: 'Sent', continueLabel: 'Edit copy' });
    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'm-sent',
          form: sentMail.fields,
          mail: sentMail,
          items: [{ id: `mail:continue:${MAIL_KEY}`, label: 'Edit copy', disabled: false }],
        }}
        deviceId="dev-1"
        sessionId="sess-mail"
        callId="call-mail-sent"
        online
        visible
      />,
    );
    expect(container!.querySelector('.nara-gcard-mail-state-pill.is-tone-good')?.textContent).toBe(
      'Sent',
    );
    expect(container!.querySelector('input[aria-label="Subject"]')).toBeNull();
    expect(container!.querySelector('.nara-gcard-form-static')?.textContent).toContain(
      'Cindy v0.21 release',
    );
    const continueBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Edit copy',
    );
    expect(continueBtn?.disabled).toBe(false);

    const deletedMail = makeMailCard({ state: 'deleted', status: 'Draft discarded' });
    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'm-del',
          form: deletedMail.fields,
          mail: deletedMail,
          items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', disabled: false, primary: true }],
        }}
        deviceId="dev-1"
        sessionId="sess-mail"
        callId="call-mail-del"
        online
        visible
      />,
    );
    expect(container!.querySelector('.nara-gcard-mail-deleted')?.textContent).toContain(
      'Draft discarded',
    );
    expect(container!.querySelector('.nara-gcard-footer')).toBeNull();

    const supersededMail = makeMailCard({ supersededBy: 'call-mail-v2' });
    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'm-old',
          form: supersededMail.fields,
          mail: supersededMail,
          items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', disabled: false, primary: true }],
        }}
        deviceId="dev-1"
        sessionId="sess-mail"
        callId="call-mail-v1"
        online
        visible
      />,
    );
    expect(container!.querySelector('details.nara-gcard-mail-history summary')?.textContent).toContain(
      'Previous draft',
    );
    expect(container!.querySelector('.nara-gcard-footer')).toBeNull();
  });

  it('opens EnlargedMailCardModal and follows superseded mail replacements to the active draft', async () => {
    const oldMail = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Old subject' },
        { name: 'body', label: 'Body', value: 'Old body' },
      ],
    });
    const replacedMail = makeMailCard({
      supersededBy: 'call-mail-latest',
      fields: oldMail.fields,
    });
    const latestMail = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Latest subject' },
        { name: 'body', label: 'Body', value: 'Latest body' },
      ],
    });

    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (_deviceId, req) => {
      const [, id] = JSON.parse(req.ref.id) as [string, string];
      if (id === 'call-mail-orig') {
        return {
          ref: req.ref,
          revision: 'r1',
          display: { title: 'Old subject' },
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: { pluginId: 'mail', revision: 'r1', mail: replacedMail, form: replacedMail.fields, items: [] },
            },
          ],
        };
      }
      if (id === 'call-mail-latest') {
        return {
          ref: req.ref,
          revision: 'r2',
          display: { title: 'Latest subject' },
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: { pluginId: 'mail', revision: 'r2', mail: latestMail, form: latestMail.fields, items: [] },
            },
          ],
        };
      }
      return null;
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-enlarge' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
      }
      return { effects: [] };
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'r0',
          form: oldMail.fields,
          mail: oldMail,
          items: [],
        }}
        deviceId="dev-1"
        sessionId="sess-enlarge"
        callId="call-mail-orig"
        online
        visible
      />,
    );

    const enlargeBtn = container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]');
    expect(enlargeBtn).not.toBeNull();
    await act(async () => {
      enlargeBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const modal = document.body.querySelector('.nara-gcard-mail-modal');
    expect(modal).not.toBeNull();
    const modalSubject = modal?.querySelector('input[aria-label="Subject"]') as HTMLInputElement | null;
    expect(modalSubject?.value).toBe('Latest subject');
  });

  it('shares unsaved edits with EnlargedMailCardModal, flushes edits on modal close, and keeps modal mounted when GhostToolCard draft is superseded', async () => {
    vi.useFakeTimers();
    const invokes: Array<{ callId: string; actionId: string; input?: Record<string, unknown> }> = [];
    const draft1 = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Initial Subject' },
        { name: 'body', label: 'Body', value: 'Body' },
      ],
    });
    const draft1Superseded = makeMailCard({
      supersededBy: 'call-mail-v2',
      fields: draft1.fields,
    });
    const draft2 = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Replaced Subject' },
        { name: 'body', label: 'Body', value: 'Replaced Body' },
      ],
    });

    let isSuperseded = false;
    let pushEvent: ((event: { type: string; data: unknown }) => void) | null = null;
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      pushEvent = cb as (event: { type: string; data: unknown }) => void;
      return () => {
        pushEvent = null;
      };
    });
    vi.spyOn(api, 'remoteResourceList').mockResolvedValue({
      collectionId: 'plugin-results',
      revision: '1',
      items: [],
    });
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (_deviceId, req) => {
      const [, id] = JSON.parse(req.ref.id) as [string, string];
      if (id === 'call-mail-v1') {
        const mail = isSuperseded ? draft1Superseded : draft1;
        return {
          ref: req.ref,
          revision: isSuperseded ? 'r2' : 'r1',
          display: { title: 'Mail' },
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: {
                pluginId: 'mail',
                revision: isSuperseded ? 'r2' : 'r1',
                changeAction: `mail:change:${MAIL_KEY}`,
                mail,
                form: mail.fields,
                items: [],
              },
            },
          ],
        };
      }
      if (id === 'call-mail-v2') {
        return {
          ref: req.ref,
          revision: 'r2',
          display: { title: 'Mail v2' },
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: {
                pluginId: 'mail',
                revision: 'r2',
                changeAction: `mail:change:${MAIL_KEY}`,
                mail: draft2,
                form: draft2.fields,
                items: [],
              },
            },
          ],
        };
      }
      return null;
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-shared' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      const [, id] = JSON.parse(req.resourceRef?.id ?? '["",""]') as [string, string];
      invokes.push({ callId: id, actionId: req.actionId, input: req.input as Record<string, unknown> | undefined });
      return { effects: [] };
    });

    mount(
      <GhostToolCard
        item={{
          kind: 'ghost_card',
          id: 'gc-mail-v1',
          callId: 'call-mail-v1',
          placement: 'inline',
          turnIndex: 0,
          createdAt: 1000,
        }}
        executorId="dev-1"
        executorOnline
        sessionId="sess-shared"
        visible
        mediaContext={{ executorId: 'dev-1', executorOnline: true }}
        onPreviewImage={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const inlineSubject = container!.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    expect(inlineSubject).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(inlineSubject, 'Inline Unsaved');
      inlineSubject.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const enlargeBtn = container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]');
    await act(async () => {
      enlargeBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const modal = document.body.querySelector('.nara-gcard-mail-modal');
    expect(modal).not.toBeNull();
    const modalSubject = modal!.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    expect(modalSubject.value).toBe('Inline Unsaved');

    act(() => {
      setter?.call(modalSubject, 'Edited In Modal');
      modalSubject.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const closeBtn = modal!.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    await act(async () => {
      closeBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).toBeNull();
    expect(
      invokes.some(
        (c) =>
          c.actionId === `mail:change:${MAIL_KEY}` &&
          (c.input?.formValues as Record<string, string> | undefined)?.subject === 'Edited In Modal',
      ),
    ).toBe(true);
    expect((container!.querySelector('input[aria-label="Subject"]') as HTMLInputElement).value).toBe(
      'Edited In Modal',
    );

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).not.toBeNull();

    isSuperseded = true;
    await act(async () => {
      pushEvent?.({
        type: 'remote-resources-changed',
        data: {
          deviceId: 'dev-1',
          collectionId: 'plugin-results',
          resourceRefs: [
            {
              collectionId: 'plugin-results',
              kind: 'card',
              id: JSON.stringify(['sess-shared', 'call-mail-v1']),
            },
          ],
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container!.querySelector('details.nara-gcard-mail-history')).not.toBeNull();
    const liveModal = document.body.querySelector('.nara-gcard-mail-modal');
    expect(liveModal).not.toBeNull();
    expect(
      (liveModal!.querySelector('input[aria-label="Subject"]') as HTMLInputElement).value,
    ).toBe('Replaced Subject');
  });

  it('serializes inline and enlarged modal edits and preserves failed modal delivery and retry state after close', async () => {
    vi.useFakeTimers();
    const deliveryOrder: string[] = [];
    let releaseFirstChange!: () => void;
    let failNextChange = false;
    const mail = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Start' },
        { name: 'body', label: 'Body', value: 'Body' },
      ],
    });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-serial', 'call-serial']),
      },
      revision: 'r1',
      display: { title: 'Mail' },
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'mail',
            revision: 'r1',
            changeAction: `mail:change:${MAIL_KEY}`,
            mail,
            form: mail.fields,
            items: [],
          },
        },
      ],
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-serial' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      const subject = ((req.input as Record<string, unknown> | undefined)?.formValues as Record<string, string>)?.subject ?? '';
      deliveryOrder.push(`start:${subject}`);
      if (subject === 'Inline Slow') {
        await new Promise<void>((resolve) => {
          releaseFirstChange = resolve;
        });
      }
      if (failNextChange) {
        failNextChange = false;
        deliveryOrder.push(`fail:${subject}`);
        throw new Error('network error');
      }
      deliveryOrder.push(`end:${subject}`);
      return { effects: [] };
    });

    const onToast = vi.fn();
    const renderInline = (online: boolean) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'mail',
            revision: 'r1',
            changeAction: `mail:change:${MAIL_KEY}`,
            form: mail.fields,
            mail,
            items: [],
          }}
          deviceId="dev-1"
          sessionId="sess-serial"
          callId="call-serial"
          online={online}
          visible
          onToast={onToast}
        />,
      );

    renderInline(true);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    const inlineSubject = () => container!.querySelector('input[aria-label="Subject"]') as HTMLInputElement;

    act(() => {
      setter?.call(inlineSubject(), 'Inline Slow');
      inlineSubject().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deliveryOrder).toEqual(['start:Inline Slow']);

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const modal = document.body.querySelector('.nara-gcard-mail-modal')!;
    const modalSubject = modal.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    expect(modalSubject.value).toBe('Inline Slow');

    act(() => {
      setter?.call(modalSubject, 'Modal Second');
      modalSubject.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deliveryOrder).toEqual(['start:Inline Slow']);

    await act(async () => {
      releaseFirstChange();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deliveryOrder).toEqual([
      'start:Inline Slow',
      'end:Inline Slow',
      'start:Modal Second',
      'end:Modal Second',
    ]);

    failNextChange = true;
    act(() => {
      setter?.call(modalSubject, 'Modal Failed Save');
      modalSubject.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const closeBtn = modal.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    await act(async () => {
      closeBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.querySelector('.nara-gcard-mail-modal')).toBeNull();
    expect(onToast).toHaveBeenCalledWith(expect.stringContaining('Couldn’t save changes'), 'error');
    expect(inlineSubject().value).toBe('Modal Failed Save');
    expect(container!.textContent).toContain('Couldn’t save changes');
    const scope = JSON.stringify(['dev-1', 'sess-serial']);
    expect(await pendingGhostCardFormDelivery(scope)).toBe(false);

    renderInline(false);
    await act(async () => {
      renderInline(true);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deliveryOrder.slice(-2)).toEqual(['start:Modal Failed Save', 'end:Modal Failed Save']);
    expect(pendingGhostCardFormDelivery(scope)).toBeUndefined();
  });

  it('keeps shared form session registered across StrictMode replay and defers inline image downloads in collapsed mail history', async () => {
    const imgUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const fetchMediaSpy = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'data:image/png;base64,iVBORw0KGgo=',
      mimeType: 'image/png',
      size: 8,
      revoke: vi.fn(),
    });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    const mail = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Strict Subject' },
        { name: 'body', label: 'Body', value: 'Body' },
      ],
    });
    vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-strict', 'call-strict']),
      },
      revision: 'r1',
      display: { title: 'Mail' },
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'mail',
            revision: 'r1',
            changeAction: `mail:change:${MAIL_KEY}`,
            mail,
            form: mail.fields,
            items: [],
          },
        },
      ],
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-strict' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
      }
      return { effects: [] };
    });

    const historyMail = makeMailCard({
      supersededBy: 'call-newer',
      images: [{ cid: 'hist', url: imgUrl }],
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Old Draft' },
        { name: 'bodyHtml', label: 'Body', value: '<p><img src="cid:hist"></p>', kind: 'mail-html' },
        { name: 'body', label: 'Body', value: 'Old', kind: 'hidden' },
      ],
    });

    mount(
      <StrictMode>
        <div>
          <PluginCardActions
            data={{
              pluginId: 'mail',
              revision: 'r1',
              changeAction: `mail:change:${MAIL_KEY}`,
              form: mail.fields,
              mail,
              items: [],
            }}
            deviceId="dev-1"
            sessionId="sess-strict"
            callId="call-strict"
            online
            visible
          />
          <PluginCardActions
            data={{
              pluginId: 'mail',
              revision: 'r-hist',
              form: historyMail.fields,
              mail: historyMail,
              items: [],
            }}
            deviceId="dev-1"
            sessionId="sess-strict"
            callId="call-hist"
            online
            visible
          />
        </div>
      </StrictMode>,
    );

    expect(fetchMediaSpy).not.toHaveBeenCalled();
    expect(container!.querySelector('.nara-gcard-mail-history-body')).toBeNull();

    const details = container!.querySelector('details.nara-gcard-mail-history') as HTMLDetailsElement;
    act(() => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container!.querySelector('.nara-gcard-mail-history-body')).not.toBeNull();
    expect(fetchMediaSpy).toHaveBeenCalled();

    const inlineSubject = container!.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(inlineSubject, 'StrictMode Inline Edit');
      inlineSubject.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const modal = document.body.querySelector('.nara-gcard-mail-modal')!;
    const modalSubject = modal.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    expect(modalSubject.value).toBe('StrictMode Inline Edit');
  });

  it('keeps fresh inline recipients on modal reopen while follow-mail revalidates and keeps modal Send dispatch alive if closed early', async () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-12T10:00:00.000Z').getTime();
    vi.setSystemTime(baseTime);

    const makeDraft = (toValue: string) =>
      makeMailCard({
        fields: [
          { name: 'to', label: 'To', value: toValue, kind: 'recipients' },
          { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
          { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
          { name: 'subject', label: 'Subject', value: 'Release Mail' },
          { name: 'body', label: 'Body', value: 'Body' },
        ],
      });

    let getCount = 0;
    let releaseSecondGet!: (val: unknown) => void;
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceGet').mockImplementation((_deviceId, req) => {
      getCount += 1;
      if (getCount === 1) {
        const draft1 = makeDraft('old@cindy.app');
        return Promise.resolve({
          ref: req.ref,
          revision: 'r1',
          display: { title: 'Mail' },
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: {
                pluginId: 'mail',
                revision: 'r1',
                changeAction: `mail:change:${MAIL_KEY}`,
                mail: draft1,
                form: draft1.fields,
                items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
              },
            },
          ],
        });
      }
      return new Promise((resolve) => {
        releaseSecondGet = resolve as (val: unknown) => void;
      });
    });

    let releaseOpenLease!: () => void;
    const dispatchedActions: string[] = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') {
          await new Promise<void>((resolve) => {
            releaseOpenLease = resolve;
          });
          return { effects: [], result: { pageId: 'p-slow-send' } };
        }
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      dispatchedActions.push(req.actionId);
      return { effects: [] };
    });

    const renderDraft = (revision: string, toValue: string) => {
      const draft = makeDraft(toValue);
      mount(
        <PluginCardActions
          data={{
            pluginId: 'mail',
            revision,
            changeAction: `mail:change:${MAIL_KEY}`,
            form: draft.fields,
            mail: draft,
            items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
          }}
          deviceId="dev-1"
          sessionId="sess-reopen"
          callId="call-reopen"
          online
          visible
        />,
      );
    };

    renderDraft('r1', 'old@cindy.app');
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const firstModal = document.body.querySelector('.nara-gcard-mail-modal')!;
    await act(async () => {
      firstModal.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).toBeNull();

    vi.setSystemTime(baseTime + 5_000);
    renderDraft('r2', 'fresh@cindy.app');

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const secondModal = document.body.querySelector('.nara-gcard-mail-modal')!;
    expect(secondModal.textContent).toContain('fresh@cindy.app');
    expect(secondModal.textContent).not.toContain('old@cindy.app');

    const modalSendBtn = secondModal.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;
    const modalCloseBtn = secondModal.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    await act(async () => {
      modalSendBtn.click();
      await Promise.resolve();
      modalCloseBtn.click();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).not.toBeNull();

    await act(async () => {
      releaseOpenLease();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatchedActions).toContain(`mail:send:${MAIL_KEY}`);
    expect(document.body.querySelector('.nara-gcard-mail-modal')).toBeNull();
    releaseSecondGet?.(null);
  });

  it('does not trigger unbounded follow-mail retries when the initial modal read fails transiently', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    const getSpy = vi
      .spyOn(api, 'remoteResourceGet')
      .mockRejectedValue(new Error('DEVICE_LINK_TIMEOUT'));
    const draft = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Retry Guard' },
        { name: 'body', label: 'Body', value: 'Body' },
      ],
    });
    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'r1',
          changeAction: `mail:change:${MAIL_KEY}`,
          form: draft.fields,
          mail: draft,
          items: [],
        }}
        deviceId="dev-retry"
        sessionId="sess-retry"
        callId="call-retry"
        online
        visible
      />,
    );

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it('aborts mail submission if another device updates recipients while the lease is opening', async () => {
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    let releaseOpenLease!: () => void;
    const dispatchedActions: Array<{ actionId: string; input: Record<string, unknown> }> = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') {
          await new Promise<void>((resolve) => {
            releaseOpenLease = resolve;
          });
          return { effects: [], result: { pageId: 'p-lease-race' } };
        }
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      dispatchedActions.push({
        actionId: req.actionId,
        input: (req.input ?? {}) as Record<string, unknown>,
      });
      return { effects: [] };
    });

    const onToast = vi.fn();
    const renderDraft = (revision: string, toValue: string) => {
      const draft = makeMailCard({
        fields: [
          { name: 'to', label: 'To', value: toValue, kind: 'recipients' },
          { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
          { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
          { name: 'subject', label: 'Subject', value: 'Launch Note' },
          { name: 'body', label: 'Body', value: 'Hello' },
        ],
      });
      mount(
        <PluginCardActions
          data={{
            pluginId: 'mail',
            revision,
            changeAction: `mail:change:${MAIL_KEY}`,
            form: draft.fields,
            mail: draft,
            items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
          }}
          deviceId="dev-lease-race"
          sessionId="sess-lease-race"
          callId="call-lease-race"
          online
          visible
          onToast={onToast}
        />,
      );
    };

    renderDraft('r1', 'alice@cindy.app');
    const sendBtn = container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    renderDraft('r2', 'bob@cindy.app');

    await act(async () => {
      releaseOpenLease();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dispatchedActions).toEqual([]);
    expect(onToast).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('bob@cindy.app');
  });

  it('shares the mail action lock across inline and enlarged views and blocks expand while sending', async () => {
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    let releaseInvoke!: () => void;
    let sendCount = 0;
    const draft = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Lock Test' },
        { name: 'body', label: 'Body', value: 'Body' },
      ],
    });
    vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-lock', 'call-lock']),
      },
      revision: 'r2',
      display: { title: 'Draft' },
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'mail',
            revision: 'r2',
            changeAction: `mail:change:${MAIL_KEY}`,
            form: draft.fields,
            mail: draft,
            items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
          },
        },
      ],
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-lock' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      if (req.actionId === `mail:send:${MAIL_KEY}`) {
        sendCount += 1;
        await new Promise<void>((resolve) => {
          releaseInvoke = resolve;
        });
      }
      return { effects: [] };
    });

    const renderDraft = (revision: string) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'mail',
            revision,
            changeAction: `mail:change:${MAIL_KEY}`,
            form: draft.fields,
            mail: draft,
            items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
          }}
          deviceId="dev-lock"
          sessionId="sess-lock"
          callId="call-lock"
          online
          visible
        />,
      );

    renderDraft('r1');
    const inlineSend = () => container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;
    const expandBtn = () => container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!;

    await act(async () => {
      inlineSend().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(expandBtn().disabled).toBe(true);
    act(() => {
      expandBtn().click();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).toBeNull();

    await act(async () => {
      releaseInvoke();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    renderDraft('r2');
    expect(expandBtn().disabled).toBe(false);

    await act(async () => {
      expandBtn().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const modal = document.body.querySelector('.nara-gcard-mail-modal')!;
    expect(modal).not.toBeNull();
    const modalSend = modal.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;
    const inlineSubject = container!.querySelector<HTMLInputElement>('input[aria-label="Subject"]')!;

    await act(async () => {
      modalSend.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(inlineSend().disabled).toBe(true);
    expect(inlineSubject.disabled).toBe(true);
    expect(sendCount).toBe(2);

    await act(async () => {
      inlineSend().click();
      await Promise.resolve();
    });
    expect(sendCount).toBe(2);

    await act(async () => {
      releaseInvoke();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(inlineSend().disabled).toBe(true);
    renderDraft('r3');
    expect(inlineSend().disabled).toBe(false);
  });

  it('surfaces recipient overflow before allowing send and reflects pending/failed saves in mail status', async () => {
    vi.useFakeTimers();
    let releaseChange!: () => void;
    let failChange = false;
    const dispatchedActions: string[] = [];
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-status' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      dispatchedActions.push(req.actionId);
      if (req.actionId === `mail:change:${MAIL_KEY}`) {
        await new Promise<void>((resolve) => {
          releaseChange = resolve;
        });
        if (failChange) throw new Error('network error');
      }
      return { effects: [] };
    });

    const longExisting = Array.from(
      { length: 250 },
      (_, idx) => `member${idx}@very-long-recipient-domain-example.com`,
    ).join(', ');
    const draft = makeMailCard({
      state: 'draft',
      status: 'Saved',
      fields: [
        { name: 'to', label: 'To', value: longExisting, kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Status Test' },
        { name: 'body', label: 'Body', value: 'Body' },
      ],
    });
    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'r1',
          changeAction: `mail:change:${MAIL_KEY}`,
          form: draft.fields,
          mail: draft,
          items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
        }}
        deviceId="dev-status"
        sessionId="sess-status"
        callId="call-status"
        online
        visible
      />,
    );

    const pill = () => container!.querySelector('.nara-gcard-mail-state-pill')!;
    expect(pill().textContent).toContain('Saved');

    const subjectInput = container!.querySelector<HTMLInputElement>('input[aria-label="Subject"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(subjectInput, 'Status Test Updated');
      subjectInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(pill().textContent).toContain('Saving…');
    expect(pill().querySelector('.nara-gcard-breathe-dot')).not.toBeNull();
    expect(pill().textContent).not.toContain('Saved');

    failChange = true;
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      releaseChange();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pill().textContent).toContain('Couldn’t save changes');
    expect(pill().className).toContain('is-tone-bad');
    expect(pill().textContent).not.toContain('Saved');
    expect(container!.querySelector('.nara-gcard-pending-bar')).toBeNull();

    failChange = false;
    act(() => {
      setter.call(subjectInput, 'Status Test Fixed');
      subjectInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(pill().textContent).toContain('Saving…');
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      releaseChange();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pill().textContent).toContain('Saved');

    const expandRcpt = container!.querySelector<HTMLButtonElement>('button.nara-gcard-rcpt-toggle')!;
    act(() => {
      expandRcpt.click();
    });
    const toInput = container!.querySelector<HTMLInputElement>('input[aria-label="To"]')!;
    const sendBtn = () => container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;
    const extraAddresses = Array.from(
      { length: 200 },
      (_, idx) => `extra${idx}@very-long-recipient-domain-example.com`,
    ).join('\n');
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: { getData: () => extraAddresses },
    });
    act(() => {
      toInput.dispatchEvent(pasteEvent);
    });
    expect(container!.textContent).toContain('Recipient list exceeds limit');
    expect(toInput.value).toContain('extra0@very-long-recipient-domain-example.com');
    expect(sendBtn().disabled).toBe(true);
    const expandBtn = container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!;
    expect(expandBtn.disabled).toBe(true);
    act(() => {
      expandBtn.click();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).toBeNull();

    dispatchedActions.length = 0;
    await act(async () => {
      sendBtn().click();
      await Promise.resolve();
    });
    expect(dispatchedActions).toEqual([]);

    act(() => {
      setter.call(toInput, '');
      toInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container!.textContent).not.toContain('Recipient list exceeds limit');
    expect(sendBtn().disabled).toBe(false);
    expect(expandBtn.disabled).toBe(false);

    let resolveSlowModalRead!: (val: unknown) => void;
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSlowModalRead = resolve;
        }),
    );

    const makeRecipientDraft = (toValue: string) =>
      makeMailCard({
        state: 'draft',
        fields: [
          { name: 'to', label: 'To', value: toValue, kind: 'recipients' },
          { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
          { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
          { name: 'subject', label: 'Subject', value: 'Freshness' },
          { name: 'body', label: 'Body', value: 'Body' },
        ],
      });
    const renderSameCallDraft = (revision: string, toValue: string) => {
      const nextDraft = makeRecipientDraft(toValue);
      mount(
        <PluginCardActions
          data={{
            pluginId: 'mail',
            revision,
            changeAction: `mail:change:${MAIL_KEY}`,
            form: nextDraft.fields,
            mail: nextDraft,
            items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
          }}
          deviceId="dev-order"
          sessionId="sess-order"
          callId="call-order"
          online
          visible
        />,
      );
    };

    renderSameCallDraft('r1', 'stale@cindy.app');
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    renderSameCallDraft('r2', 'fresh@cindy.app');

    const staleDraft = makeRecipientDraft('stale@cindy.app');
    await act(async () => {
      resolveSlowModalRead({
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-order', 'call-order']),
        },
        revision: 'r1',
        display: { title: 'Draft' },
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'mail',
              revision: 'r1',
              changeAction: `mail:change:${MAIL_KEY}`,
              form: staleDraft.fields,
              mail: staleDraft,
              items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
            },
          },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const openModal = document.body.querySelector('.nara-gcard-mail-modal')!;
    expect(openModal.textContent).toContain('fresh@cindy.app');
    expect(openModal.textContent).not.toContain('stale@cindy.app');
    expect(container!.textContent).toContain('fresh@cindy.app');
    expect(container!.textContent).not.toContain('stale@cindy.app');
  });

  it('commits valid pending recipient drafts on modal Escape, blocks close on invalid draft, and bridges Escape/Tab from mail iframe', async () => {
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    const changePayloads: Array<Record<string, string>> = [];
    const sendPayloads: Array<Record<string, string>> = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-kbd' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      if (req.actionId === `mail:change:${MAIL_KEY}`) {
        changePayloads.push(
          ((req.input as { formValues?: Record<string, string> })?.formValues ?? {}) as Record<
            string,
            string
          >,
        );
      }
      if (req.actionId === `mail:send:${MAIL_KEY}`) {
        sendPayloads.push(
          ((req.input as { formValues?: Record<string, string> })?.formValues ?? {}) as Record<
            string,
            string
          >,
        );
      }
      return { effects: [] };
    });

    const draft = makeMailCard({
      state: 'draft',
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Keyboard Bridge' },
        { name: 'body', label: 'Body', value: 'Hello', kind: 'hidden' },
        { name: 'bodyHtml', label: 'Body', value: '<p>Hello</p>', kind: 'mail-html' },
      ],
    });
    vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-kbd', 'call-kbd']),
      },
      revision: 'r1',
      display: { title: 'Draft' },
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'mail',
            revision: 'r1',
            changeAction: `mail:change:${MAIL_KEY}`,
            form: draft.fields,
            mail: draft,
            items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
          },
        },
      ],
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'r1',
          changeAction: `mail:change:${MAIL_KEY}`,
          form: draft.fields,
          mail: draft,
          items: [{ id: `mail:send:${MAIL_KEY}`, label: 'Send', primary: true, submit: true, disabled: false }],
        }}
        deviceId="dev-kbd"
        sessionId="sess-kbd"
        callId="call-kbd"
        online
        visible
      />,
    );

    const openModal = async () => {
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      return document.body.querySelector<HTMLElement>('.nara-gcard-mail-modal')!;
    };

    const modal1 = await openModal();
    act(() => {
      modal1.querySelector<HTMLButtonElement>('button.nara-gcard-rcpt-toggle')!.click();
    });
    const toInput1 = modal1.querySelector<HTMLInputElement>('input[aria-label="To"]')!;
    const closeBtn1 = modal1.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      toInput1.focus();
      setter.call(toInput1, 'not-an-email');
      toInput1.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const closeMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      closeBtn1.dispatchEvent(closeMouseDown);
      closeBtn1.focus();
      closeBtn1.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(closeMouseDown.defaultPrevented).toBe(true);
    expect(document.body.querySelector('.nara-gcard-mail-modal')).not.toBeNull();
    expect(modal1.textContent).toContain('Invalid email address');
    expect(toInput1.value).toBe('not-an-email');
    expect(changePayloads.some((p) => p.to?.includes('not-an-email'))).toBe(false);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).not.toBeNull();
    expect(modal1.textContent).toContain('Invalid email address');
    expect(toInput1.value).toBe('not-an-email');

    act(() => {
      setter.call(toInput1, 'new@cindy.app');
      toInput1.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      closeBtn1.focus();
      closeBtn1.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).toBeNull();
    expect(changePayloads.some((p) => p.to?.includes('new@cindy.app'))).toBe(true);
    expect(container!.textContent).toContain('new@cindy.app');

    const modal2 = await openModal();
    const iframe = modal2.querySelector<HTMLIFrameElement>('iframe.nara-gcard-mail-iframe')!;
    expect(iframe).not.toBeNull();
    act(() => {
      iframe.dispatchEvent(new Event('load'));
    });
    const iframeDoc = iframe.contentDocument!;
    expect(iframeDoc).not.toBeNull();

    const emptyTabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => {
      iframeDoc.dispatchEvent(emptyTabEv);
    });
    expect(emptyTabEv.defaultPrevented).toBe(true);
    expect(modal2.contains(document.activeElement)).toBe(true);

    iframeDoc.body.innerHTML =
      '<p>Read <a href="https://example.com/1">First</a> and <a href="https://example.com/2">Second</a></p>';
    const [link1, link2] = Array.from(iframeDoc.querySelectorAll<HTMLAnchorElement>('a'));
    expect(link1).toBeDefined();
    expect(link2).toBeDefined();

    iframeDoc.body.focus();
    const bodyTabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => {
      iframeDoc.dispatchEvent(bodyTabEv);
    });
    expect(bodyTabEv.defaultPrevented).toBe(false);

    link1!.focus();
    const firstLinkTabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => {
      iframeDoc.dispatchEvent(firstLinkTabEv);
    });
    expect(firstLinkTabEv.defaultPrevented).toBe(false);

    const firstLinkShiftTabEv = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      iframeDoc.dispatchEvent(firstLinkShiftTabEv);
    });
    expect(firstLinkShiftTabEv.defaultPrevented).toBe(true);
    expect(modal2.contains(document.activeElement)).toBe(true);

    link2!.focus();
    const lastLinkTabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => {
      iframeDoc.dispatchEvent(lastLinkTabEv);
    });
    expect(lastLinkTabEv.defaultPrevented).toBe(true);
    expect(modal2.contains(document.activeElement)).toBe(true);

    const escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      iframeDoc.dispatchEvent(escEv);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(escEv.defaultPrevented).toBe(true);
    expect(document.body.querySelector('.nara-gcard-mail-modal')).toBeNull();

    const modal3 = await openModal();
    act(() => {
      modal3.querySelector<HTMLButtonElement>('button.nara-gcard-rcpt-toggle')!.click();
    });
    const toInput3 = modal3.querySelector<HTMLInputElement>('input[aria-label="To"]')!;
    const ccInput3 = modal3.querySelector<HTMLInputElement>('input[aria-label="Cc"]')!;
    const closeBtn3 = modal3.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    const sendBtn3 = modal3.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;

    act(() => {
      toInput3.focus();
      setter.call(toInput3, `${'a'.repeat(GHOST_CARD_FORM_MAX_VALUE - 5)}@b.co`);
      toInput3.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      ccInput3.focus();
      setter.call(ccInput3, 'bad-cc');
      ccInput3.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.nara-gcard-mail-modal')).not.toBeNull();
    expect(ccInput3.value).toBe('bad-cc');
    expect(changePayloads.some((p) => p.cc?.includes('bad-cc'))).toBe(false);

    act(() => {
      setter.call(ccInput3, '');
      ccInput3.dispatchEvent(new Event('input', { bubbles: true }));
      toInput3.focus();
      setter.call(toInput3, 'bad-on-send');
      toInput3.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      sendBtn3.dispatchEvent(sendMouseDown);
      sendBtn3.focus();
      sendBtn3.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sendMouseDown.defaultPrevented).toBe(true);
    expect(sendPayloads.length).toBe(0);
    expect(changePayloads.some((p) => p.to?.includes('bad-on-send'))).toBe(false);
    expect(toInput3.value).toBe('bad-on-send');

    act(() => {
      setter.call(toInput3, 'via-close@cindy.app');
      toInput3.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      toInput3.focus();
      closeBtn3.focus();
    });
    await act(async () => {
      sendBtn3.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sendPayloads.some((p) => p.to?.includes('via-close@cindy.app'))).toBe(true);
  });

  it('blocks falling back to an obsolete inline mail draft while a vanished replacement retries', async () => {
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceInvoke').mockResolvedValue({ effects: [] });

    const makeCard = (
      callId: string,
      subject: string,
      supersededBy?: string,
    ) => {
      const mail = makeMailCard({
        supersededBy,
        fields: [
          { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
          { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
          { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
          { name: 'subject', label: 'Subject', value: subject },
          { name: 'body', label: 'Body', value: subject },
        ],
      });
      return {
        ref: {
          collectionId: 'plugin-results' as const,
          kind: 'card' as const,
          id: JSON.stringify(['sess-fb-modal', callId]),
        },
        revision: `rev-${callId}`,
        display: { title: subject },
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'mail',
              revision: `rev-${callId}`,
              changeAction: `mail:change:${MAIL_KEY}`,
              form: mail.fields,
              mail,
              items: [
                {
                  id: `mail:send:${MAIL_KEY}`,
                  label: 'Send',
                  primary: true,
                  submit: true,
                  disabled: false,
                },
              ],
            },
          },
        ],
      };
    };

    let phase: 'b-live' | 'b-gone-a-timeout' | 'c-live' = 'b-live';
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      if (callId === 'call-a') {
        if (phase === 'b-live') return makeCard('call-a', 'Old A', 'call-b');
        if (phase === 'b-gone-a-timeout') throw new Error('DEVICE_LINK_TIMEOUT');
        return makeCard('call-a', 'Old A', 'call-c');
      }
      if (callId === 'call-b') {
        if (phase === 'b-live') return makeCard('call-b', 'Draft B');
        throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      }
      if (callId === 'call-c') {
        return makeCard('call-c', 'Draft C');
      }
      return null;
    });

    const staleInlineA = makeMailCard({
      fields: [
        { name: 'to', label: 'To', value: 'eng@cindy.app', kind: 'recipients' },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' },
        { name: 'subject', label: 'Subject', value: 'Obsolete Editable A' },
        { name: 'body', label: 'Body', value: 'Obsolete Editable A' },
      ],
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'rev-a-stale',
          changeAction: `mail:change:${MAIL_KEY}`,
          form: staleInlineA.fields,
          mail: staleInlineA,
          items: [
            {
              id: `mail:send:${MAIL_KEY}`,
              label: 'Send',
              primary: true,
              submit: true,
              disabled: false,
            },
          ],
        }}
        deviceId="dev-fb-modal"
        sessionId="sess-fb-modal"
        callId="call-a"
        online
        visible
      />,
    );

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button[aria-label="Expand"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const modal = () => document.body.querySelector<HTMLElement>('.nara-gcard-mail-modal')!;
    expect(modal().querySelector<HTMLInputElement>('input[aria-label="Subject"]')?.value).toBe(
      'Draft B',
    );

    phase = 'b-gone-a-timeout';
    await act(async () => {
      await ghostCardStore.fetchResource(
        {
          accountScope: 'default',
          deviceId: 'dev-fb-modal',
          sessionId: 'sess-fb-modal',
          resourceId: 'call-a',
          collectionId: 'plugin-results',
          kind: 'card',
          followMailReplacement: true,
        },
        { force: true },
      );
      await Promise.resolve();
    });
    expect(modal().querySelector('input[aria-label="Subject"]')).toBeNull();
    expect(modal().querySelector('button.nara-gcard-btn.is-primary')).toBeNull();
    expect(modal().textContent).not.toContain('Obsolete Editable A');

    phase = 'c-live';
    await act(async () => {
      await ghostCardStore.fetchResource(
        {
          accountScope: 'default',
          deviceId: 'dev-fb-modal',
          sessionId: 'sess-fb-modal',
          resourceId: 'call-a',
          collectionId: 'plugin-results',
          kind: 'card',
          followMailReplacement: true,
        },
        { force: true },
      );
      await Promise.resolve();
    });
    expect(modal().querySelector<HTMLInputElement>('input[aria-label="Subject"]')?.value).toBe(
      'Draft C',
    );
  });

  it('recovers broken presigned attachment thumbnails in GhostCardForm with bounded retries and focus/online recovery', async () => {
    vi.useFakeTimers();
    const previewUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    let attempt = 0;
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async () => {
      attempt += 1;
      return {
        url: `https://cdn.example/mail-thumb-${attempt}.png`,
        mimeType: 'image/png',
        size: 512,
      };
    });

    const fields = [
      {
        name: 'attachments',
        label: 'Attachments',
        value: '',
        kind: 'mail-attachments' as const,
      },
    ];
    const values = {
      attachments: JSON.stringify([
        {
          key: 'att-1',
          filename: 'chart.png',
          previewUrl,
          mimeType: 'image/png',
          bytes: 512,
        },
      ]),
    };

    mount(
      <GhostCardForm
        fields={fields}
        values={values}
        disabled={false}
        deviceId="dev-thumb"
        online={true}
        visible={true}
        onChangeField={vi.fn()}
        onChangeValues={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(container!.querySelector('img.nara-gcard-attach-thumb')?.getAttribute('src')).toBe(
      'https://cdn.example/mail-thumb-1.png',
    );

    await act(async () => {
      container!.querySelector('img.nara-gcard-attach-thumb')!.dispatchEvent(new Event('error'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    for (const [expectedCount, delayMs] of [
      [3, 2_000],
      [4, 4_000],
      [5, 8_000],
    ] as const) {
      await act(async () => {
        container!.querySelector('img.nara-gcard-attach-thumb')!.dispatchEvent(new Event('error'));
      });
      expect(container!.querySelector('img.nara-gcard-attach-thumb')).toBeNull();
      expect(container!.querySelector('.nara-gcard-attach-glyph')).not.toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delayMs);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(expectedCount);
    }

    await act(async () => {
      container!.querySelector('img.nara-gcard-attach-thumb')!.dispatchEvent(new Event('error'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(container!.querySelector('.nara-gcard-attach-glyph')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(6);
    expect(container!.querySelector('img.nara-gcard-attach-thumb')?.getAttribute('src')).toBe(
      'https://cdn.example/mail-thumb-6.png',
    );
  });
});

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_COLLECTION } from '@cindy/device-link';
import {
  GHOST_CARD_FORM_MAX_VALUE,
  pendingGhostCardFormDelivery,
  releaseGhostCardFormDelivery,
  trackGhostCardFormDelivery,
  type GhostCardFormField,
} from '@cindy/maker-shared/ghost-card-form';
import { api } from '../../api';
import { sendMessage, abortThread } from '../../net/runtime/threadInput';
import type { BrowserRuntimeContext } from '../../net/runtime/context';
import { ghostCardStore } from '../../ghostCards/useGhostCard';
import { I18nProvider } from '../../i18n';
import { GhostCardForm } from './GhostCardForm';
import { GhostCardRecipients, isValidRecipientAddress } from './GhostCardRecipients';
import { GhostToolCard } from './GhostToolCard';
import { PluginCardActions } from './PluginCardActions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, nextValue);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('GhostCardRecipients', () => {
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

  it('validates recipient addresses in bare and display-name formats', () => {
    expect(isValidRecipientAddress('alice@cindy.app')).toBe(true);
    expect(isValidRecipientAddress('Alice Lin <alice@cindy.app>')).toBe(true);
    expect(isValidRecipientAddress('not-an-email')).toBe(false);
    expect(isValidRecipientAddress('bad@localhost')).toBe(false);
  });

  it('tokenizes on Enter, comma, blur, and paste, removes chips, and handles Backspace deletion', () => {
    let value = 'alice@cindy.app';
    const onChange = vi.fn((_name: string, next: string) => {
      value = next;
    });

    const render = () =>
      mount(
        <GhostCardRecipients
          fields={[{ name: 'to', label: 'To', value, kind: 'recipients' }]}
          disabled={false}
          defaultExpanded
          onChange={onChange}
        />,
      );

    render();
    const input = () => container!.querySelector('input.nara-gcard-rcpt-input') as HTMLInputElement;

    act(() => {
      setInputValue(input(), 'bob@cindy.app');
    });
    act(() => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith('to', 'alice@cindy.app, bob@cindy.app');
    render();

    act(() => {
      setInputValue(input(), 'carol@cindy.app,');
    });
    expect(onChange).toHaveBeenLastCalledWith(
      'to',
      'alice@cindy.app, bob@cindy.app, carol@cindy.app',
    );
    render();

    act(() => {
      input().focus();
      setInputValue(input(), 'invalid-addr');
    });
    act(() => {
      input().blur();
    });
    expect(onChange).toHaveBeenLastCalledWith(
      'to',
      'alice@cindy.app, bob@cindy.app, carol@cindy.app, invalid-addr',
    );
    render();
    expect(container!.querySelector('.nara-gcard-rcpt-error')?.textContent).toContain(
      'Invalid email address',
    );

    const removeButtons = container!.querySelectorAll<HTMLButtonElement>(
      'button.nara-gcard-rcpt-chip-remove',
    );
    expect(removeButtons.length).toBe(4);
    act(() => {
      removeButtons[3]!.click();
    });
    expect(onChange).toHaveBeenLastCalledWith(
      'to',
      'alice@cindy.app, bob@cindy.app, carol@cindy.app',
    );
    render();

    act(() => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith('to', 'alice@cindy.app, bob@cindy.app');
    render();

    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { getData: (type: string) => string };
    };
    pasteEvent.clipboardData = {
      getData: () => 'dan@cindy.app\neve@cindy.app',
    };
    act(() => {
      input().dispatchEvent(pasteEvent);
    });
    expect(onChange).toHaveBeenLastCalledWith(
      'to',
      'alice@cindy.app, bob@cindy.app, dan@cindy.app, eve@cindy.app',
    );
  });

  it('enforces GHOST_CARD_FORM_MAX_VALUE when adding recipients', () => {
    const longExisting = `${'a'.repeat(GHOST_CARD_FORM_MAX_VALUE - 10)}@b.co`;
    const onChange = vi.fn();
    mount(
      <GhostCardRecipients
        fields={[{ name: 'to', label: 'To', value: longExisting, kind: 'recipients' }]}
        disabled={false}
        defaultExpanded
        onChange={onChange}
      />,
    );
    const input = container!.querySelector('input.nara-gcard-rcpt-input') as HTMLInputElement;
    act(() => {
      setInputValue(input, 'extra-person@example.com');
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('preserves commas inside quoted display names and comments until a top-level delimiter or Enter', () => {
    let value = '';
    const onChange = vi.fn((_name: string, next: string) => {
      value = next;
    });
    const render = () =>
      mount(
        <GhostCardRecipients
          fields={[{ name: 'to', label: 'To', value, kind: 'recipients' }]}
          disabled={false}
          defaultExpanded
          onChange={onChange}
        />,
      );
    render();
    const input = () => container!.querySelector('input.nara-gcard-rcpt-input') as HTMLInputElement;

    act(() => {
      setInputValue(input(), '"Doe');
    });
    const commaKeyEvent = new KeyboardEvent('keydown', { key: ',', bubbles: true, cancelable: true });
    act(() => {
      input().dispatchEvent(commaKeyEvent);
    });
    expect(commaKeyEvent.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      setInputValue(input(), '"Doe, Jane" <jane@example.com>');
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(input().value).toBe('"Doe, Jane" <jane@example.com>');

    const topComma = new KeyboardEvent('keydown', { key: ',', bubbles: true, cancelable: true });
    act(() => {
      input().dispatchEvent(topComma);
    });
    expect(topComma.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith('to', '"Doe, Jane" <jane@example.com>');
    render();
    expect(container!.querySelector('.nara-gcard-rcpt-error')).toBeNull();
    expect(container!.querySelector('.nara-gcard-rcpt-chip-label')?.textContent).toBe('Doe, Jane');
    expect(container!.querySelector('.nara-gcard-rcpt-chip-addr')?.textContent).toBe(
      'jane@example.com',
    );

    act(() => {
      setInputValue(input(), 'ops@example.com (EMEA, APAC)');
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    act(() => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith(
      'to',
      '"Doe, Jane" <jane@example.com>, ops@example.com (EMEA, APAC)',
    );
    render();

    act(() => {
      setInputValue(input(), 'alice');
    });
    input().setSelectionRange(0, 5);
    const replacePaste = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { getData: (type: string) => string };
    };
    replacePaste.clipboardData = {
      getData: () => 'bob@example.com, carol@example.com',
    };
    act(() => {
      input().dispatchEvent(replacePaste);
    });
    expect(onChange).toHaveBeenLastCalledWith(
      'to',
      '"Doe, Jane" <jane@example.com>, ops@example.com (EMEA, APAC), bob@example.com, carol@example.com',
    );
  });
});

describe('GhostCardForm & PluginCardActions form lifecycle', () => {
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
    ghostCardStore.clearAll();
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

  it('renders text, textarea, collapsed details, hidden fields, and mail-attachments with remove and inline insert', () => {
    const imgUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const attachments = JSON.stringify([
      {
        key: 'att-1',
        filename: 'report.pdf',
        bytes: 4096,
        mimeType: 'application/pdf',
      },
      {
        key: 'att-2',
        filename: 'chart.png',
        bytes: 2048,
        mimeType: 'image/png',
        previewUrl: imgUrl,
      },
    ]);
    const fields: GhostCardFormField[] = [
      { name: 'title', label: 'Title', value: 'Release', row: 'meta' },
      { name: 'notes', label: 'Notes', value: 'Initial note', multiline: true },
      { name: 'advanced', label: 'Advanced', value: 'Rollback', collapsed: true },
      { name: 'secret', label: 'Secret', value: 'hidden-val', kind: 'hidden' },
      { name: 'bodyHtml', label: 'Body', value: '<p>Hello</p>', kind: 'mail-html' },
      { name: 'attachmentItems', label: 'Attachments', value: attachments, kind: 'mail-attachments' },
    ];
    let values = Object.fromEntries(fields.map((f) => [f.name, f.value]));
    const onChangeField = vi.fn((name: string, next: string) => {
      values = { ...values, [name]: next };
    });
    const onChangeValues = vi.fn((next: Record<string, string>) => {
      values = next;
    });

    vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValue(new Error('offline'));

    mount(
      <GhostCardForm
        fields={fields}
        values={values}
        disabled={false}
        deviceId="dev-1"
        online={false}
        onChangeField={onChangeField}
        onChangeValues={onChangeValues}
      />,
    );

    expect(container!.querySelector('input[aria-label="Title"]')).not.toBeNull();
    expect(container!.querySelector('textarea[aria-label="Notes"]')).not.toBeNull();
    const visibleLabels = [...container!.querySelectorAll('.nara-gcard-form-label')].map((el) =>
      el.textContent?.trim(),
    );
    expect(visibleLabels).toContain('Notes');
    expect(container!.querySelector('details.nara-gcard-form-details summary')?.textContent).toBe(
      'Advanced',
    );
    expect(container!.textContent).not.toContain('hidden-val');
    expect(container!.textContent).toContain('report.pdf');
    expect(container!.textContent).toContain('chart.png');

    const insertBtn = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Insert inline"]',
    );
    expect(insertBtn).not.toBeNull();
    act(() => {
      insertBtn!.click();
    });
    expect(onChangeValues).toHaveBeenCalledTimes(1);
    expect(values.bodyHtml).toContain('<img src="cid:');

    const removePdfBtn = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove report.pdf"]',
    );
    expect(removePdfBtn).not.toBeNull();
    act(() => {
      removePdfBtn!.click();
    });
    expect(JSON.parse(values.attachmentItems!)).toHaveLength(1);

    const plainTextFields: GhostCardFormField[] = [
      { name: 'body', label: 'Body', value: 'Plain text', multiline: true },
      { name: 'bodyHtml', label: 'Body', value: '<p>Hidden</p>', kind: 'hidden' },
      { name: 'attachmentItems', label: 'Attachments', value: attachments, kind: 'mail-attachments' },
    ];
    mount(
      <GhostCardForm
        fields={plainTextFields}
        values={Object.fromEntries(plainTextFields.map((f) => [f.name, f.value]))}
        disabled={false}
        deviceId="dev-1"
        online={false}
        onChangeField={vi.fn()}
        onChangeValues={vi.fn()}
      />,
    );
    expect(container!.querySelector('button[aria-label="Insert inline"]')).toBeNull();
  });

  it('debounces formChange with formKey, preserves local typing across host revisions, flushes before submit, and retries after reconnect', async () => {
    vi.useFakeTimers();
    const invokes: Array<{
      collectionId?: string;
      actionId: string;
      input?: Record<string, unknown>;
    }> = [];
    let failNextChange = false;
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      const collectionId = req.resourceRef?.collectionId ?? req.collectionId;
      if (collectionId === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') {
          return { effects: [], result: { pageId: 'page-form-1' } };
        }
        if (req.actionId === 'poll') {
          return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        }
        return { effects: [] };
      }
      invokes.push({
        collectionId,
        actionId: req.actionId,
        input: req.input as Record<string, unknown> | undefined,
      });
      if (req.actionId === 'form:change' && failNextChange) {
        failNextChange = false;
        throw new Error('offline');
      }
      return { effects: [] };
    });

    const baseForm = [
      { name: 'version', label: 'Version', value: 'v0.20' },
      { name: 'channel', label: 'Channel', value: 'Beta' },
    ];
    const renderCard = (opts: {
      revision: string;
      form?: typeof baseForm;
      online?: boolean;
    }) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: opts.revision,
            changeAction: 'form:change',
            form: opts.form ?? baseForm,
            items: [
              { id: 'form:submit', label: 'Publish', primary: true, submit: true, disabled: false },
            ],
          }}
          deviceId="dev-1"
          sessionId="sess-form"
          callId="call-form-1"
          accountScope="u1"
          online={opts.online ?? true}
          visible
        />,
      );

    renderCard({ revision: 'r1' });

    const versionInput = () =>
      container!.querySelector('input[aria-label="Version"]') as HTMLInputElement;
    const channelInput = () =>
      container!.querySelector('input[aria-label="Channel"]') as HTMLInputElement;

    act(() => {
      setInputValue(versionInput(), 'v0.21');
    });
    expect(pendingGhostCardFormDelivery(JSON.stringify(['dev-1', 'sess-form']))).toBeDefined();

    renderCard({
      revision: 'r2',
      form: [
        { name: 'version', label: 'Version', value: 'v0.20' },
        { name: 'channel', label: 'Channel', value: 'Stable' },
      ],
    });
    expect(versionInput().value).toBe('v0.21');
    expect(channelInput().value).toBe('Stable');

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    const changeCall = invokes.find((c) => c.actionId === 'form:change');
    expect(changeCall).toBeDefined();
    expect(changeCall?.input).toMatchObject({
      formChange: true,
      formKey: 'form:change',
      formValues: { version: 'v0.21', channel: 'Stable' },
    });

    act(() => {
      setInputValue(versionInput(), 'v0.22');
    });
    const publishBtn = container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary');
    expect(publishBtn).not.toBeNull();
    await act(async () => {
      publishBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const actionOrder = invokes.map((c) => c.actionId);
    expect(actionOrder.slice(-2)).toEqual(['form:change', 'form:submit']);
    const submitCall = invokes[invokes.length - 1];
    expect(submitCall?.input).toMatchObject({
      formKey: 'form:change',
      formValues: { version: 'v0.22', channel: 'Stable' },
    });

    failNextChange = true;
    act(() => {
      setInputValue(versionInput(), 'v0.23');
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container!.textContent).toContain('Couldn’t save changes');

    renderCard({ revision: 'r3', online: false });
    await act(async () => {
      renderCard({ revision: 'r3', online: true });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const lastChange = [...invokes].reverse().find((c) => c.actionId === 'form:change');
    expect(lastChange?.input?.formValues).toMatchObject({ version: 'v0.23' });
  });

  it('enforces the 16 MB mail attachment cap and discards uploaded blobs when mail:attach invoke fails', async () => {
    const uploadSpy = vi.spyOn(api, 'uploadAttachment').mockResolvedValue({
      id: 'up-1',
      name: 'notes.txt',
      path: 'uploads/notes.txt',
      url: 'cindy-media://blobs/notes.txt',
      size: 12,
      mimeType: 'text/plain',
      sha256: 'e'.repeat(64),
      category: 'file',
    });
    const discardSpy = vi.spyOn(api, 'discardUploadedAttachment').mockResolvedValue(undefined);
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      const collectionId = req.resourceRef?.collectionId ?? req.collectionId;
      if (collectionId === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-att' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      throw new Error('host rejected attachment');
    });

    const mailKey = '11111111-2222-4333-8444-555555555555';
    const fields = [
      { name: 'to', label: 'To', value: 'a@b.co', kind: 'recipients' as const },
      { name: 'cc', label: 'Cc', value: '', kind: 'recipients' as const },
      { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' as const },
      { name: 'subject', label: 'Subject', value: 'Hi' },
      { name: 'body', label: 'Body', value: 'Body' },
      { name: 'attachmentItems', label: 'Attachments', value: '[]', kind: 'mail-attachments' as const },
    ];
    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'm-1',
          mailUpload: true,
          changeAction: `mail:change:${mailKey}`,
          form: fields,
          mail: {
            accountId: 'work',
            draftId: 'd-1',
            key: mailKey,
            from: 'me@b.co',
            fromLabel: 'From',
            sendLabel: 'Send',
            status: 'Draft',
            state: 'draft',
            attachments: [],
            fields,
          },
          items: [],
        }}
        deviceId="dev-1"
        sessionId="sess-att"
        callId="call-att"
        online
        visible
      />,
    );

    const fileInput = container!.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const oversized = new File(['x'], 'huge.bin', { type: 'application/octet-stream' });
    Object.defineProperty(oversized, 'size', { value: 17 * 1024 * 1024 });
    Object.defineProperty(fileInput, 'files', { value: [oversized], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(container!.querySelector('.nara-gcard-attach-error')?.textContent).toContain('16 MB');

    const smallFile = new File(['hello world!'], 'notes.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [smallFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith(
      'dev-1',
      smallFile,
      expect.objectContaining({ preserveOriginal: true }),
    );
    expect(discardSpy).toHaveBeenCalledWith({ path: 'uploads/notes.txt' });
    expect(container!.querySelector('.nara-gcard-attach-error')?.textContent).toContain(
      'Couldn’t attach file',
    );
  });

  it('forwards mediaContext.onPreviewFile to both card and anchored ToolMediaStrip instances in GhostToolCard', async () => {
    const cardFileUrl = 'xdt-file://open?path=%2Fworkspace%2Freport.md';
    const anchoredFileUrl = 'xdt-file://open?path=%2Fworkspace%2Fsummary.md';
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-media', 'call-media']),
      },
      revision: 'rev-m1',
      display: { title: 'Media report' },
      blocks: [
        {
          id: 'file-block',
          primitive: 'file',
          fallbackMarkdown: '',
          data: {
            url: cardFileUrl,
            filename: 'report.md',
            mimeType: 'text/markdown',
          },
        },
      ],
    });
    vi.spyOn(api, 'remoteResourceList').mockResolvedValue({
      collectionId: 'plugin-results',
      revision: '1',
      items: [],
    });

    const onPreviewFile = vi.fn();
    mount(
      <GhostToolCard
        item={{
          kind: 'ghost_card',
          id: 'gc-media',
          callId: 'call-media',
          placement: 'inline',
          turnIndex: 0,
          createdAt: 1000,
          anchoredMedia: [
            {
              kind: 'file',
              url: anchoredFileUrl,
              name: 'summary.md',
              mimeType: 'text/markdown',
            },
          ],
        }}
        executorId="dev-1"
        executorOnline
        sessionId="sess-media"
        visible
        mediaContext={{
          executorId: 'dev-1',
          executorOnline: true,
          workingDir: '/workspace',
          onPreviewFile,
        }}
        onPreviewImage={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const buttons = [
      ...container!.querySelectorAll<HTMLButtonElement>('button.nara-msg-attach-chip'),
    ];
    expect(buttons.length).toBe(2);
    act(() => {
      buttons[0]!.click();
      buttons[1]!.click();
    });
    expect(onPreviewFile).toHaveBeenCalledTimes(2);
    expect(onPreviewFile.mock.calls.map((c) => c[0]?.fileName).sort()).toEqual([
      'report.md',
      'summary.md',
    ]);
  });

  it('preserves reverted A->B->A edits across delayed host echoes, serializes Reset after formChange, and renders forms inside structured cards', async () => {
    vi.useFakeTimers();
    const invokes: Array<{ actionId: string; input?: Record<string, unknown> }> = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-rev' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      invokes.push({ actionId: req.actionId, input: req.input as Record<string, unknown> | undefined });
      return { effects: [] };
    });

    const renderForm = (revision: string, version: string, structured = false) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision,
            changeAction: 'form:change',
            ...(structured ? { structured: { status: 'running' } } : {}),
            form: [{ name: 'version', label: 'Version', value: version }],
            items: [
              { id: 'form:reset', label: 'Reset', disabled: false },
              { id: 'form:submit', label: 'Save', primary: true, submit: true, disabled: false },
            ],
          }}
          deviceId="dev-1"
          sessionId="sess-aba"
          callId="call-aba"
          online
          visible
        />,
      );

    renderForm('r1', 'A', true);
    const input = () => container!.querySelector('input[aria-label="Version"]') as HTMLInputElement;
    expect(input()).not.toBeNull();
    expect(input().value).toBe('A');

    act(() => setInputValue(input(), 'B'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => setInputValue(input(), 'A'));
    renderForm('r2', 'B', true);
    expect(input().value).toBe('A');

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokes[invokes.length - 1]?.input?.formValues).toEqual({ version: 'A' });

    act(() => setInputValue(input(), 'C'));
    const resetBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Reset',
    );
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokes.slice(-2).map((c) => c.actionId)).toEqual(['form:change', 'form:reset']);
    renderForm('r3', 'A', true);
    expect(input().value).toBe('A');
  });

  it('honors showEnlarge=false for plain-text mail bodies and gates sendMessage on pendingGhostCardFormDelivery', async () => {
    mount(
      <GhostCardForm
        fields={[{ name: 'body', label: 'Body', value: 'Plain mail body', multiline: true }]}
        values={{ body: 'Plain mail body' }}
        disabled={false}
        deviceId="dev-1"
        showEnlarge={false}
        onEnlarge={vi.fn()}
        onChangeField={vi.fn()}
        onChangeValues={vi.fn()}
      />,
    );
    expect(container!.querySelector('button[aria-label="Expand"]')).toBeNull();

    const scope = JSON.stringify(['dev-chat', 'sess-chat']);
    let resolveDelivery!: (ok: boolean) => void;
    const delivery = new Promise<boolean>((resolve) => {
      resolveDelivery = resolve;
    });
    trackGhostCardFormDelivery(scope, 'call-draft', delivery);

    const runOrProxy = vi.fn(async () => null);
    const fakeRuntime = { runOrProxy } as unknown as BrowserRuntimeContext;
    const sendPromise = sendMessage(fakeRuntime, 'dev-chat::sess-chat', 'Send it now');
    await Promise.resolve();
    expect(runOrProxy).not.toHaveBeenCalled();

    resolveDelivery(true);
    await sendPromise;
    expect(runOrProxy).toHaveBeenCalledTimes(1);

    trackGhostCardFormDelivery(scope, 'call-draft-fail', Promise.resolve(false));
    await expect(
      sendMessage(fakeRuntime, 'dev-chat::sess-chat', 'Send after failed save'),
    ).rejects.toThrow();
    expect(runOrProxy).toHaveBeenCalledTimes(1);
    releaseGhostCardFormDelivery(scope, 'call-draft-fail');
  });

  it('cancels submission if host replaces form identity during flush and refreshes non-submit revision after flush', async () => {
    vi.useFakeTimers();
    let resolveFlush!: () => void;
    const invokes: Array<{ actionId: string; input?: Record<string, unknown> }> = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-bind' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      invokes.push({ actionId: req.actionId, input: req.input as Record<string, unknown> | undefined });
      if (req.actionId === 'form:change:v1' || req.actionId === 'form:change:keep') {
        await new Promise<void>((resolve) => {
          resolveFlush = resolve;
        });
      }
      return { effects: [] };
    });

    const renderVersioned = (opts: {
      callId: string;
      revision: string;
      changeAction: string;
      value: string;
    }) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: opts.revision,
            changeAction: opts.changeAction,
            form: [{ name: 'title', label: 'Title', value: opts.value }],
            items: [
              { id: 'form:reset', label: 'Reset', disabled: false },
              { id: 'form:submit', label: 'Submit', primary: true, submit: true, disabled: false },
            ],
          }}
          deviceId="dev-1"
          sessionId="sess-bind"
          callId={opts.callId}
          online
          visible
        />,
      );

    renderVersioned({
      callId: 'call-replace',
      revision: 'r1',
      changeAction: 'form:change:v1',
      value: 'Draft A',
    });
    const titleInput = () => container!.querySelector('input[aria-label="Title"]') as HTMLInputElement;
    act(() => setInputValue(titleInput(), 'Draft A edited'));

    const submitBtn = container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    renderVersioned({
      callId: 'call-replace',
      revision: 'r2',
      changeAction: 'form:change:v2',
      value: 'Unreviewed replacement',
    });
    await act(async () => {
      resolveFlush();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokes.some((entry) => entry.actionId === 'form:submit')).toBe(false);

    invokes.length = 0;
    renderVersioned({
      callId: 'call-nonsubmit',
      revision: 'r10',
      changeAction: 'form:change:keep',
      value: 'Before',
    });
    act(() => setInputValue(titleInput(), 'Changed'));
    const resetBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Reset',
    )!;
    await act(async () => {
      resetBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    renderVersioned({
      callId: 'call-nonsubmit',
      revision: 'r11',
      changeAction: 'form:change:keep',
      value: 'Changed',
    });
    await act(async () => {
      resolveFlush();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const resetCall = invokes.find((entry) => entry.actionId === 'form:reset');
    expect(resetCall).toBeDefined();
    expect(resetCall?.input?.revision).toBe('r11');
  });

  it('preserves reverted A->B->A edits when both invokes resolve before delayed B snapshot arrives and flushes debounced edits on ordinary unmount', async () => {
    vi.useFakeTimers();
    const invokes: Array<{ actionId: string; input?: Record<string, unknown> }> = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-echo' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      invokes.push({ actionId: req.actionId, input: req.input as Record<string, unknown> | undefined });
      return { effects: [] };
    });

    const renderEchoForm = (revision: string, value: string, callId = 'call-echo') =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision,
            changeAction: 'form:change',
            form: [{ name: 'version', label: 'Version', value }],
            items: [],
          }}
          deviceId="dev-1"
          sessionId="sess-echo"
          callId={callId}
          online
          visible
        />,
      );

    renderEchoForm('r1', 'A');
    const input = () => container!.querySelector('input[aria-label="Version"]') as HTMLInputElement;

    act(() => setInputValue(input(), 'B'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => setInputValue(input(), 'A'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokes.map((c) => (c.input?.formValues as Record<string, string>)?.version)).toEqual([
      'B',
      'A',
    ]);

    renderEchoForm('r2', 'B');
    expect(input().value).toBe('A');

    renderEchoForm('r3', 'A');
    expect(input().value).toBe('A');

    renderEchoForm('r4', 'AgentUpdate');
    expect(input().value).toBe('AgentUpdate');

    invokes.length = 0;
    renderEchoForm('r1', 'Initial', 'call-unmount');
    act(() => setInputValue(input(), 'SavedBeforeNav'));

    await act(async () => {
      root!.unmount();
      root = null;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      invokes.some(
        (c) =>
          c.actionId === 'form:change' &&
          (c.input?.formValues as Record<string, string>)?.version === 'SavedBeforeNav',
      ),
    ).toBe(true);

    root = createRoot(container!);
    renderEchoForm('r1', 'Initial', 'call-unmount');
    expect(input().value).toBe('SavedBeforeNav');
  });

  it('tracks mail attachment upload and attach invocation in pendingGhostCardFormDelivery including failure', async () => {
    let resolveUpload!: (val: Awaited<ReturnType<typeof api.uploadAttachment>>) => void;
    let shouldFailAttach = false;
    vi.spyOn(api, 'uploadAttachment').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    vi.spyOn(api, 'discardUploadedAttachment').mockResolvedValue(undefined);
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-att-bar' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      if (shouldFailAttach) throw new Error('attach failed');
      return { effects: [] };
    });

    const mailKey = '22222222-2222-4333-8444-555555555555';
    const fields = [
      { name: 'to', label: 'To', value: 'a@b.co', kind: 'recipients' as const },
      { name: 'cc', label: 'Cc', value: '', kind: 'recipients' as const },
      { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' as const },
      { name: 'subject', label: 'Subject', value: 'Hi' },
      { name: 'body', label: 'Body', value: 'Body' },
      { name: 'attachmentItems', label: 'Attachments', value: '[]', kind: 'mail-attachments' as const },
    ];
    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'm-1',
          mailUpload: true,
          changeAction: `mail:change:${mailKey}`,
          form: fields,
          mail: {
            accountId: 'work',
            draftId: 'd-att',
            key: mailKey,
            from: 'me@b.co',
            fromLabel: 'From',
            sendLabel: 'Send',
            status: 'Draft',
            state: 'draft',
            attachments: [],
            fields,
          },
          items: [],
        }}
        deviceId="dev-1"
        sessionId="sess-att-barrier"
        callId="call-att-barrier"
        online
        visible
      />,
    );

    const scope = JSON.stringify(['dev-1', 'sess-att-barrier']);
    const fileInput = container!.querySelector('input[type="file"]') as HTMLInputElement;
    const f1 = new File(['abc'], 'a.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [f1], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });

    const inFlightBarrier = pendingGhostCardFormDelivery(scope);
    expect(inFlightBarrier).toBeDefined();
    let settled = false;
    void inFlightBarrier!.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    shouldFailAttach = true;
    await act(async () => {
      resolveUpload({
        id: 'up-bar',
        name: 'a.txt',
        path: 'uploads/a.txt',
        url: 'cindy-media://blobs/a.txt',
        size: 3,
        mimeType: 'text/plain',
        sha256: 'f'.repeat(64),
        category: 'file',
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(await inFlightBarrier).toBe(false);
    expect(await pendingGhostCardFormDelivery(scope)).toBe(false);

    await act(async () => {
      root!.unmount();
      root = null;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pendingGhostCardFormDelivery(scope)).toBeUndefined();
  });

  it('does not prune newly created form sessions before layout effects attach when more than 32 form cards render together', () => {
    const cards = Array.from({ length: 35 }, (_, idx) => (
      <PluginCardActions
        key={idx}
        data={{
          pluginId: 'github',
          revision: 'r1',
          changeAction: `form:change:${idx}`,
          form: [{ name: 'title', label: `Title ${idx}`, value: `Val ${idx}` }],
          items: [],
        }}
        deviceId="dev-many"
        sessionId="sess-many"
        callId={`call-many-${idx}`}
        online
        visible
      />
    ));
    mount(<div>{cards}</div>);

    const firstInput = container!.querySelector('input[aria-label="Title 0"]') as HTMLInputElement;
    expect(firstInput).not.toBeNull();
    expect(firstInput.value).toBe('Val 0');
    act(() => {
      setInputValue(firstInput, 'Edited 0');
    });
    expect(firstInput.value).toBe('Edited 0');
  });

  it('preserves Stop cancellation across pending form delivery barrier in sendMessage', async () => {
    const scope = JSON.stringify(['dev-stop', 'sess-stop']);
    let resolveDelivery!: (ok: boolean) => void;
    trackGhostCardFormDelivery(
      scope,
      'call-stop-draft',
      new Promise<boolean>((resolve) => {
        resolveDelivery = resolve;
      }),
    );

    const threadStopGeneration = new Map<string, number>();
    const runOrProxy = vi.fn(async () => null);
    const fakeRuntime = {
      threadStopGeneration,
      runOrProxy,
    } as unknown as BrowserRuntimeContext;

    const sendPromise = sendMessage(fakeRuntime, 'dev-stop::sess-stop', 'Send now');
    await Promise.resolve();
    await abortThread(fakeRuntime, 'dev-stop::sess-stop');
    resolveDelivery(true);

    await expect(sendPromise).rejects.toMatchObject({ code: 'CANCELLED_BY_STOP' });
    expect(runOrProxy).toHaveBeenCalledTimes(1);
    expect(runOrProxy).toHaveBeenCalledWith('abortThread', ['dev-stop::sess-stop'], expect.any(Function));
  });

  it('cancels mail send if host updates recipients during flush, retires deliveries when host removes form, and keeps failed edits on unrelated actions', async () => {
    vi.useFakeTimers();
    let resolveFlush!: () => void;
    let failNextChange = false;
    const invokes: Array<{ actionId: string; input?: Record<string, unknown> }> = [];
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-guard' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      invokes.push({ actionId: req.actionId, input: req.input as Record<string, unknown> | undefined });
      if (req.actionId === 'mail:change:33333333-2222-4333-8444-555555555555') {
        await new Promise<void>((resolve) => {
          resolveFlush = resolve;
        });
      }
      if (req.actionId === 'form:change' && failNextChange) {
        failNextChange = false;
        throw new Error('save failed');
      }
      return { effects: [] };
    });

    const mailKey = '33333333-2222-4333-8444-555555555555';
    const renderMail = (revision: string, toValue: string, subjectValue: string) => {
      const fields = [
        { name: 'to', label: 'To', value: toValue, kind: 'recipients' as const },
        { name: 'cc', label: 'Cc', value: '', kind: 'recipients' as const },
        { name: 'bcc', label: 'Bcc', value: '', kind: 'recipients' as const },
        { name: 'subject', label: 'Subject', value: subjectValue },
        { name: 'body', label: 'Body', value: 'Hello' },
      ];
      mount(
        <PluginCardActions
          data={{
            pluginId: 'mail',
            revision,
            changeAction: `mail:change:${mailKey}`,
            form: fields,
            mail: {
              accountId: 'work',
              draftId: 'd-guard',
              key: mailKey,
              from: 'me@cindy.app',
              fromLabel: 'From',
              sendLabel: 'Send',
              status: 'Draft',
              state: 'draft',
              attachments: [],
              fields,
            },
            items: [{ id: `mail:send:${mailKey}`, label: 'Send', primary: true, submit: true, disabled: false }],
          }}
          deviceId="dev-1"
          sessionId="sess-guard"
          callId="call-mail-guard"
          online
          visible
        />,
      );
    };

    renderMail('r1', 'alice@cindy.app', 'Hello');
    const subjectInput = () => container!.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    act(() => setInputValue(subjectInput(), 'Hello edited'));

    const sendBtn = container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    renderMail('r2', 'other-device@cindy.app', 'Hello');
    await act(async () => {
      resolveFlush();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokes.some((entry) => entry.actionId === `mail:send:${mailKey}`)).toBe(false);

    invokes.length = 0;
    const renderFormCard = (withForm: boolean, revision: string) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision,
            ...(withForm
              ? {
                  changeAction: 'form:change',
                  form: [{ name: 'title', label: 'Title', value: 'Original' }],
                }
              : {}),
            items: [
              { id: 'settings:toggle', label: 'Toggle', disabled: false },
              ...(withForm
                ? [{ id: 'form:submit', label: 'Save', primary: true, submit: true, disabled: false }]
                : []),
            ],
          }}
          deviceId="dev-1"
          sessionId="sess-remove-form"
          callId="call-remove-form"
          online
          visible
        />,
      );

    renderFormCard(true, 'f1');
    const titleInput = () => container!.querySelector('input[aria-label="Title"]') as HTMLInputElement;
    failNextChange = true;
    act(() => setInputValue(titleInput(), 'Failed edit'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    const removeScope = JSON.stringify(['dev-1', 'sess-remove-form']);
    expect(await pendingGhostCardFormDelivery(removeScope)).toBe(false);
    expect(container!.textContent).toContain('Couldn’t save changes');

    const toggleBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Toggle',
    )!;
    await act(async () => {
      toggleBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokes.some((entry) => entry.actionId === 'settings:toggle')).toBe(true);
    expect(await pendingGhostCardFormDelivery(removeScope)).toBe(false);
    expect(container!.textContent).toContain('Couldn’t save changes');
    expect(titleInput().value).toBe('Failed edit');

    invokes.length = 0;
    act(() => setInputValue(titleInput(), 'Unflushed edit'));
    renderFormCard(false, 'f2');
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(invokes.some((entry) => entry.actionId === 'form:change')).toBe(false);
    expect(pendingGhostCardFormDelivery(removeScope)).toBeUndefined();
  });

  it('preserves submitted values across unchanged pre-submit snapshots and retires failed deliveries when card becomes unavailable', async () => {
    vi.useFakeTimers();
    let failChange = false;
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceList').mockResolvedValue({
      collectionId: 'plugin-results',
      revision: '1',
      items: [],
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-sub' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      if (req.actionId === 'form:change' && failChange) {
        throw new Error('save failed');
      }
      return { effects: [] };
    });

    const renderSubForm = (revision: string, version: string, callId = 'call-sub-keep') =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision,
            changeAction: 'form:change',
            form: [{ name: 'version', label: 'Version', value: version }],
            items: [
              { id: 'form:submit', label: 'Save', primary: true, submit: true, disabled: false },
            ],
          }}
          deviceId="dev-sub"
          sessionId="sess-sub"
          callId={callId}
          online
          visible
        />,
      );

    renderSubForm('r1', 'A');
    const input = () => container!.querySelector('input[aria-label="Version"]') as HTMLInputElement;
    act(() => setInputValue(input(), 'B'));
    const saveBtn = container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(input().value).toBe('B');

    renderSubForm('r1', 'A');
    expect(input().value).toBe('B');

    renderSubForm('r2', 'B');
    expect(input().value).toBe('B');

    let cardGone = false;
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async () => {
      if (cardGone) return null;
      return {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['sess-sub', 'call-vanish']),
        },
        revision: 'r1',
        display: { title: 'Form' },
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'github',
              revision: 'r1',
              changeAction: 'form:change',
              form: [{ name: 'version', label: 'Version', value: 'V1' }],
              items: [],
            },
          },
        ],
      };
    });

    mount(
      <GhostToolCard
        item={{
          kind: 'ghost_card',
          id: 'gc-vanish',
          callId: 'call-vanish',
          placement: 'inline',
          turnIndex: 0,
          createdAt: 1000,
        }}
        executorId="dev-sub"
        executorOnline
        sessionId="sess-sub"
        visible
        mediaContext={{ executorId: 'dev-sub', executorOnline: true }}
        onPreviewImage={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    failChange = true;
    const vanishInput = container!.querySelector('input[aria-label="Version"]') as HTMLInputElement;
    expect(vanishInput).not.toBeNull();
    act(() => setInputValue(vanishInput, 'V2-failed'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    const scope = JSON.stringify(['dev-sub', 'sess-sub']);
    expect(await pendingGhostCardFormDelivery(scope)).toBe(false);

    cardGone = true;
    await act(async () => {
      await ghostCardStore.fetchResource(
        {
          accountScope: 'default',
          deviceId: 'dev-sub',
          sessionId: 'sess-sub',
          resourceId: 'call-vanish',
          collectionId: 'plugin-results',
          kind: 'card',
        },
        { force: true },
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pendingGhostCardFormDelivery(scope)).toBeUndefined();
  });

  it('preserves earlier outstanding echoes across save and retries unconfirmed edits on online remount', async () => {
    vi.useFakeTimers();
    let failChange = false;
    const changePayloads: Array<Record<string, string>> = [];
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-echo' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      if (req.actionId === 'form:change') {
        if (failChange) throw new Error('offline failure');
        changePayloads.push(
          ((req.input as { formValues?: Record<string, string> })?.formValues ?? {}) as Record<
            string,
            string
          >,
        );
      }
      return { effects: [] };
    });

    const renderForm = (revision: string, value: string, callId: string, online = true) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision,
            changeAction: 'form:change',
            form: [{ name: 'title', label: 'Title', value }],
            items: [{ id: 'form:submit', label: 'Save', primary: true, submit: true, disabled: false }],
          }}
          deviceId="dev-echo"
          sessionId="sess-echo"
          callId={callId}
          online={online}
          visible
        />,
      );

    renderForm('r1', 'A', 'call-echo-chain');
    const titleInput = () => container!.querySelector('input[aria-label="Title"]') as HTMLInputElement;
    act(() => setInputValue(titleInput(), 'B'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => setInputValue(titleInput(), 'C'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(titleInput().value).toBe('C');

    renderForm('r2', 'B', 'call-echo-chain');
    expect(titleInput().value).toBe('C');

    renderForm('r3', 'C', 'call-echo-chain');
    expect(titleInput().value).toBe('C');

    renderForm('r4', 'A', 'call-echo-chain');
    expect(titleInput().value).toBe('A');

    renderForm('r1', 'A', 'call-echo-revert');
    act(() => setInputValue(titleInput(), 'B'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => setInputValue(titleInput(), 'A'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('button.nara-gcard-btn.is-primary')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    renderForm('r2', 'B', 'call-echo-revert');
    expect(titleInput().value).toBe('A');

    changePayloads.length = 0;
    failChange = true;
    renderForm('r1', 'Init', 'call-remount-retry', true);
    act(() => setInputValue(titleInput(), 'Pending Offline'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const echoScope = JSON.stringify(['dev-echo', 'sess-echo']);
    expect(await pendingGhostCardFormDelivery(echoScope)).toBe(false);

    renderForm('r1', 'Init', 'call-remount-retry', false);
    act(() => {
      root?.unmount();
      root = null;
    });
    container?.remove();
    container = null;

    failChange = false;
    renderForm('r1', 'Init', 'call-remount-retry', true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(changePayloads).toEqual([{ title: 'Pending Offline' }]);
    expect(pendingGhostCardFormDelivery(echoScope)).toBeUndefined();

    changePayloads.length = 0;
    failChange = true;
    mount(
      <>
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'r1',
            changeAction: 'form:change',
            form: [{ name: 'title', label: 'Title', value: 'Dual' }],
            items: [],
          }}
          deviceId="dev-echo"
          sessionId="sess-echo"
          callId="call-dual-retry"
          online={false}
          visible
        />
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'r1',
            changeAction: 'form:change',
            form: [{ name: 'title', label: 'Title', value: 'Dual' }],
            items: [],
          }}
          deviceId="dev-echo"
          sessionId="sess-echo"
          callId="call-dual-retry"
          online={false}
          visible
        />
      </>,
    );
    const dualInput = container!.querySelectorAll<HTMLInputElement>('input[aria-label="Title"]')[0]!;
    act(() => setInputValue(dualInput, 'Dual Retry'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });
    failChange = false;
    mount(
      <>
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'r1',
            changeAction: 'form:change',
            form: [{ name: 'title', label: 'Title', value: 'Dual' }],
            items: [],
          }}
          deviceId="dev-echo"
          sessionId="sess-echo"
          callId="call-dual-retry"
          online
          visible
        />
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'r1',
            changeAction: 'form:change',
            form: [{ name: 'title', label: 'Title', value: 'Dual' }],
            items: [],
          }}
          deviceId="dev-echo"
          sessionId="sess-echo"
          callId="call-dual-retry"
          online
          visible
        />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(changePayloads).toEqual([{ title: 'Dual Retry' }]);
  });

  it('rebases passive formChange across lease open, cancels stale non-form toggles, and retires superseded non-mail deliveries', async () => {
    vi.useFakeTimers();
    let releaseLease!: () => void;
    const dispatched: Array<{ actionId: string; input: Record<string, unknown> }> = [];
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceList').mockResolvedValue({
      collectionId: 'plugin-results',
      revision: '1',
      items: [],
    });
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') {
          await new Promise<void>((resolve) => {
            releaseLease = resolve;
          });
          return { effects: [], result: { pageId: 'p-rebase' } };
        }
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      dispatched.push({
        actionId: req.actionId,
        input: (req.input ?? {}) as Record<string, unknown>,
      });
      return { effects: [] };
    });

    const renderDualFieldForm = (revision: string, toValue: string, subjectValue: string) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'mail',
            revision,
            changeAction: 'form:change',
            form: [
              { name: 'to', label: 'To', value: toValue },
              { name: 'subject', label: 'Subject', value: subjectValue },
            ],
            items: [],
          }}
          deviceId="dev-rebase"
          sessionId="sess-rebase"
          callId="call-rebase"
          online
          visible
        />,
      );

    renderDualFieldForm('r1', 'alice@cindy.app', 'Old Subject');
    const subjectInput = () =>
      container!.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    act(() => setInputValue(subjectInput(), 'New Subject'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    renderDualFieldForm('r2', 'bob@cindy.app', 'Old Subject');

    await act(async () => {
      releaseLease();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.input).toMatchObject({
      revision: 'r2',
      formChange: true,
      formValues: {
        to: 'bob@cindy.app',
        subject: 'New Subject',
      },
    });

    dispatched.length = 0;
    const renderToggleCard = (revision: string, on: boolean) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision,
            items: [
              {
                id: 'prset:toggle',
                label: 'Auto-merge',
                disabled: false,
                toggle: { title: 'Auto-merge', on },
              },
            ],
          }}
          deviceId="dev-toggle"
          sessionId="sess-toggle"
          callId="call-toggle"
          online
          visible
        />,
      );

    renderToggleCard('r1', false);
    const switchBtn = container!.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    await act(async () => {
      switchBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    renderToggleCard('r2', true);

    await act(async () => {
      releaseLease();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatched).toEqual([]);

    let cardSuperseded = false;
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') return { effects: [], result: { pageId: 'p-sup' } };
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      throw new Error('autosave failed');
    });
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async () => ({
      ref: {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify(['sess-sup', 'call-sup-1']),
      },
      revision: cardSuperseded ? 'r2' : 'r1',
      display: { title: 'Form' },
      blocks: [
        {
          id: 'actions',
          primitive: 'plugin-card-actions',
          fallbackMarkdown: '',
          data: {
            pluginId: 'github',
            revision: cardSuperseded ? 'r2' : 'r1',
            ...(cardSuperseded ? { supersededBy: 'call-sup-2' } : {}),
            changeAction: 'form:change',
            form: [{ name: 'version', label: 'Version', value: 'V1' }],
            items: [],
          },
        },
      ],
    }));

    mount(
      <GhostToolCard
        item={{
          kind: 'ghost_card',
          id: 'gc-sup',
          callId: 'call-sup-1',
          placement: 'inline',
          turnIndex: 0,
          createdAt: 1000,
        }}
        executorId="dev-sup"
        executorOnline
        sessionId="sess-sup"
        visible
        mediaContext={{ executorId: 'dev-sup', executorOnline: true }}
        onPreviewImage={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const supInput = container!.querySelector('input[aria-label="Version"]') as HTMLInputElement;
    act(() => setInputValue(supInput, 'V2-unsaved'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const supScope = JSON.stringify(['dev-sup', 'sess-sup']);
    expect(await pendingGhostCardFormDelivery(supScope)).toBe(false);

    cardSuperseded = true;
    await act(async () => {
      await ghostCardStore.fetchResource(
        {
          accountScope: 'default',
          deviceId: 'dev-sup',
          sessionId: 'sess-sup',
          resourceId: 'call-sup-1',
          collectionId: 'plugin-results',
          kind: 'card',
        },
        { force: true },
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pendingGhostCardFormDelivery(supScope)).toBeUndefined();
  });

  it('coalesces debounced edits covered by a rebased invoke and keeps active replacement sessions when the original card disappears', async () => {
    vi.useFakeTimers();
    let releaseLease!: () => void;
    const changePayloads: Array<Record<string, string>> = [];
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        if (req.actionId === 'open-interaction') {
          await new Promise<void>((resolve) => {
            releaseLease = resolve;
          });
          return { effects: [], result: { pageId: 'p-coalesce' } };
        }
        if (req.actionId === 'poll') return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        return { effects: [] };
      }
      if (req.actionId === 'form:change') {
        changePayloads.push(
          ((req.input as { formValues?: Record<string, string> })?.formValues ?? {}) as Record<
            string,
            string
          >,
        );
      }
      return { effects: [] };
    });

    mount(
      <PluginCardActions
        data={{
          pluginId: 'github',
          revision: 'r1',
          changeAction: 'form:change',
          form: [{ name: 'title', label: 'Title', value: 'A' }],
          items: [],
        }}
        deviceId="dev-coal"
        sessionId="sess-coal"
        callId="call-coal"
        online
        visible
      />,
    );
    const titleInput = () => container!.querySelector('input[aria-label="Title"]') as HTMLInputElement;
    act(() => setInputValue(titleInput(), 'B'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => setInputValue(titleInput(), 'C'));

    await act(async () => {
      releaseLease();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(changePayloads).toEqual([{ title: 'C' }]);

    let callAMissing = false;
    vi.spyOn(api, 'remoteResourceGet').mockImplementation(async (_dev, req) => {
      const id = JSON.parse(req.resourceRef.id) as [string, string];
      if (id[1] === 'call-orig') {
        if (callAMissing) {
          throw Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
        }
        return {
          ref: req.resourceRef,
          revision: 'r1',
          display: { title: 'Old' },
          blocks: [
            {
              id: 'actions',
              primitive: 'plugin-card-actions',
              fallbackMarkdown: '',
              data: {
                pluginId: 'mail',
                revision: 'r1',
                mail: {
                  key: 'acct-1:draft-1',
                  accountId: 'acct-1',
                  draftId: 'draft-1',
                  state: 'draft',
                  from: 'a@cindy.app',
                  fromLabel: 'From',
                  fields: [],
                  supersededBy: 'call-repl',
                },
                items: [],
              },
            },
          ],
        };
      }
      return {
        ref: req.resourceRef,
        revision: 'r2',
        display: { title: 'New' },
        blocks: [
          {
            id: 'actions',
            primitive: 'plugin-card-actions',
            fallbackMarkdown: '',
            data: {
              pluginId: 'mail',
              revision: 'r2',
              mail: {
                key: 'acct-1:draft-1',
                accountId: 'acct-1',
                draftId: 'draft-1',
                state: 'draft',
                from: 'a@cindy.app',
                fromLabel: 'From',
                fields: [{ name: 'subject', label: 'Subject', value: 'Active Replacement' }],
              },
              items: [],
            },
          },
        ],
      };
    });

    await ghostCardStore.fetchResource(
      {
        accountScope: 'default',
        deviceId: 'dev-repl',
        sessionId: 'sess-repl',
        resourceId: 'call-orig',
        collectionId: 'plugin-results',
        kind: 'card',
        followMailReplacement: true,
      },
      { force: true },
    );

    mount(
      <PluginCardActions
        data={{
          pluginId: 'mail',
          revision: 'r2',
          changeAction: 'form:change',
          form: [{ name: 'subject', label: 'Subject', value: 'Active Replacement' }],
          items: [],
        }}
        deviceId="dev-repl"
        sessionId="sess-repl"
        callId="call-repl"
        online
        visible
      />,
    );

    callAMissing = true;
    await act(async () => {
      await ghostCardStore.fetchResource(
        {
          accountScope: 'default',
          deviceId: 'dev-repl',
          sessionId: 'sess-repl',
          resourceId: 'call-orig',
          collectionId: 'plugin-results',
          kind: 'card',
          followMailReplacement: true,
        },
        { force: true },
      );
      await Promise.resolve();
    });

    const replSubject = container!.querySelector('input[aria-label="Subject"]') as HTMLInputElement;
    act(() => setInputValue(replSubject, 'Still Editable'));
    expect(replSubject.value).toBe('Still Editable');
  });

  it('preserves uncommitted edits on forms without changeAction, validates RFC 5322 recipient comments, and uses headless lease when hidden', async () => {
    vi.useFakeTimers();
    expect(isValidRecipientAddress('ops@example.com (EMEA, APAC)')).toBe(true);
    expect(isValidRecipientAddress('Name <ops@example.com> (work)')).toBe(true);
    expect(isValidRecipientAddress('(lead) ops@example.com')).toBe(true);
    expect(isValidRecipientAddress('ops@example.com (a (nested) comment)')).toBe(true);
    expect(isValidRecipientAddress('ops@example.com (escaped \\) paren)')).toBe(true);
    expect(isValidRecipientAddress('ops@example.com (unclosed')).toBe(false);

    const renderNoChangeForm = (revision: string, fieldA: string, fieldB: string) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision,
            form: [
              { name: 'fieldA', label: 'Field A', value: fieldA },
              { name: 'fieldB', label: 'Field B', value: fieldB },
            ],
            items: [{ id: 'form:submit', label: 'Save', primary: true, submit: true, disabled: false }],
          }}
          deviceId="dev-nochange"
          sessionId="sess-nochange"
          callId="call-nochange"
          online
          visible
        />,
      );

    renderNoChangeForm('r1', 'A1', 'B1');
    const inputA = () => container!.querySelector('input[aria-label="Field A"]') as HTMLInputElement;
    const inputB = () => container!.querySelector('input[aria-label="Field B"]') as HTMLInputElement;
    act(() => setInputValue(inputA(), 'A-local'));
    renderNoChangeForm('r2', 'A1', 'B2');
    expect(inputA().value).toBe('A-local');
    expect(inputB().value).toBe('B2');

    act(() => setInputValue(inputA(), 'A1'));
    act(() => setInputValue(inputB(), 'B-local'));
    renderNoChangeForm('r3', 'A3', 'B2');
    expect(inputA().value).toBe('A3');
    expect(inputB().value).toBe('B-local');

    let nextLeaseSeq = 0;
    const pluginCalls: Array<{ actionId: string; pageId?: string }> = [];
    const formChanges: Array<{ pageId?: string; formValues?: Record<string, string> }> = [];
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'remoteResourceInvoke').mockImplementation(async (_deviceId, req) => {
      const input = (req.input ?? {}) as { pageId?: string; formValues?: Record<string, string> };
      if ((req.resourceRef?.collectionId ?? req.collectionId) === PLUGIN_COLLECTION) {
        pluginCalls.push({ actionId: req.actionId, pageId: input.pageId });
        if (req.actionId === 'open-interaction') {
          nextLeaseSeq += 1;
          return { effects: [], result: { pageId: `p-vis-${nextLeaseSeq}` } };
        }
        if (req.actionId === 'poll') {
          return { effects: [], result: { events: [], notifications: [], confirms: [] } };
        }
        return { effects: [] };
      }
      if (req.actionId === 'form:change') {
        formChanges.push({ pageId: input.pageId, formValues: input.formValues });
      }
      return { effects: [] };
    });

    const renderHiddenForm = (visible: boolean) =>
      mount(
        <PluginCardActions
          data={{
            pluginId: 'github',
            revision: 'r1',
            changeAction: 'form:change',
            form: [{ name: 'title', label: 'Title', value: 'Init' }],
            items: [],
          }}
          deviceId="dev-hidden"
          sessionId="sess-hidden"
          callId="call-hidden"
          online
          visible={visible}
        />,
      );

    renderHiddenForm(true);
    const titleInput = () => container!.querySelector('input[aria-label="Title"]') as HTMLInputElement;
    act(() => setInputValue(titleInput(), 'First'));
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(formChanges[0]?.pageId).toBe('p-vis-1');

    act(() => setInputValue(titleInput(), 'Second While Hidden'));
    renderHiddenForm(false);
    pluginCalls.length = 0;
    formChanges.length = 0;

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(formChanges).toEqual([
      { pageId: 'p-vis-2', formValues: { title: 'Second While Hidden' } },
    ]);
    expect(pluginCalls.some((c) => c.actionId === 'close' && c.pageId === 'p-vis-2')).toBe(true);
    const pollsBefore = pluginCalls.filter((c) => c.actionId === 'poll').length;
    await act(async () => {
      vi.advanceTimersByTime(3_000);
      await Promise.resolve();
    });
    expect(pluginCalls.filter((c) => c.actionId === 'poll').length).toBe(pollsBefore);
  });
});

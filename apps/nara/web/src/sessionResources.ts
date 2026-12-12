import {
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteResourceClientDescriptor,
  type RemoteResourceRef,
  type RemoteText,
} from '@cindy/device-link';
import { asRecord } from './record';

const MAX_ID_LEN = 160;
const MAX_TEXT_LEN = 20_000;
const MAX_MARKDOWN_LEN = 100_000;
const MAX_COLLECTIONS = 256;
const MAX_ITEMS = 256;

export interface SessionResourceCollection {
  id: string;
  resourceKind: string;
  placement?: string;
}

export interface SessionResourceActionConfirmation {
  title: RemoteText;
  body?: RemoteText;
  confirmLabel?: RemoteText;
}

export interface SessionResourceAction {
  id: string;
  label: RemoteText;
  disabled?: boolean;
  tone?: string;
  confirmation?: SessionResourceActionConfirmation;
}

export interface SessionControlsBlockData {
  input: string;
  busy?: boolean;
}

export interface SessionResourceBlock {
  id: string;
  primitive: string;
  fallbackMarkdown: string;
  data?: SessionControlsBlockData;
}

export interface SessionResourceSessionLink {
  rel: string;
  label?: RemoteText;
  target: {
    kind: 'session';
    sessionId: string;
  };
}

export interface SessionResource {
  ref: RemoteResourceRef;
  revision: string;
  display: {
    title: RemoteText;
    subtitle?: RemoteText;
    status?: {
      label: RemoteText;
      tone?: string;
    };
  };
  blocks: SessionResourceBlock[];
  actions: SessionResourceAction[];
  links: SessionResourceSessionLink[];
}

function readBoundedId(value: unknown, max = MAX_ID_LEN): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function readRemoteText(value: unknown): RemoteText | null {
  if (typeof value === 'string') {
    return value.length <= MAX_TEXT_LEN ? value : null;
  }
  const rec = asRecord(value);
  if (!rec || typeof rec.fallback !== 'string' || rec.fallback.length > MAX_TEXT_LEN) return null;
  if (rec.translations === undefined) return { fallback: rec.fallback };
  const rawTranslations = asRecord(rec.translations);
  if (!rawTranslations) return null;
  const translations: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawTranslations)) {
    if (k.length > 64 || typeof v !== 'string' || v.length > MAX_TEXT_LEN) return null;
    translations[k] = v;
  }
  return { fallback: rec.fallback, translations };
}

function parseRef(value: unknown): RemoteResourceRef | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const collectionId = readBoundedId(rec.collectionId);
  const kind = readBoundedId(rec.kind);
  const id = readBoundedId(rec.id, 256);
  return collectionId && kind && id ? { collectionId, kind, id } : null;
}

function parseAction(value: unknown): SessionResourceAction | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const id = readBoundedId(rec.id);
  const label = readRemoteText(rec.label);
  if (!id || !label) return null;
  if (rec.disabled !== undefined && typeof rec.disabled !== 'boolean') return null;
  if (rec.tone !== undefined && (typeof rec.tone !== 'string' || rec.tone.length > 64)) return null;
  if (rec.fields !== undefined && (!Array.isArray(rec.fields) || rec.fields.length > 0)) return null;
  let confirmation: SessionResourceActionConfirmation | undefined;
  if (rec.confirmation !== undefined) {
    const conf = asRecord(rec.confirmation);
    if (!conf) return null;
    const title = readRemoteText(conf.title);
    if (!title) return null;
    const body = conf.body === undefined ? undefined : readRemoteText(conf.body);
    if (conf.body !== undefined && body === null) return null;
    const confirmLabel =
      conf.confirmLabel === undefined ? undefined : readRemoteText(conf.confirmLabel);
    if (conf.confirmLabel !== undefined && confirmLabel === null) return null;
    confirmation = {
      title,
      ...(body !== undefined && body !== null ? { body } : {}),
      ...(confirmLabel !== undefined && confirmLabel !== null ? { confirmLabel } : {}),
    };
  }
  return {
    id,
    label,
    ...(rec.disabled !== undefined ? { disabled: rec.disabled } : {}),
    ...(typeof rec.tone === 'string' ? { tone: rec.tone } : {}),
    ...(confirmation ? { confirmation } : {}),
  };
}

function parseBlock(value: unknown): SessionResourceBlock | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const id = readBoundedId(rec.id);
  const primitive = readBoundedId(rec.primitive);
  if (!id || !primitive) return null;
  if (typeof rec.fallbackMarkdown !== 'string' || rec.fallbackMarkdown.length > MAX_MARKDOWN_LEN) {
    return null;
  }
  let data: SessionControlsBlockData | undefined;
  if (primitive === 'session-controls') {
    const rawData = asRecord(rec.data);
    if (
      rawData &&
      typeof rawData.input === 'string' &&
      (rawData.busy === undefined || typeof rawData.busy === 'boolean')
    ) {
      data = {
        input: rawData.input,
        ...(rawData.busy !== undefined ? { busy: rawData.busy } : {}),
      };
    }
  }
  return {
    id,
    primitive,
    fallbackMarkdown: rec.fallbackMarkdown,
    ...(data ? { data } : {}),
  };
}

function parseSessionLink(value: unknown): SessionResourceSessionLink | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const rel = readBoundedId(rec.rel);
  const target = asRecord(rec.target);
  if (!rel || !target || target.kind !== 'session') return null;
  const sessionId = readBoundedId(target.sessionId, 256);
  if (!sessionId) return null;
  const label = rec.label === undefined ? undefined : readRemoteText(rec.label);
  if (rec.label !== undefined && label === null) return null;
  return {
    rel,
    ...(label !== undefined && label !== null ? { label } : {}),
    target: { kind: 'session', sessionId },
  };
}

export function sessionResourceClient(locale: string): RemoteResourceClientDescriptor {
  return {
    protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
    primitives: ['session-controls'],
    locale,
  };
}

export function sessionResourceCollections(
  raw: unknown,
  source: string,
): SessionResourceCollection[] {
  const rec = asRecord(raw);
  if (!rec) throw new Error('Invalid remote resource manifest');
  if (typeof rec.protocolVersion !== 'number' || !Number.isInteger(rec.protocolVersion) || rec.protocolVersion < 1) {
    throw new Error('Invalid remote resource protocolVersion');
  }
  if (!Array.isArray(rec.collections) || rec.collections.length > MAX_COLLECTIONS) {
    throw new Error('Invalid remote resource collections');
  }
  const expectedPlacement = `session:${source}`;
  const seen = new Set<string>();
  const matched: SessionResourceCollection[] = [];
  for (const candidate of rec.collections) {
    const entry = asRecord(candidate);
    if (!entry) continue;
    const id = readBoundedId(entry.id);
    const resourceKind = readBoundedId(entry.resourceKind);
    const placement =
      entry.placement === undefined
        ? undefined
        : typeof entry.placement === 'string' && entry.placement.length <= 256
          ? entry.placement
          : null;
    if (!id || !resourceKind || placement === null) continue;
    if (placement !== expectedPlacement) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    matched.push({ id, resourceKind, placement });
    if (matched.length >= 4) break;
  }
  return matched;
}

export function parseSessionResource(raw: unknown, expected: RemoteResourceRef): SessionResource {
  const rec = asRecord(raw);
  if (!rec) throw new Error('Invalid session resource');
  const ref = parseRef(rec.ref);
  if (
    !ref ||
    ref.collectionId !== expected.collectionId ||
    ref.kind !== expected.kind ||
    ref.id !== expected.id
  ) {
    throw new Error('Unexpected session resource');
  }
  if (typeof rec.revision !== 'string' || rec.revision.length > 1024) {
    throw new Error('Invalid session resource revision');
  }
  const display = asRecord(rec.display);
  const title = display ? readRemoteText(display.title) : null;
  if (!display || !title) throw new Error('Invalid session resource display');
  const subtitle = display.subtitle === undefined ? undefined : readRemoteText(display.subtitle);
  if (display.subtitle !== undefined && subtitle === null) throw new Error('Invalid session resource subtitle');
  let status: { label: RemoteText; tone?: string } | undefined;
  if (display.status !== undefined) {
    const statusRec = asRecord(display.status);
    const statusLabel = statusRec ? readRemoteText(statusRec.label) : null;
    if (!statusRec || !statusLabel) throw new Error('Invalid session resource status');
    if (statusRec.tone !== undefined && (typeof statusRec.tone !== 'string' || statusRec.tone.length > 64)) {
      throw new Error('Invalid session resource status tone');
    }
    status = {
      label: statusLabel,
      ...(typeof statusRec.tone === 'string' ? { tone: statusRec.tone } : {}),
    };
  }
  const rawBlocks = rec.blocks === undefined ? [] : rec.blocks;
  if (!Array.isArray(rawBlocks) || rawBlocks.length > MAX_ITEMS) {
    throw new Error('Invalid session resource blocks');
  }
  const blocks: SessionResourceBlock[] = [];
  for (const item of rawBlocks) {
    const parsed = parseBlock(item);
    if (!parsed) throw new Error('Invalid session resource block');
    blocks.push(parsed);
  }
  const rawActions = rec.actions === undefined ? [] : rec.actions;
  if (!Array.isArray(rawActions) || rawActions.length > MAX_ITEMS) {
    throw new Error('Invalid session resource actions');
  }
  const actions = rawActions
    .map(parseAction)
    .filter((item): item is SessionResourceAction => item !== null);
  const rawLinks = Array.isArray(rec.links) ? rec.links.slice(0, MAX_ITEMS) : [];
  const links = rawLinks
    .map(parseSessionLink)
    .filter((item): item is SessionResourceSessionLink => item !== null);

  return {
    ref,
    revision: rec.revision,
    display: {
      title,
      ...(subtitle !== undefined && subtitle !== null ? { subtitle } : {}),
      ...(status ? { status } : {}),
    },
    blocks,
    actions,
    links,
  };
}

export function sessionResourceInputBlocked(resources: readonly SessionResource[]): boolean {
  return resources.some((item) =>
    item.blocks.some(
      (block) => block.primitive === 'session-controls' && block.data?.input !== 'available',
    ),
  );
}

export function sameSessionResourceAction(
  a: SessionResourceAction,
  b: SessionResourceAction,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

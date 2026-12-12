import {
  splitGhostDirective,
  type GhostDirectiveDisplay,
  type GhostDirectiveSegment,
} from '@cindy/maker-shared/ghost-command';
import {
  readMessageSourcePlugin,
  splitPluginMessage,
} from '@cindy/maker-shared/message-source';
import { asRecord } from '../record';
import { readString } from './contentParsing';

export interface TranscriptHookSource {
  im: string;
  channelName?: string;
  senderName?: string;
  chatKind?: 'dm' | 'group';
  chatName?: string;
  userText?: string;
  threadContext?: string;
  replyContext?: string;
  groupContext?: string;
  groupMessageCount?: number;
  replyMessageCount?: number;
  pluginId?: string;
}

export interface HostCapabilityDirectiveDisplay {
  kind: 'host-capability';
  capability: string;
  ghostId: string;
  name: string;
  route: string;
  raw: string;
}

export type TranscriptGhostDirective = GhostDirectiveDisplay | HostCapabilityDirectiveDisplay;

export function hostCapabilityDirectiveSegments(selection: {
  capability: string;
  ghostId: string;
  name: string;
  route?: string;
}): GhostDirectiveSegment[] {
  const route = selection.route ?? selection.capability;
  return [
    { text: '[Cindy Host 能力] 用户显式选择了「', injected: false },
    { text: selection.name, injected: true },
    { text: '」(capability: ', injected: false },
    { text: selection.capability, injected: true },
    { text: ', plugin id: ', injected: false },
    { text: selection.ghostId, injected: true },
    { text: ', route: ', injected: false },
    { text: route, injected: true },
    {
      text:
        ')。必须使用 Cindy Host 的上述 route 完成本请求；这是 Host 能力，不是普通插件命令，' +
        '不要通过 ghost_call 调用。',
      injected: false,
    },
  ];
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const P1 = '\u0001';
const P2 = '\u0002';
const P3 = '\u0003';
const P4 = '\u0004';

const HOST_CAPABILITY_DIRECTIVE_RE = new RegExp(
  `\\n\\n(${escapeRegExp(
    hostCapabilityDirectiveSegments({ capability: P1, name: P2, ghostId: P3, route: P4 })
      .map((segment) => segment.text)
      .join(''),
  )
    .replace(P1, '([^,)]+?)')
    .replace(P2, '(.+?)')
    .replace(P3, '([^,)]+?)')
    .replace(P4, '([^,)]+?)')})$`,
);

export function splitHostCapabilityDirective(
  content: string,
): { body: string; directive: HostCapabilityDirectiveDisplay } | null {
  const match = HOST_CAPABILITY_DIRECTIVE_RE.exec(content);
  if (!match) return null;
  return {
    body: content.slice(0, match.index),
    directive: {
      kind: 'host-capability',
      raw: match[1]!,
      name: match[2]!,
      capability: match[3]!,
      ghostId: match[4]!,
      route: match[5]!,
    },
  };
}

export function splitUserGhostDirective(
  content: string,
): { body: string; directive: TranscriptGhostDirective } | null {
  if (!content) return null;
  const ghost = splitGhostDirective(content);
  if (ghost) return ghost;
  return splitHostCapabilityDirective(content);
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

const GROUP_CHAT_CONTEXT_OPEN = '<group_chat_context>';
const GROUP_CHAT_CONTEXT_CLOSE = '</group_chat_context>';

function extractPluginRelayContext(context: string | undefined): {
  groupContext?: string;
  threadContext?: string;
} {
  if (!context || !context.trim()) return {};
  const trimmed = context.trim();
  const tagIdx = trimmed.indexOf(GROUP_CHAT_CONTEXT_OPEN);
  if (tagIdx >= 0) {
    const endIdx = trimmed.indexOf(GROUP_CHAT_CONTEXT_CLOSE, tagIdx + GROUP_CHAT_CONTEXT_OPEN.length);
    const inner = (
      endIdx >= 0
        ? trimmed.slice(tagIdx + GROUP_CHAT_CONTEXT_OPEN.length, endIdx)
        : trimmed.slice(tagIdx + GROUP_CHAT_CONTEXT_OPEN.length)
    ).trim();
    const before = trimmed.slice(0, tagIdx).trim();
    return {
      ...(inner ? { groupContext: inner } : {}),
      ...(before ? { threadContext: before } : {}),
    };
  }
  return { threadContext: trimmed };
}

function formatThreadContext(raw: unknown): string | undefined {
  const direct = readString(raw);
  if (direct) return direct;
  if (!Array.isArray(raw)) return undefined;
  const lines: string[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const text = readString(rec.text);
    if (!text) continue;
    const author = readString(rec.author);
    lines.push(author ? `${author}: ${text}` : text);
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}

export function readHookSource(
  agentMeta: unknown,
  rawText?: string,
  pastedTextRanges?: ReadonlyArray<{ start: number; end: number }>,
): TranscriptHookSource | null {
  const meta = asRecord(agentMeta);
  const raw = asRecord(meta?.imSource) ?? asRecord(meta?.hookSource);
  if (raw) {
    const im = (readString(raw.im) ?? readString(raw.platform) ?? readString(raw.source) ?? 'im').toLowerCase();
    const origin = asRecord(raw.origin);
    const chat = asRecord(origin?.chat);
    const sender = asRecord(origin?.sender);
    const snapshot = asRecord(raw.contextSnapshot);
    const channelName = readString(raw.channelName) ?? readString(raw.channel) ?? undefined;
    const senderName =
      readString(sender?.name) ??
      readString(raw.senderName) ??
      readString(raw.sender) ??
      undefined;
    const rawChatKind = readString(chat?.kind) ?? readString(raw.chatKind);
    const chatKind =
      rawChatKind === 'group'
        ? 'group'
        : rawChatKind === 'dm' || rawChatKind === 'direct'
          ? 'dm'
          : undefined;
    const chatName = readString(chat?.name) ?? readString(raw.chatName) ?? undefined;
    const userText = readString(raw.userText) ?? undefined;
    const threadContext = formatThreadContext(raw.threadContext);
    const replyContext = readString(snapshot?.replyContext) ?? readString(raw.replyContext) ?? undefined;
    const groupContext = readString(snapshot?.groupContext) ?? readString(raw.groupContext) ?? undefined;
    const groupMessageCount = readPositiveInt(snapshot?.groupMessageCount);
    const replyMessageCount = readPositiveInt(snapshot?.replyMessageCount);
    return {
      im,
      ...(channelName ? { channelName } : {}),
      ...(senderName ? { senderName } : {}),
      ...(chatKind ? { chatKind } : {}),
      ...(chatName ? { chatName } : {}),
      ...(userText ? { userText } : {}),
      ...(threadContext ? { threadContext } : {}),
      ...(replyContext ? { replyContext } : {}),
      ...(groupContext ? { groupContext } : {}),
      ...(groupMessageCount !== undefined ? { groupMessageCount } : {}),
      ...(replyMessageCount !== undefined ? { replyMessageCount } : {}),
    };
  }

  const pluginSource = readMessageSourcePlugin(agentMeta);
  if (pluginSource?.relay) {
    const relay = pluginSource.relay;
    const split = typeof rawText === 'string' ? splitPluginMessage(rawText, pastedTextRanges) : null;
    const ctx = extractPluginRelayContext(split?.context);
    const im = relay.platform.trim().toLowerCase() || pluginSource.pluginId.toLowerCase();
    const chatKind: 'dm' | 'group' = relay.chatType === 'group' ? 'group' : 'dm';
    const senderName = !relay.sender.isOwner ? relay.sender.name : undefined;
    return {
      im,
      pluginId: pluginSource.pluginId,
      chatKind,
      ...(relay.chatName ? { chatName: relay.chatName } : {}),
      ...(senderName ? { senderName } : {}),
      ...(split?.text ? { userText: split.text } : {}),
      ...ctx,
    };
  }
  return null;
}

export function sameHookSource(
  a: TranscriptHookSource | undefined,
  b: TranscriptHookSource | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.im === b.im &&
    a.channelName === b.channelName &&
    a.senderName === b.senderName &&
    a.chatKind === b.chatKind &&
    a.chatName === b.chatName &&
    a.userText === b.userText &&
    a.threadContext === b.threadContext &&
    a.replyContext === b.replyContext &&
    a.groupContext === b.groupContext &&
    a.groupMessageCount === b.groupMessageCount &&
    a.replyMessageCount === b.replyMessageCount &&
    a.pluginId === b.pluginId
  );
}

export function sameGhostDirective(
  a: TranscriptGhostDirective | undefined,
  b: TranscriptGhostDirective | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.raw === b.raw;
}

import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { isSyntheticTriggerContent } from '@cindy/maker-shared/synthetic-trigger';
import { isSharedTaskPeer } from '@cindy/device-link';
import { createContext } from 'react';
import type { ThreadFeatureTab } from '../threadTabs';
import { resolveThreadHarness } from '../threadSidebarUsage';
import type { NaraAgentCapabilitySnapshot, RawMessage, UnifiedThread } from '../types';

export interface MessageSubject {
  clientId: string | undefined;
  author: 'user' | 'other-user' | 'agent';
  text: string;
  hasAttachments?: boolean;
  queuedBatchHeadClientId?: string;
}

export interface MessageToolsValue {
  threadId: string | null;
  online: boolean;
  openTab?: (tab: ThreadFeatureTab) => void;
  canQuote: boolean;
  canRewind: boolean;
  editableClientId: string | null;
  editingClientId: string | null;
  onQuote: (text: string) => void;
  onRewind: (subject: MessageSubject) => void;
  onEdit: (clientId: string) => void;
}

const nothing = () => undefined;

export const NO_MESSAGE_TOOLS: MessageToolsValue = {
  threadId: null,
  online: false,
  canQuote: false,
  canRewind: false,
  editableClientId: null,
  editingClientId: null,
  onQuote: nothing,
  onRewind: nothing,
  onEdit: nothing,
};

export const MessageToolsContext = createContext<MessageToolsValue>(NO_MESSAGE_TOOLS);

export interface MessageToolActions {
  edit?: () => void;
  quote?: () => void;
  rewind?: () => void;
}

export function resolveMessageToolActions(
  tools: MessageToolsValue,
  subject: MessageSubject | undefined,
): MessageToolActions {
  if (!subject) return {};
  const { clientId } = subject;
  const own = subject.author === 'user' && Boolean(clientId);
  const followsBatch =
    Boolean(subject.queuedBatchHeadClientId) && subject.queuedBatchHeadClientId !== clientId;
  return {
    ...(own &&
    !subject.hasAttachments &&
    !followsBatch &&
    subject.text.trim() &&
    tools.editableClientId === clientId
      ? { edit: () => tools.onEdit(clientId!) }
      : {}),
    ...(tools.canQuote && subject.text.trim() ? { quote: () => tools.onQuote(subject.text) } : {}),
    ...(own && tools.canRewind ? { rewind: () => tools.onRewind(subject) } : {}),
  };
}

export function threadSupportsRewind(
  thread: Pick<UnifiedThread, 'executorId' | 'remoteHostId' | 'agentKind' | 'providerId'>,
  capabilities:
    | Partial<Record<'claude-code' | 'codex' | 'pi', NaraAgentCapabilitySnapshot>>
    | undefined,
): boolean {
  if (thread.remoteHostId || isSharedTaskPeer(thread.executorId)) return false;
  const harness = resolveThreadHarness(thread.agentKind, thread.providerId);
  if (harness === 'claude-code' || harness === 'codex' || harness === 'pi') {
    return capabilities?.[harness]?.rewind !== false;
  }
  return true;
}

function isEditablePrompt({ role, content, clientId, agentMeta }: RawMessage): boolean {
  if (role !== 'user' || agentMeta?.autoResume === true) return false;
  if (isAnsweredAsyncQuestionClientId(clientId) || isSyntheticTriggerContent(content)) return false;
  const parent = agentMeta?.parentToolUseId || agentMeta?.parentUuid;
  return !(typeof parent === 'string' && isSubagentParentToolUseId(parent));
}

export function lastUserMessageClientId(messages: readonly RawMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (isEditablePrompt(message)) return message.id && message.clientId ? message.clientId : null;
  }
  return null;
}

export function clientIdsFrom(messages: readonly RawMessage[], clientId: string): string[] {
  const start = messages.findIndex((message) => message.clientId === clientId);
  if (start < 0) return [clientId];
  return messages.slice(start).flatMap((message) => {
    const id = message.clientId ?? message.id;
    return typeof id === 'string' && id ? [id] : [];
  });
}

export function rewoundDraftText(text: string, batch: readonly { content: string }[]): string {
  const parts = batch.map((entry) => entry.content.trim()).filter(Boolean);
  return parts.length > 1 ? parts.join('\n\n') : text;
}

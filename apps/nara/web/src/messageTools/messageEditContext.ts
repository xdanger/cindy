import { createContext } from 'react';
import type { MessageKey } from '../i18n';

export interface MessageEditSubmission {
  clientId: string;
  text: string;
  restoreFiles: boolean;
  batchClientIds: readonly string[];
}

export interface MessageEditValue {
  blocked: boolean;
  submit: (submission: MessageEditSubmission) => Promise<MessageKey | null>;
  cancel: () => void;
  noteText: (text: string | null) => void;
}

export const MessageEditContext = createContext<MessageEditValue>({
  blocked: true,
  submit: async () => null,
  cancel: () => undefined,
  noteText: () => undefined,
});

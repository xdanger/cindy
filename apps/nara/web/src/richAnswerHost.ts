/**
 * Host side of `cindy-ui` answers in Nara: React context wiring over the persistent
 * `richAnswerStore` singleton. The protocol itself lives in `@cindy/maker-shared/rich-answer`.
 */
import { createContext, useContext } from 'react';
import type { RichCallRequest, RichPluginCallResult } from '@cindy/maker-shared/rich-answer';

export {
  adoptRichAnswerReceipt,
  claimRichAnswerSendId,
  clearRichAnswerViewState,
  mergeRichAnswerViewState,
  releaseRichAnswerSendId,
  richAnswerCallReceipts,
  richAnswerCalls,
  richAnswerMemory,
  richAnswerStillSignedIn,
  richAnswerSubmissions,
} from './richAnswerStore';

export interface RichAnswerHost {
  /** Account, device and thread the entries belong to. */
  stateScope: string;
  /**
   * Sends literal text as the user in the open thread; null where the thread cannot take it.
   * `receiptKey` names the button, so its retries can be told apart from another button's send.
   */
  send: ((text: string, receiptKey: string) => Promise<boolean>) | null;
  /**
   * Runs a plugin tool on the device that owns the thread; null where unsupported.
   * `receiptKey` names the button, so the same press from two tabs is one call.
   */
  callPlugin: ((request: RichCallRequest, receiptKey: string) => Promise<RichPluginCallResult>) | null;
}

const DETACHED_HOST: RichAnswerHost = { stateScope: '', send: null, callPlugin: null };
const RichAnswerHostContext = createContext<RichAnswerHost>(DETACHED_HOST);

export const RichAnswerHostProvider = RichAnswerHostContext.Provider;
export function useRichAnswerHost(): RichAnswerHost {
  return useContext(RichAnswerHostContext);
}

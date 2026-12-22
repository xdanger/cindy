import type { MessageKey } from '../i18n';
import { rewindErrorKey, type RewindCommitOptions } from '../rewind/rewindModel';

export type ResendOutcome = 'accepted' | 'failed' | 'cancelled';

export interface EditAndResendPorts {
  commit: (opts: RewindCommitOptions) => Promise<void>;
  onCommitted: () => void;
  resend: () => Promise<ResendOutcome>;
  keepAsDraft: () => void;
}

export async function editAndResend(
  ports: EditAndResendPorts,
  restoreFiles: boolean,
): Promise<{ error: MessageKey | null; keptAsDraft: boolean }> {
  try {
    await ports.commit({
      requireLatestUser: true,
      ...(restoreFiles ? {} : { allowFileRestore: false as const }),
    });
  } catch (error) {
    return { error: rewindErrorKey(error), keptAsDraft: false };
  }
  ports.onCommitted();
  let outcome: ResendOutcome;
  try {
    outcome = await ports.resend();
  } catch {
    outcome = 'cancelled';
  }
  if (outcome !== 'cancelled') return { error: null, keptAsDraft: false };
  ports.keepAsDraft();
  return { error: null, keptAsDraft: true };
}

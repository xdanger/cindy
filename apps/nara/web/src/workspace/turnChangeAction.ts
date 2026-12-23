import { extractErrorCode, isDeviceMissingChannelError } from '../net/channelErrors';

export type TurnChangeAction = 'undo' | 'reapply';
export type TurnChangeActionFailure = 'running' | 'conflict' | 'unsupported' | 'git' | 'failed';

const CODES: ReadonlyArray<[RegExp, TurnChangeActionFailure]> = [
  [/\bSESSION_RUNNING\b/, 'running'],
  [/\bTURN_CHANGE_GIT_UNAVAILABLE\b/, 'git'],
  [/\b(?:STALE_DIFF|PRECONDITION_FAILED)\b/, 'conflict'],
  [/\b(?:UNSUPPORTED_CAPABILITY|CHANNEL_NOT_ALLOWED|PERMISSION_DENIED)\b/, 'unsupported'],
];

export function classifyTurnChangeFailure(error: unknown): TurnChangeActionFailure {
  if (isDeviceMissingChannelError(error)) return 'unsupported';
  const text = `${extractErrorCode(error) ?? ''} ${error instanceof Error ? error.message : String(error)}`;
  return CODES.find(([pattern]) => pattern.test(text))?.[1] ?? 'failed';
}

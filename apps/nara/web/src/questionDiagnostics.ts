import { extractErrorCode } from './net/channelErrors';
import { controlledErrorCode, warnThrottled } from './throttledWarning';

const EXPECTED_CANCELLATIONS = new Set(['CANCELLED_BY_STOP', 'ACCOUNT_SCOPE_CHANGED']);

export type QuestionFailureStage = 'history' | 'resolve' | 'send' | 'resume';

export function warnQuestionFailure(
  op: 'question_draft_recovery' | 'question_supplement',
  stage: QuestionFailureStage,
  error: unknown,
): void {
  if (EXPECTED_CANCELLATIONS.has(extractErrorCode(error) ?? '')) return;
  warnThrottled('[nara-question] request failed', { op, stage, code: controlledErrorCode(error) });
}

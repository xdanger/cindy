import type { RawMessage } from '../types';

export const DEMO_AUTO_RESUME_SESSION_ID = 'sess-auto-resume';

export function buildDemoAutoResumeMessages(now: number): RawMessage[] {
  const t0 = now - 7 * 60 * 1000;
  return [
    {
      id: 'm-ar-user-1',
      clientId: 'm-ar-user-1',
      role: 'user',
      content: 'Check the release PR status and summarize the remaining review feedback.',
      createdAt: t0,
    },
    {
      id: 'm-ar-assistant-1',
      clientId: 'm-ar-assistant-1',
      role: 'assistant',
      content: 'Checking the latest CI checks and inline comments.',
      createdAt: t0 + 4_000,
      agentMeta: {
        turnUsageDetails: { inputTokens: 1200, outputTokens: 180, totalTokens: 1380 },
      },
    },
    {
      id: 'm-ar-error-1',
      clientId: 'm-ar-error-1',
      role: 'error',
      content: {
        reason: 'upstream-stream-interrupted',
        message:
          'The request failed during streaming.\nAuthorization: Bearer demo-placeholder-token\nStatus: https://status.example.com/incidents/42',
      },
      createdAt: t0 + 9_000,
    },
    {
      id: 'm-ar-resume-1',
      clientId: 'm-ar-resume-1',
      role: 'user',
      content: '[UI_ACTION_TRIGGER] The previous turn errored partway through.',
      createdAt: t0 + 11_000,
      agentMeta: {
        autoResume: true,
        autoResumeInfo: {
          reason: 'network-recovery',
          attempt: 1,
          maxAttempts: 3,
          sessionTotal: 1,
        },
        autoResumeOutcome: 'succeeded',
      },
    },
    {
      id: 'm-ar-assistant-2',
      clientId: 'm-ar-assistant-2',
      role: 'assistant',
      content: 'All checks are green. Both review comments are resolved and the branch is ready to merge.',
      createdAt: t0 + 18_000,
      agentMeta: {
        turnCompleted: true,
        turnUsageDetails: { inputTokens: 1600, outputTokens: 240, totalTokens: 1840 },
      },
    },
    {
      id: 'm-ar-user-2',
      clientId: 'm-ar-user-2',
      role: 'user',
      content: 'Trigger the staging smoke verification.',
      createdAt: t0 + 30_000,
    },
    {
      id: 'm-ar-error-2',
      clientId: 'm-ar-error-2',
      role: 'error',
      content: {
        reason: 'upstream_response_idle_timeout',
        message: 'No response received from upstream within 90s.',
      },
      createdAt: t0 + 120_000,
    },
    {
      id: 'm-ar-resume-2',
      clientId: 'm-ar-resume-2',
      role: 'user',
      content: '[UI_ACTION_TRIGGER] The previous turn errored partway through.',
      createdAt: t0 + 122_000,
      agentMeta: {
        autoResume: true,
        autoResumeInfo: {
          reason: 'network-recovery',
          attempt: 1,
          maxAttempts: 2,
          sessionTotal: 2,
        },
        autoResumeOutcome: 'failed',
      },
    },
    {
      id: 'm-ar-error-3',
      clientId: 'm-ar-error-3',
      role: 'error',
      content: {
        reason: 'upstream-server-error',
        message: 'HTTP 503 Service Unavailable from gateway.',
      },
      createdAt: t0 + 135_000,
    },
    {
      id: 'm-ar-resume-3',
      clientId: 'm-ar-resume-3',
      role: 'user',
      content: '[UI_ACTION_TRIGGER] The previous turn errored partway through.',
      createdAt: t0 + 137_000,
      agentMeta: {
        autoResume: true,
        autoResumeInfo: {
          reason: 'network-recovery',
          attempt: 2,
          maxAttempts: 2,
          sessionTotal: 3,
        },
        autoResumeOutcome: 'failed',
      },
    },
    {
      id: 'm-ar-error-4',
      clientId: 'm-ar-error-4',
      role: 'error',
      content: {
        reason: 'upstream-server-error',
        message: 'HTTP 503 Service Unavailable after final retry.',
      },
      createdAt: t0 + 150_000,
    },
  ];
}

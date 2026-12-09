import type { ControllerStatus } from './types';

const ALLOWED_CONTROLLER_ISSUE_DETAILS = new Set([
  'missing-from-device-list',
  'agent-net-revoked',
  'agent-net-rejoin-unavailable',
  'legacy-4410',
  'primary-4410',
  'legacy-device-removed',
  'primary-device-removed',
]);

export type ControllerIssueDiagnosticMeta = {
  controllerStatus: string;
  agentNetActive?: boolean;
  primaryEncrypted?: boolean;
  issueDetail?: string;
};

export interface ControllerIssueDiagnostic {
  signature: string;
  code: string;
  message: string;
  meta: ControllerIssueDiagnosticMeta;
}

export function sanitizeControllerIssueDetail(detail: unknown): string | undefined {
  if (typeof detail !== 'string') return undefined;
  return ALLOWED_CONTROLLER_ISSUE_DETAILS.has(detail) ? detail : undefined;
}

export function buildControllerIssueDiagnostic(
  issue: ControllerStatus['issue'],
  context: {
    status: string | null | undefined;
    agentNetActive?: boolean;
    primaryEncrypted?: boolean;
  },
): ControllerIssueDiagnostic | null {
  if (!issue?.kind) return null;
  const issueDetail = sanitizeControllerIssueDetail(issue.detail);
  const signature = issueDetail ? `${issue.kind}:${issueDetail}` : issue.kind;
  const meta: ControllerIssueDiagnosticMeta = {
    controllerStatus: context.status ?? 'unknown',
    ...(typeof context.agentNetActive === 'boolean' ? { agentNetActive: context.agentNetActive } : {}),
    ...(typeof context.primaryEncrypted === 'boolean' ? { primaryEncrypted: context.primaryEncrypted } : {}),
    ...(issueDetail ? { issueDetail } : {}),
  };
  return {
    signature,
    code: issue.kind,
    message: issueDetail ? `Controller issue: ${issue.kind} (${issueDetail})` : `Controller issue: ${issue.kind}`,
    meta,
  };
}

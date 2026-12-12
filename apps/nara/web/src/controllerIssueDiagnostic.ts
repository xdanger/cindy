import type { ControllerStatus } from './types';

const AGENT_NET_DEGRADED_DETAILS = new Set([
  'agent-net-rejoin-unavailable',
  'agent-net-reenrollment-required',
  'agent-net-rejoin-requires-removal',
]);

const ALLOWED_CONTROLLER_ISSUE_DETAILS = new Set([
  'missing-from-device-list',
  'agent-net-revoked',
  ...AGENT_NET_DEGRADED_DETAILS,
  'legacy-4410',
  'primary-4410',
  'legacy-device-removed',
  'primary-device-removed',
]);

export type DeviceRemovedNoticeKey =
  | 'status.deviceRemoved.notice'
  | 'status.deviceRemoved.partialNotice'
  | 'status.deviceRemoved.reenrollmentNotice'
  | 'status.deviceRemoved.rejoinRequiresRemoval';

export function isAgentNetDegradedIssue(
  issue: ControllerStatus['issue'] | null | undefined,
): boolean {
  return (
    issue?.kind === 'device-removed' &&
    typeof issue.detail === 'string' &&
    AGENT_NET_DEGRADED_DETAILS.has(issue.detail)
  );
}

export function deviceRemovedNoticeKey(
  issue: ControllerStatus['issue'] | null | undefined,
): DeviceRemovedNoticeKey {
  switch (issue?.detail) {
    case 'agent-net-reenrollment-required':
      return 'status.deviceRemoved.reenrollmentNotice';
    case 'agent-net-rejoin-requires-removal':
      return 'status.deviceRemoved.rejoinRequiresRemoval';
    case 'agent-net-rejoin-unavailable':
      return 'status.deviceRemoved.partialNotice';
    default:
      return 'status.deviceRemoved.notice';
  }
}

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

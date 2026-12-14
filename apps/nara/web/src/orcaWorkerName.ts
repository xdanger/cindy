import {
  createWorkerLabel,
  ORCA_PREDEFINED_WORKER_ROLES,
  orcaWorkerSessionTitle,
} from '@cindy/maker-shared/orca-team';
import type { I18nContextValue, MessageKey } from './i18n';
import type { OrcaWorkerIdentity, UnifiedThread } from './types';

type Translate = I18nContextValue['t'];
type PredefinedRole = (typeof ORCA_PREDEFINED_WORKER_ROLES)[number];

export type OrcaWorkerNameSource = Pick<UnifiedThread, 'title' | 'orcaWorkerIdentity'>;

export const ORCA_ROLE_LABEL_KEYS: Record<PredefinedRole, MessageKey> = {
  reviewer: 'orca.role.reviewer',
  developer: 'orca.role.developer',
  tester: 'orca.role.tester',
};

const GENERATED_WORKER_TITLE = /^Worker · (?:(.{1,32}) · ([\w-]{1,32})|([\w-]{1,32}))$/;

function isPredefinedRole(role: string): role is PredefinedRole {
  return (ORCA_PREDEFINED_WORKER_ROLES as readonly string[]).includes(role);
}

export function orcaWorkerRoleName(role: string, t: Translate): string {
  return isPredefinedRole(role) ? t(ORCA_ROLE_LABEL_KEYS[role]) : role;
}

function readIdentity({ title, orcaWorkerIdentity }: OrcaWorkerNameSource): OrcaWorkerIdentity | null {
  const trimmed = title.trim();
  const generated = GENERATED_WORKER_TITLE.exec(trimmed);
  if (orcaWorkerIdentity) {
    const { role } = orcaWorkerIdentity;
    const namedAfterRole = trimmed === orcaWorkerSessionTitle(role, role);
    return !trimmed || generated || namedAfterRole ? orcaWorkerIdentity : null;
  }
  if (!generated) return null;
  const [, role, label, roleAndLabel] = generated;
  return roleAndLabel
    ? { role: roleAndLabel, label: roleAndLabel.toLowerCase() }
    : { role: role!, label: label! };
}

function labelSuffix(role: string, label: string | null): string {
  const normalized = label?.toLowerCase();
  const base = createWorkerLabel(role, []);
  if (!normalized || normalized === base) return '';
  const serial = normalized.startsWith(`${base}-`) ? normalized.slice(base.length + 1) : '';
  if (/^\d+$/.test(serial)) return ` ${serial}`;
  return ` #${label}`;
}

function isLeftFromAnotherRole({ role, label }: OrcaWorkerIdentity): boolean {
  const labelRole = label?.toLowerCase().replace(/-\d+$/, '') ?? '';
  return isPredefinedRole(role) && labelRole !== role && isPredefinedRole(labelRole);
}

function sameText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function formatOrcaWorkerName<T extends OrcaWorkerNameSource & { id?: string }>(
  worker: T,
  team: readonly T[] | null,
  t: Translate,
): string {
  const identity = readIdentity(worker);
  if (!identity) return worker.title.trim() || t('thread.untitled');
  const fullRoleName = ({ role, label }: OrcaWorkerIdentity) =>
    `${orcaWorkerRoleName(role, t)}${labelSuffix(role, label)}`;
  if (!team) return fullRoleName(identity);
  const suffixed = (own: OrcaWorkerIdentity) =>
    isLeftFromAnotherRole(own) ? orcaWorkerRoleName(own.role, t) : fullRoleName(own);

  const members = [worker, ...team.filter((member) => member.id !== worker.id)].map((member) => ({
    identity: readIdentity(member),
    title: member.title.trim(),
  }));
  const roleNames = members.map(({ identity: own }, index) => {
    if (!own) return '';
    const roleShared = members.some(
      (other, otherIndex) =>
        otherIndex !== index && other.identity && sameText(other.identity.role, own.role),
    );
    return isPredefinedRole(own.role) || roleShared ? suffixed(own) : own.role;
  });
  const shortNames = members.map(
    ({ identity: own, title }, index) => (own ? own.buddyName || roleNames[index]! : title),
  );
  const names = members.map(({ identity: own }, index) => {
    const shortName = shortNames[index]!;
    const ambiguous = shortNames.some((other, otherIndex) => otherIndex !== index && other === shortName);
    if (!own?.buddyName || !ambiguous) return shortName;
    return sameText(own.role, own.buddyName)
      ? `${own.buddyName}${labelSuffix(own.role, own.label)}`
      : `${own.buddyName} · ${roleNames[index]!}`;
  });
  const name = names[0]!;
  return identity.label && names.indexOf(name, 1) > 0 ? `${name} #${identity.label}` : name;
}

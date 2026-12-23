import {
  Ban,
  Bot,
  CircleAlert,
  CircleDashed,
  CircleHelp,
  Clock,
  FileDiff,
  ListOrdered,
  MessageCircleQuestion,
  MessageSquareShare,
  Pin,
  Play,
  RefreshCw,
  Target,
  Terminal,
  WifiOff,
  type LucideIcon,
} from 'lucide-react';
import { useI18n, type MessageKey } from '../../i18n';
import type { BulkTaskReason } from '../../taskOps/bulkTasks';

const REASONS: Readonly<Record<BulkTaskReason, readonly [LucideIcon, MessageKey]>> = {
  offline: [WifiOff, 'taskBulk.reason.offline'],
  starting: [CircleDashed, 'taskBulk.reason.starting'],
  running: [Play, 'taskBulk.reason.running'],
  queued: [ListOrdered, 'taskBulk.reason.queued'],
  subagents: [Bot, 'taskBulk.reason.subagents'],
  background: [Terminal, 'taskBulk.reason.background'],
  goal: [Target, 'taskBulk.reason.goal'],
  waiting: [MessageCircleQuestion, 'taskBulk.reason.waiting'],
  changes: [FileDiff, 'taskBulk.reason.changes'],
  unchecked: [CircleHelp, 'taskBulk.reason.unchecked'],
  automation: [Clock, 'taskBulk.reason.automation'],
  attached: [MessageSquareShare, 'taskBulk.reason.attached'],
  pinned: [Pin, 'taskBulk.reason.pinned'],
  changed: [RefreshCw, 'taskBulk.reason.changed'],
  unsupported: [Ban, 'taskBulk.reason.unsupported'],
  failed: [CircleAlert, 'taskBulk.reason.failed'],
};

export function TaskReason({ reason, detail }: { reason: BulkTaskReason; detail?: string }) {
  const { t } = useI18n();
  const [Icon, key] = REASONS[reason];
  return (
    <span className={`nara-bulk-reason${reason === 'failed' ? ' is-failed' : ''}`}>
      <Icon size={13} aria-hidden="true" />
      <span>{detail ?? t(key)}</span>
    </span>
  );
}

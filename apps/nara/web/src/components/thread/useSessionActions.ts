import { useCallback, useMemo, useState } from 'react';
import { parseGoalCommand } from '@cindy/maker-shared/goal-command';
import { api } from '../../api';
import { useI18n, type MessageKey } from '../../i18n';
import type { CompactThreadResult } from '../../net/runtimeContract';
import type { NaraDesktopSlashCommand } from '../../slashCommands';
import type { PlanModeControl } from './usePlanMode';
import type { ThreadGoalControl } from './useThreadGoal';
import { formatErrorMessage } from './types';

export type SessionActionName = 'plan' | 'goal' | 'review' | 'compact' | 'clear';
export type SessionDialog = 'goal' | 'clear';

const ACTIONS: ReadonlyArray<{ name: SessionActionName; labelKey: MessageKey }> = [
  { name: 'plan', labelKey: 'composerMode.plan' },
  { name: 'goal', labelKey: 'sessionAction.goal' },
  { name: 'review', labelKey: 'sessionAction.review' },
  { name: 'compact', labelKey: 'sessionAction.compact' },
  { name: 'clear', labelKey: 'sessionAction.clear' },
];
const TAKES_ARGUMENT: ReadonlySet<SessionActionName> = new Set(['goal', 'review']);

export interface SessionActionInvocation {
  name: SessionActionName;
  argument: string;
}

export function parseSessionAction(text: string): SessionActionInvocation | null {
  const match = /^\/([a-z]+)(?:\s+([\s\S]+))?$/i.exec(text.trim());
  const action = ACTIONS.find((entry) => entry.name === match?.[1]?.toLowerCase());
  const argument = match?.[2]?.trim() ?? '';
  if (!action || (argument && !TAKES_ARGUMENT.has(action.name))) return null;
  return { name: action.name, argument };
}

export function useSessionActions({
  threadId,
  enabled,
  busy,
  plan,
  goal,
  canReview,
  canClear,
  canCompact,
  compactDisabledReason,
  onCompact,
  onError,
  onToast,
}: {
  threadId: string;
  enabled: boolean;
  busy: boolean;
  plan: PlanModeControl;
  goal: ThreadGoalControl;
  canReview: boolean;
  canClear: boolean;
  canCompact: boolean;
  compactDisabledReason: string | null;
  onCompact: () => Promise<CompactThreadResult>;
  onError: (message: string) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<{ threadId: string; kind: SessionDialog } | null>(null);
  const [clearing, setClearing] = useState(false);
  const goalSupported = goal.supported;
  const planAvailable = plan.available;

  const commands = useMemo<NaraDesktopSlashCommand[]>(() => {
    if (!enabled) return [];
    const offered: Record<SessionActionName, boolean> = {
      plan: planAvailable,
      goal: goalSupported,
      review: canReview,
      compact: canCompact,
      clear: canClear,
    };
    return ACTIONS.filter((action) => offered[action.name]).map((action) => ({
      kind: 'desktop',
      name: action.name,
      description: '',
      meta: t(action.labelKey),
    }));
  }, [canClear, canCompact, canReview, enabled, goalSupported, planAvailable, t]);

  const blockedReason = (name: SessionActionName): string | null => {
    if (name === 'compact') return compactDisabledReason;
    return busy && (name === 'review' || name === 'clear') ? t('sessionAction.busy') : null;
  };

  const run = ({ name, argument }: SessionActionInvocation): boolean => {
    const blocked = blockedReason(name);
    if (blocked) {
      onToast?.(blocked, 'info');
      return false;
    }
    switch (name) {
      case 'plan':
        plan.toggle();
        return true;
      case 'goal': {
        const command = parseGoalCommand(argument);
        if (command.action === 'set') {
          void goal.start({ objective: command.objective });
        } else if (command.action === 'clear') {
          if (goal.goal) void goal.command('clear');
        } else {
          setDialog({ threadId, kind: 'goal' });
        }
        return true;
      }
      case 'review':
        void api.startSessionReview(threadId, argument || null).then(
          (result) =>
            result.ok
              ? onToast?.(t('sessionAction.reviewStarted'), 'info')
              : onError(t('sessionAction.reviewFailed')),
          (err) => onError(formatErrorMessage(err)),
        );
        return true;
      case 'compact':
        void onCompact().then(
          (result) => {
            if (result.kind === 'started' && result.error) onError(result.error);
            if (result.kind === 'completed' && result.noop) {
              onToast?.(t('thread.sidebar.usage.compactEmpty'), 'info');
            }
          },
          (err) => onError(formatErrorMessage(err)),
        );
        return true;
      case 'clear':
        setDialog({ threadId, kind: 'clear' });
        return true;
    }
  };

  const closeDialog = useCallback(() => setDialog(null), []);
  const openGoalDialog = useCallback(() => setDialog({ threadId, kind: 'goal' }), [threadId]);
  const confirmClear = async () => {
    if (busy) {
      setDialog(null);
      onToast?.(t('sessionAction.busy'), 'info');
      return;
    }
    setClearing(true);
    try {
      await api.clearThreadContext(threadId);
      setDialog(null);
    } catch (err) {
      setDialog(null);
      onError(formatErrorMessage(err));
    } finally {
      setClearing(false);
    }
  };

  return {
    commands,
    run,
    dialog: dialog?.threadId === threadId ? dialog.kind : null,
    openGoalDialog,
    closeDialog,
    confirmClear,
    clearing,
  };
}

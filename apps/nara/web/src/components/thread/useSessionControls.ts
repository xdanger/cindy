import type { CompactThreadResult } from '../../net/runtimeContract';
import { normalizeAgentKindToHarness } from '../../modelPickerPure';
import type { UnifiedThread } from '../../types';
import { usePlanMode } from './usePlanMode';
import { useSessionActions } from './useSessionActions';
import { useThreadGoal } from './useThreadGoal';
import type { useThreadModelSwitchQueue } from './useThreadModelSwitchQueue';

export function useSessionControls({
  activeThread,
  modelQueue,
  pluginEngineActive,
  acceptsInput,
  creationPending,
  inTurn,
  covered,
  chatVisible,
  planShortcut,
  canCompact,
  compactDisabledReason,
  onCompact,
  onPlanChosen,
  onError,
  onToast,
}: {
  activeThread: UnifiedThread;
  modelQueue: ReturnType<typeof useThreadModelSwitchQueue>;
  pluginEngineActive: boolean;
  acceptsInput: boolean;
  creationPending: boolean;
  inTurn: boolean;
  covered: boolean;
  chatVisible: boolean;
  planShortcut: string;
  canCompact: boolean;
  compactDisabledReason: string | null;
  onCompact: () => Promise<CompactThreadResult>;
  onPlanChosen?: () => void;
  onError: (message: string) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const harness = normalizeAgentKindToHarness(modelQueue.effectiveModelRoute.agentKind);
  const enabled =
    acceptsInput &&
    !creationPending &&
    !modelQueue.isReviewThread &&
    activeThread.status === 'active' &&
    Boolean(activeThread.sessionId);
  const planSupported =
    harness !== null &&
    harness !== 'acp' &&
    modelQueue.agentCapabilities?.[harness]?.planMode === true;
  const plan = usePlanMode({
    thread: activeThread,
    available: enabled && planSupported && !pluginEngineActive,
    shortcut: planShortcut,
    shortcutActive: chatVisible,
    onError,
    onChosen: onPlanChosen,
  });
  const goal = useThreadGoal({
    threadId: activeThread.id,
    online: enabled,
    visible: !covered,
    onError,
  });
  const ownsWorkspace =
    !activeThread.isBuddyThread && !activeThread.remoteHostId && !activeThread.agentDeviceId;
  const actions = useSessionActions({
    threadId: activeThread.id,
    enabled,
    busy: inTurn,
    plan,
    goal,
    canReview: ownsWorkspace && Boolean(activeThread.workingDir),
    canClear: !activeThread.isBuddyThread,
    canCompact,
    compactDisabledReason,
    onCompact,
    onError,
    onToast,
  });
  return { plan, goal, actions };
}

export type SessionControls = ReturnType<typeof useSessionControls>;

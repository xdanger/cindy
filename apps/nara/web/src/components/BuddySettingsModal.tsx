import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Brain,
  Check,
  Cpu,
  Play,
  RotateCcw,
  Search,
  Shield,
  Trash2,
  Upload,
  UserRound,
  X,
} from 'lucide-react';
import type { CompanionModelRoute } from '@cindy/maker-shared/model-route';
import { getEffortLabelKey } from '../effortLabel';
import { useExecutorPresence } from '../executorPresence';
import { useI18n, type MessageKey } from '../i18n';
import {
  formatFallbackModelDisplay,
  matchThreadModelSelection,
  resolveSelectedModel,
  type ModelSelectionState,
  type PickerHarnessId,
} from '../modelPicker';
import {
  BOT_MEMORY_TITLE_MAX,
  deleteBuddyMemory,
  encodeAvatarFileToJpegBase64,
  isBuddyMemoryUpdateWithinLimit,
  listBuddyMemories,
  loadBuddySettings,
  parseBuddySettingsError,
  readBuddyMemory,
  runBuddyLifecycle,
  saveBuddyMemorySettings,
  saveBuddyModel,
  saveBuddyPermissions,
  saveBuddyProfile,
  updateBuddyMemory,
  uploadBuddyAvatar,
  type BuddyMemoryDetail,
  type BuddyMemorySummary,
  type BuddyMemoryType,
  type BuddyPermissionMode,
  type BuddySettingsSnapshot,
} from '../net/buddySettings';
import { BUILTIN_CINDY_BUDDY_ID } from '../net/buddies';
import type { BuddySettingsSection } from '../router';
import { parseThreadKey } from '../threadKey';
import type { BuddyProfile, RunnerDevice } from '../types';
import { useRunnerModelCatalog } from '../useRunnerModelCatalog';
import {
  BOT_AVATAR_HUES,
  BOT_AVATAR_PRESETS,
  BuddyAvatar,
  resolveBuddyInitial,
  type BotAvatarHue,
} from './BuddyAvatar';
import { ModelPicker } from './ModelPicker';
import { OverlayPanelModal, type OverlayPanelNavItem } from './OverlayPanelModal';

export interface BuddySettingsModalProps {
  buddy: BuddyProfile | null;
  buddyId: string;
  section: BuddySettingsSection;
  deviceId?: string;
  runners: readonly RunnerDevice[];
  onSectionChange: (section: BuddySettingsSection) => void;
  onDeviceChange: (deviceId: string, replaceHistory?: boolean) => void;
  onBuddyUpdated: () => void;
  onBuddyDeleted: (buddyId: string, deviceId: string, botId: string) => void;
  onToast: (message: string, kind?: 'info' | 'error') => void;
  onClose: () => void;
}

const MEMORY_TYPE_LABEL_KEYS: Record<BuddyMemoryType, MessageKey> = {
  user: 'buddy.settings.memory.typeUser',
  feedback: 'buddy.settings.memory.typeFeedback',
  project: 'buddy.settings.memory.typeProject',
  reference: 'buddy.settings.memory.typeReference',
};

const HUE_LABEL_KEYS: Record<BotAvatarHue, MessageKey> = {
  red: 'tags.color.red',
  orange: 'tags.color.orange',
  amber: 'buddy.settings.hue.amber',
  green: 'tags.color.green',
  teal: 'tags.color.teal',
  blue: 'tags.color.blue',
  violet: 'buddy.settings.hue.violet',
  pink: 'tags.color.pink',
  graphite: 'buddy.settings.hue.graphite',
};

function isRevisionConflictError(code: string, message: string): boolean {
  if (code === 'CONFLICT') return true;
  if (code !== 'PRECONDITION_FAILED') return false;
  return /bot-memory-changed|buddy changed|settings changed|resource changed|already submitted|expired|refresh|version|stale|已更新|已变化|请重新读取|请刷新后重试/i.test(
    message,
  );
}

const PERMISSION_OPTIONS: ReadonlyArray<{
  value: BuddyPermissionMode;
  labelKey: MessageKey;
  descKey: MessageKey;
  caution?: true;
}> = [
  {
    value: 'ask',
    labelKey: 'buddy.settings.permissions.ask',
    descKey: 'buddy.settings.permissions.askDesc',
  },
  {
    value: 'auto',
    labelKey: 'buddy.settings.permissions.auto',
    descKey: 'buddy.settings.permissions.autoDesc',
  },
  {
    value: 'trusted',
    labelKey: 'buddy.settings.permissions.trusted',
    descKey: 'buddy.settings.permissions.trustedDesc',
    caution: true,
  },
];

function routeToPickerAgentKind(harness: CompanionModelRoute['harness']): PickerHarnessId {
  return harness === 'claude' ? 'claude-code' : harness;
}

function pickerHarnessToRouteHarness(harness: PickerHarnessId): CompanionModelRoute['harness'] {
  return harness === 'claude-code' ? 'claude' : harness;
}

function sameModelRoute(
  a: CompanionModelRoute | null,
  b: CompanionModelRoute | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.harness === b.harness &&
    a.model === b.model &&
    (a.providerId ?? null) === (b.providerId ?? null) &&
    (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null) &&
    a.effort === b.effort &&
    a.fastMode === b.fastMode
  );
}

function formatRouteSummary(
  route: CompanionModelRoute | null,
  t: (key: MessageKey) => string,
): string {
  if (!route) return '';
  const harnessLabel =
    route.harness === 'claude'
      ? 'Claude Code'
      : route.harness === 'codex'
        ? 'Codex'
        : route.harness === 'pi'
          ? 'Pi'
          : 'ACP';
  const parts = [route.model, harnessLabel];
  if (route.effort) {
    const effortKey = getEffortLabelKey(route.effort);
    parts.push(effortKey ? t(effortKey) : route.effort);
  }
  if (route.fastMode === 'ultrafast') parts.push(t('newThread.speed.ultrafast'));
  else if (route.fastMode === true) parts.push(t('newThread.speed.fast'));
  return parts.join(' · ');
}

function formatMemoryDate(iso: string, locale: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
    }).format(new Date(ts));
  } catch {
    return '';
  }
}

type ResolvedTarget =
  | {
      kind: 'resolved';
      executorId: string;
      botId: string;
      members: Array<{ executorId: string; botId: string }>;
    }
  | {
      kind: 'device-unavailable';
      requestedDeviceId: string;
      members: Array<{ executorId: string; botId: string }>;
    }
  | { kind: 'not-found' };

function resolveTarget(
  buddy: BuddyProfile | null,
  buddyId: string,
  requestedDeviceId?: string,
): ResolvedTarget {
  const parsed = parseThreadKey(buddyId);
  if (buddy) {
    const members =
      buddy.memberKeys && buddy.memberKeys.length > 0
        ? buddy.memberKeys
        : [{ executorId: buddy.executorId, botId: buddy.botId }];
    if (requestedDeviceId) {
      const matched = members.find((entry) => entry.executorId === requestedDeviceId);
      if (!matched) {
        return { kind: 'device-unavailable', requestedDeviceId, members };
      }
      return { kind: 'resolved', executorId: matched.executorId, botId: matched.botId, members };
    }
    if (parsed) {
      const matchedByRoute = members.find(
        (entry) => entry.executorId === parsed.executorId && entry.botId === parsed.sessionId,
      );
      if (!matchedByRoute) {
        return { kind: 'device-unavailable', requestedDeviceId: parsed.executorId, members };
      }
      return {
        kind: 'resolved',
        executorId: matchedByRoute.executorId,
        botId: matchedByRoute.botId,
        members,
      };
    }
    const primary = members[0]!;
    return { kind: 'resolved', executorId: primary.executorId, botId: primary.botId, members };
  }
  if (!parsed) return { kind: 'not-found' };
  const members = [{ executorId: parsed.executorId, botId: parsed.sessionId }];
  if (requestedDeviceId && requestedDeviceId !== parsed.executorId) {
    return { kind: 'device-unavailable', requestedDeviceId, members };
  }
  return {
    kind: 'resolved',
    executorId: parsed.executorId,
    botId: parsed.sessionId,
    members,
  };
}

export function BuddySettingsModal({
  buddy,
  buddyId,
  section,
  deviceId,
  runners,
  onSectionChange,
  onDeviceChange,
  onBuddyUpdated,
  onBuddyDeleted,
  onToast,
  onClose,
}: BuddySettingsModalProps) {
  const { t, locale } = useI18n();
  const resolvePresence = useExecutorPresence();

  const target = useMemo(
    () => resolveTarget(buddy, buddyId, deviceId),
    [buddy, buddyId, deviceId],
  );
  const targetExecutorId = target.kind === 'resolved' ? target.executorId : '';
  const targetBotId = target.kind === 'resolved' ? target.botId : '';
  const targetMembers = target.kind === 'not-found' ? [] : target.members;
  const targetKey = targetExecutorId && targetBotId ? `${targetExecutorId}::${targetBotId}` : '';

  useEffect(() => {
    if (
      !deviceId &&
      target.kind === 'resolved' &&
      (buddy?.id === BUILTIN_CINDY_BUDDY_ID || target.members.length > 1)
    ) {
      onDeviceChange(target.executorId, true);
    }
  }, [buddy?.id, deviceId, onDeviceChange, target]);

  const targetRunner = useMemo(
    () => runners.find((runner) => runner.deviceId === targetExecutorId) ?? null,
    [runners, targetExecutorId],
  );
  const targetDeviceName =
    targetRunner?.name || buddy?.executorName || targetExecutorId || t('buddy.settings.unknownDevice');
  const targetOnline = targetExecutorId
    ? resolvePresence(
        targetExecutorId,
        targetRunner
          ? Boolean(targetRunner.online && targetRunner.remoteControlEnabled)
          : Boolean(buddy?.executorOnline),
      ) === 'online'
    : false;

  const [snapshot, setSnapshot] = useState<BuddySettingsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ code: string; message: string } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [draftName, setDraftName] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [draftIdentity, setDraftIdentity] = useState('');
  const [draftAvatar, setDraftAvatar] = useState('');
  const [draftAvatarColor, setDraftAvatarColor] = useState('');
  const [uploadingAvatar, setUploadingAvatar] = useState(false);

  const [draftFollowsDefault, setDraftFollowsDefault] = useState(true);
  const [draftModelRoute, setDraftModelRoute] = useState<CompanionModelRoute | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);

  const [draftMemoryEnabled, setDraftMemoryEnabled] = useState(false);
  const [draftUserContext, setDraftUserContext] = useState('');

  const [draftPermissions, setDraftPermissions] = useState<BuddyPermissionMode | null>(null);
  const [confirmTrusted, setConfirmTrusted] = useState(false);

  const [memories, setMemories] = useState<BuddyMemorySummary[]>([]);
  const [memoriesLoaded, setMemoriesLoaded] = useState(false);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memorySearchInput, setMemorySearchInput] = useState('');
  const [activeMemory, setActiveMemory] = useState<BuddyMemoryDetail | null>(null);
  const [loadingMemoryEntry, setLoadingMemoryEntry] = useState(false);
  const [draftMemoryTitle, setDraftMemoryTitle] = useState('');
  const [draftMemoryBody, setDraftMemoryBody] = useState('');
  const [confirmDeleteMemory, setConfirmDeleteMemory] = useState(false);

  const [confirmLifecycle, setConfirmLifecycle] = useState<'restart' | 'resume' | 'delete' | null>(null);
  const [deleteKeepLocalProject, setDeleteKeepLocalProject] = useState(false);

  const [savingSection, setSavingSection] = useState<string | null>(null);
  const [sectionError, setSectionError] = useState<{ code: string; message: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const snapshotRef = useRef<BuddySettingsSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const draftFollowsDefaultRef = useRef(draftFollowsDefault);
  draftFollowsDefaultRef.current = draftFollowsDefault;
  const draftModelRouteRef = useRef(draftModelRoute);
  draftModelRouteRef.current = draftModelRoute;
  const loadedTargetKeyRef = useRef<string>('');
  const activeMemoryFilenameRef = useRef<string | null>(null);
  activeMemoryFilenameRef.current = activeMemory?.filename ?? null;
  const targetKeyRef = useRef(targetKey);
  const targetEpochRef = useRef(0);
  if (targetKeyRef.current !== targetKey) {
    targetKeyRef.current = targetKey;
    targetEpochRef.current += 1;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrentRequest = useCallback(
    (reqKey: string, reqEpoch: number) =>
      mountedRef.current && targetKeyRef.current === reqKey && targetEpochRef.current === reqEpoch,
    [],
  );

  const reconcileRefreshedSnapshot = useCallback(
    (prev: BuddySettingsSnapshot, next: BuddySettingsSnapshot) => {
      setSnapshot(next);
      setDraftName((cur) => (cur.trim() === prev.profile.name ? next.profile.name : cur));
      setDraftDesc((cur) => (cur === prev.profile.description ? next.profile.description : cur));
      setDraftIdentity((cur) =>
        cur === prev.profile.identitySource ? next.profile.identitySource : cur,
      );
      setDraftAvatar((cur) => (cur === prev.profile.avatar ? next.profile.avatar : cur));
      setDraftAvatarColor((cur) =>
        cur === prev.profile.avatarColor ? next.profile.avatarColor : cur,
      );
      setDraftFollowsDefault((cur) =>
        cur === prev.profile.followsDefaultModel ? next.profile.followsDefaultModel : cur,
      );
      const prevBaselineRoute = prev.profile.modelRoute ?? prev.defaultModelRoute;
      const nextBaselineRoute = next.profile.modelRoute ?? next.defaultModelRoute;
      setDraftModelRoute((cur) =>
        sameModelRoute(cur, prevBaselineRoute) ? nextBaselineRoute : cur,
      );
      setDraftMemoryEnabled((cur) =>
        cur === prev.profile.memoryEnabled ? next.profile.memoryEnabled : cur,
      );
      setDraftUserContext((cur) =>
        cur === prev.profile.userContextSource ? next.profile.userContextSource : cur,
      );
      setDraftPermissions((cur) =>
        cur === prev.profile.permissions ? next.profile.permissions : cur,
      );
      const prevKeepSupported = Boolean(prev.capabilities.canKeepLocalProjectOnDelete);
      const nextKeepSupported = Boolean(next.capabilities.canKeepLocalProjectOnDelete);
      if (!nextKeepSupported) {
        setDeleteKeepLocalProject(false);
      }
      if (prevKeepSupported !== nextKeepSupported || prev.profile.name !== next.profile.name) {
        setConfirmLifecycle((cur) => (cur === 'delete' ? null : cur));
      }
    },
    [],
  );

  const applySnapshotToDrafts = useCallback((next: BuddySettingsSnapshot) => {
    setSnapshot(next);
    setDraftName(next.profile.name);
    setDraftDesc(next.profile.description);
    setDraftIdentity(next.profile.identitySource);
    setDraftAvatar(next.profile.avatar);
    setDraftAvatarColor(next.profile.avatarColor);
    setDraftFollowsDefault(next.profile.followsDefaultModel);
    setDraftModelRoute(next.profile.modelRoute ?? next.defaultModelRoute);
    setDraftMemoryEnabled(next.profile.memoryEnabled);
    setDraftUserContext(next.profile.userContextSource);
    setDraftPermissions(next.profile.permissions);
    setConfirmTrusted(false);
    setConfirmLifecycle(null);
    setDeleteKeepLocalProject(false);
    setSectionError(null);
  }, []);

  useEffect(() => {
    loadedTargetKeyRef.current = '';
    setSnapshot(null);
    setLoadError(null);
    setMemories([]);
    setMemoriesLoaded(false);
    setMemoriesLoading(false);
    setActiveMemory(null);
    setLoadingMemoryEntry(false);
    setConfirmDeleteMemory(false);
    setConfirmTrusted(false);
    setConfirmLifecycle(null);
    setModelPickerOpen(false);
    setSavingSection(null);
    setUploadingAvatar(false);
    setDeleteKeepLocalProject(false);
    setSectionError(null);
  }, [targetExecutorId, targetBotId, reloadNonce]);

  useEffect(() => {
    if (!targetExecutorId || !targetBotId) {
      setLoading(false);
      return;
    }
    if (!targetOnline) {
      setLoading(false);
      return;
    }

    const reqKey = `${targetExecutorId}::${targetBotId}`;
    const alreadyLoadedForTarget =
      loadedTargetKeyRef.current === reqKey && snapshotRef.current !== null;
    let cancelled = false;
    if (!alreadyLoadedForTarget) {
      setLoading(true);
    }
    void loadBuddySettings(targetExecutorId, targetBotId, locale)
      .then((next) => {
        if (cancelled) return;
        const prevSnap = snapshotRef.current;
        if (loadedTargetKeyRef.current === reqKey && prevSnap) {
          reconcileRefreshedSnapshot(prevSnap, next);
        } else {
          loadedTargetKeyRef.current = reqKey;
          applySnapshotToDrafts(next);
        }
        setLoadError(null);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (loadedTargetKeyRef.current === reqKey && snapshotRef.current) {
          return;
        }
        const parsed = parseBuddySettingsError(error);
        setLoadError({ code: parsed.code, message: parsed.message });
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    targetExecutorId,
    targetBotId,
    targetOnline,
    locale,
    reloadNonce,
    applySnapshotToDrafts,
    reconcileRefreshedSnapshot,
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setMemoryQuery(memorySearchInput.trim());
    }, 220);
    return () => window.clearTimeout(timer);
  }, [memorySearchInput]);

  useEffect(() => {
    if (
      section !== 'memory' ||
      !snapshot ||
      !snapshot.capabilities.canManageMemories ||
      !targetExecutorId ||
      !targetBotId ||
      !targetOnline
    ) {
      return;
    }
    let cancelled = false;
    setMemoriesLoading(true);
    void listBuddyMemories(targetExecutorId, targetBotId, memoryQuery, snapshot, locale)
      .then((rows) => {
        if (cancelled) return;
        setMemories(rows);
        setMemoriesLoaded(true);
        setMemoriesLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const parsed = parseBuddySettingsError(error);
        setSectionError({ code: parsed.code, message: parsed.message });
        setMemoriesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [section, snapshot, targetExecutorId, targetBotId, targetOnline, memoryQuery, locale]);

  const { catalog: modelCatalog, loading: modelCatalogLoading } = useRunnerModelCatalog({
    executorId: targetExecutorId,
    enabled: Boolean(targetExecutorId && targetOnline && section === 'model'),
    pickerOpen: modelPickerOpen,
  });

  const modelSelection = useMemo<ModelSelectionState | null>(() => {
    if (!draftModelRoute) return null;
    return matchThreadModelSelection(
      {
        agentKind: routeToPickerAgentKind(draftModelRoute.harness),
        model: draftModelRoute.model,
        providerId: draftModelRoute.providerId,
        agentDeviceId: draftModelRoute.agentDeviceId ?? null,
        effort: draftModelRoute.effort,
        fastMode: draftModelRoute.fastMode,
      },
      modelCatalog,
      { localDeviceId: targetExecutorId },
    );
  }, [modelCatalog, draftModelRoute, targetExecutorId]);

  const fallbackModelDisplay = useMemo(() => {
    if (!draftModelRoute) return null;
    return formatFallbackModelDisplay({
      agentKind: routeToPickerAgentKind(draftModelRoute.harness),
      model: draftModelRoute.model,
      providerId: draftModelRoute.providerId,
      effort: draftModelRoute.effort,
      fastMode: draftModelRoute.fastMode,
    });
  }, [draftModelRoute]);

  const describeError = useCallback(
    (code: string, message: string): string => {
      if (code === 'ALREADY_EXISTS') return t('buddy.settings.err.duplicateName');
      if (code === 'PAYLOAD_TOO_LARGE') return t('buddy.settings.err.tooLarge');
      if (isRevisionConflictError(code, message)) return t('buddy.settings.err.conflict');
      if (code === 'PRECONDITION_FAILED') return t('buddy.settings.err.unavailableNow');
      if (code === 'INVALID_PARAMS') return t('buddy.settings.err.invalidInput');
      if (code === 'UNSUPPORTED_CAPABILITY') return t('buddy.settings.err.unsupported', { device: targetDeviceName });
      if (code === 'NOT_FOUND') return t('buddy.settings.err.notFound');
      return t('buddy.settings.err.generic');
    },
    [t, targetDeviceName],
  );

  const handleSettingsConflict = useCallback(
    async (
      reqExecutorId: string,
      reqBotId: string,
      prevSnapshot: BuddySettingsSnapshot,
      reqKey: string,
      reqEpoch: number,
    ) => {
      try {
        const refreshed = await loadBuddySettings(reqExecutorId, reqBotId, locale);
        if (!isCurrentRequest(reqKey, reqEpoch)) return;
        reconcileRefreshedSnapshot(prevSnapshot, refreshed);
        setSectionError({
          code: 'CONFLICT_SYNCED',
          message: t('buddy.settings.err.conflictSynced'),
        });
      } catch {
        if (!isCurrentRequest(reqKey, reqEpoch)) return;
        setSectionError({
          code: 'CONFLICT',
          message: t('buddy.settings.err.conflict'),
        });
      }
    },
    [isCurrentRequest, locale, reconcileRefreshedSnapshot, t],
  );

  const handleMemoryConflict = useCallback(
    async (
      reqExecutorId: string,
      reqBotId: string,
      entry: BuddyMemoryDetail,
      currentSnapshot: BuddySettingsSnapshot,
      reqKey: string,
      reqEpoch: number,
    ) => {
      try {
        const refreshed = await readBuddyMemory(
          reqExecutorId,
          reqBotId,
          {
            filename: entry.filename,
            type: entry.type,
            title: entry.title,
            preview: '',
            updatedAt: entry.updatedAt,
            resourceId: entry.resourceId,
          },
          currentSnapshot,
          locale,
        );
        if (!isCurrentRequest(reqKey, reqEpoch)) return;
        if (activeMemoryFilenameRef.current !== entry.filename) return;
        setActiveMemory(refreshed);
        setDraftMemoryTitle((cur) => (cur.trim() === entry.title ? refreshed.title : cur));
        setDraftMemoryBody((cur) => (cur === entry.body ? refreshed.body : cur));
        setSectionError({
          code: 'CONFLICT_SYNCED',
          message: t('buddy.settings.err.conflictSynced'),
        });
      } catch {
        if (!isCurrentRequest(reqKey, reqEpoch)) return;
        if (activeMemoryFilenameRef.current !== entry.filename) return;
        setSectionError({
          code: 'CONFLICT',
          message: t('buddy.settings.err.conflict'),
        });
      }
    },
    [isCurrentRequest, locale, t],
  );

  const handleSaveProfile = async () => {
    if (!snapshot || !targetExecutorId || !targetBotId || !targetOnline) return;
    const trimmedName = draftName.trim();
    if (!trimmedName) {
      setSectionError({ code: 'INVALID_PARAMS', message: t('buddy.settings.err.nameRequired') });
      return;
    }
    const patch: {
      name?: string;
      description?: string;
      identitySource?: string;
      avatar?: string;
      avatarColor?: string;
    } = {};
    if (trimmedName !== snapshot.profile.name) patch.name = trimmedName;
    if (draftDesc !== snapshot.profile.description) patch.description = draftDesc;
    if (draftIdentity !== snapshot.profile.identitySource) patch.identitySource = draftIdentity;
    if (snapshot.capabilities.canEditAvatarPreset) {
      if (draftAvatar && draftAvatar !== snapshot.profile.avatar) patch.avatar = draftAvatar;
      if (draftAvatarColor !== snapshot.profile.avatarColor) patch.avatarColor = draftAvatarColor;
    }
    if (Object.keys(patch).length === 0) return;

    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    const reqSnapshot = snapshot;
    const submitted = {
      name: draftName,
      desc: draftDesc,
      identity: draftIdentity,
      avatar: draftAvatar,
      avatarColor: draftAvatarColor,
    };
    setSavingSection('profile');
    setSectionError(null);
    try {
      const next = await saveBuddyProfile(
        reqExecutorId,
        reqBotId,
        patch,
        reqSnapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      setSnapshot(next);
      setDraftName((cur) => (cur === submitted.name ? next.profile.name : cur));
      setDraftDesc((cur) => (cur === submitted.desc ? next.profile.description : cur));
      setDraftIdentity((cur) =>
        cur === submitted.identity ? next.profile.identitySource : cur,
      );
      setDraftAvatar((cur) => (cur === submitted.avatar ? next.profile.avatar : cur));
      setDraftAvatarColor((cur) =>
        cur === submitted.avatarColor ? next.profile.avatarColor : cur,
      );
      setSectionError(null);
      onBuddyUpdated();
      onToast(t('buddy.settings.saved'));
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      if (isRevisionConflictError(parsed.code, parsed.message)) {
        await handleSettingsConflict(reqExecutorId, reqBotId, reqSnapshot, reqKey, reqEpoch);
      } else {
        setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
      }
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setSavingSection(null);
      }
    }
  };

  const handleAvatarFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !snapshot || !targetExecutorId || !targetBotId || !targetOnline) return;
    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    const reqSnapshot = snapshot;
    const submittedAvatar = draftAvatar;
    setUploadingAvatar(true);
    setSectionError(null);
    try {
      const base64 = await encodeAvatarFileToJpegBase64(file);
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const next = await uploadBuddyAvatar(
        reqExecutorId,
        reqBotId,
        base64,
        reqSnapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      setSnapshot(next);
      setDraftAvatar((cur) => (cur === submittedAvatar ? next.profile.avatar : cur));
      setSectionError(null);
      onBuddyUpdated();
      onToast(t('buddy.settings.saved'));
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      if (isRevisionConflictError(parsed.code, parsed.message)) {
        await handleSettingsConflict(reqExecutorId, reqBotId, reqSnapshot, reqKey, reqEpoch);
      } else {
        setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
      }
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setUploadingAvatar(false);
      }
    }
  };

  const handleSaveModel = async () => {
    if (!snapshot || !targetExecutorId || !targetBotId || !targetOnline) return;
    if (!draftFollowsDefault && !draftModelRoute) return;
    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    const reqSnapshot = snapshot;
    const submittedFollows = draftFollowsDefault;
    const submittedRoute = draftModelRoute;
    setSavingSection('model');
    setSectionError(null);
    try {
      const next = await saveBuddyModel(
        reqExecutorId,
        reqBotId,
        {
          followsDefault: submittedFollows,
          modelRoute: submittedFollows ? null : submittedRoute,
        },
        reqSnapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const selectionUnchanged =
        draftFollowsDefaultRef.current === submittedFollows &&
        sameModelRoute(draftModelRouteRef.current, submittedRoute);
      setSnapshot(next);
      if (selectionUnchanged) {
        setDraftFollowsDefault(next.profile.followsDefaultModel);
        setDraftModelRoute(next.profile.modelRoute ?? next.defaultModelRoute);
      }
      setSectionError(null);
      onBuddyUpdated();
      onToast(t('buddy.settings.saved'));
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      if (isRevisionConflictError(parsed.code, parsed.message)) {
        await handleSettingsConflict(reqExecutorId, reqBotId, reqSnapshot, reqKey, reqEpoch);
      } else {
        setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
      }
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setSavingSection(null);
      }
    }
  };

  const handleSaveMemorySettings = async () => {
    if (!snapshot || !targetExecutorId || !targetBotId || !targetOnline) return;
    const patch: { memoryEnabled?: boolean; userContextSource?: string } = {};
    if (draftMemoryEnabled !== snapshot.profile.memoryEnabled) {
      patch.memoryEnabled = draftMemoryEnabled;
    }
    if (draftUserContext !== snapshot.profile.userContextSource) {
      patch.userContextSource = draftUserContext;
    }
    if (Object.keys(patch).length === 0) return;

    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    const reqSnapshot = snapshot;
    const submittedMemoryEnabled = draftMemoryEnabled;
    const submittedUserContext = draftUserContext;
    setSavingSection('memory');
    setSectionError(null);
    try {
      const next = await saveBuddyMemorySettings(
        reqExecutorId,
        reqBotId,
        patch,
        reqSnapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      setSnapshot(next);
      setDraftMemoryEnabled((cur) =>
        cur === submittedMemoryEnabled ? next.profile.memoryEnabled : cur,
      );
      setDraftUserContext((cur) =>
        cur === submittedUserContext ? next.profile.userContextSource : cur,
      );
      setSectionError(null);
      onToast(t('buddy.settings.saved'));
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      if (isRevisionConflictError(parsed.code, parsed.message)) {
        await handleSettingsConflict(reqExecutorId, reqBotId, reqSnapshot, reqKey, reqEpoch);
      } else {
        setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
      }
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setSavingSection(null);
      }
    }
  };

  const handleOpenMemoryEntry = async (summary: BuddyMemorySummary) => {
    if (!snapshot || !targetExecutorId || !targetBotId || !targetOnline) return;
    if (savingSection === 'memory-entry' || savingSection === 'memory-delete') return;
    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    setLoadingMemoryEntry(true);
    setSectionError(null);
    setConfirmDeleteMemory(false);
    try {
      const detail = await readBuddyMemory(
        reqExecutorId,
        reqBotId,
        summary,
        snapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      setActiveMemory(detail);
      setDraftMemoryTitle(detail.title);
      setDraftMemoryBody(detail.body);
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setLoadingMemoryEntry(false);
      }
    }
  };

  const handleSaveMemoryEntry = async () => {
    if (!snapshot || !activeMemory || !targetExecutorId || !targetBotId || !targetOnline) return;
    const trimmedTitle = draftMemoryTitle.trim();
    const trimmedBody = draftMemoryBody.trim();
    if (
      !trimmedTitle ||
      Array.from(trimmedTitle).length > BOT_MEMORY_TITLE_MAX ||
      !trimmedBody ||
      !isBuddyMemoryUpdateWithinLimit(snapshot, activeMemory, trimmedTitle, trimmedBody)
    ) {
      return;
    }
    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    const reqEntry = activeMemory;
    const reqSnapshot = snapshot;
    const submittedTitle = draftMemoryTitle;
    const submittedBody = draftMemoryBody;
    setSavingSection('memory-entry');
    setSectionError(null);
    try {
      const updated = await updateBuddyMemory(
        reqExecutorId,
        reqBotId,
        {
          filename: reqEntry.filename,
          type: reqEntry.type,
          title: trimmedTitle,
          body: trimmedBody,
          expectedUpdatedAt: reqEntry.updatedAt,
          resourceId: reqEntry.resourceId,
          entryActionId: reqEntry.entryActionId,
        },
        reqSnapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      if (activeMemoryFilenameRef.current === reqEntry.filename) {
        setActiveMemory(updated);
        setDraftMemoryTitle((cur) => (cur === submittedTitle ? updated.title : cur));
        setDraftMemoryBody((cur) => (cur === submittedBody ? updated.body : cur));
      }
      setMemories((prev) =>
        prev.map((item) =>
          item.filename === updated.filename
            ? {
                ...item,
                title: updated.title,
                preview: updated.body.replace(/\s+/g, ' ').trim().slice(0, 120),
                updatedAt: updated.updatedAt,
              }
            : item,
        ),
      );
      onToast(t('buddy.settings.memory.saved'));
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      if (isRevisionConflictError(parsed.code, parsed.message)) {
        await handleMemoryConflict(reqExecutorId, reqBotId, reqEntry, reqSnapshot, reqKey, reqEpoch);
      } else if (activeMemoryFilenameRef.current === reqEntry.filename) {
        setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
      }
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setSavingSection(null);
      }
    }
  };

  const handleDeleteMemoryEntry = async () => {
    if (!snapshot || !activeMemory || !targetExecutorId || !targetBotId || !targetOnline) return;
    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    const reqEntry = activeMemory;
    const reqSnapshot = snapshot;
    setSavingSection('memory-delete');
    setSectionError(null);
    try {
      await deleteBuddyMemory(
        reqExecutorId,
        reqBotId,
        {
          filename: reqEntry.filename,
          expectedUpdatedAt: reqEntry.updatedAt,
          resourceId: reqEntry.resourceId,
          removeActionId: reqEntry.removeActionId,
        },
        reqSnapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const removedName = reqEntry.filename;
      if (activeMemoryFilenameRef.current === removedName) {
        setActiveMemory(null);
        setConfirmDeleteMemory(false);
      }
      setMemories((prev) => prev.filter((item) => item.filename !== removedName));
      onToast(t('buddy.settings.memory.deleted'));
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      if (isRevisionConflictError(parsed.code, parsed.message)) {
        await handleMemoryConflict(reqExecutorId, reqBotId, reqEntry, reqSnapshot, reqKey, reqEpoch);
      } else if (activeMemoryFilenameRef.current === reqEntry.filename) {
        setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
      }
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setSavingSection(null);
      }
    }
  };

  const handleSavePermissions = async () => {
    if (!snapshot || !targetExecutorId || !targetBotId || !targetOnline || !draftPermissions) return;
    if (draftPermissions === snapshot.profile.permissions) return;
    if (draftPermissions === 'trusted' && !confirmTrusted) {
      setConfirmTrusted(true);
      return;
    }
    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    const reqSnapshot = snapshot;
    const submittedPermissions = draftPermissions;
    setSavingSection('permissions');
    setSectionError(null);
    try {
      const next = await saveBuddyPermissions(
        reqExecutorId,
        reqBotId,
        submittedPermissions,
        reqSnapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      setSnapshot(next);
      setDraftPermissions((cur) =>
        cur === submittedPermissions ? next.profile.permissions : cur,
      );
      setConfirmTrusted(false);
      setSectionError(null);
      onToast(t('buddy.settings.saved'));
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      if (isRevisionConflictError(parsed.code, parsed.message)) {
        await handleSettingsConflict(reqExecutorId, reqBotId, reqSnapshot, reqKey, reqEpoch);
      } else {
        setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
      }
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setSavingSection(null);
      }
    }
  };

  const handleRunLifecycle = async (action: 'restart' | 'resume' | 'delete') => {
    if (!snapshot || !targetExecutorId || !targetBotId || !targetOnline) return;
    const reqExecutorId = targetExecutorId;
    const reqBotId = targetBotId;
    const reqKey = targetKey;
    const reqEpoch = targetEpochRef.current;
    const reqSnapshot = snapshot;
    setSavingSection(`lifecycle:${action}`);
    setSectionError(null);
    try {
      const result = await runBuddyLifecycle(
        reqExecutorId,
        reqBotId,
        {
          action,
          ...(action === 'delete'
            ? {
                keepLocalProject: Boolean(
                  reqSnapshot.capabilities.canKeepLocalProjectOnDelete && deleteKeepLocalProject,
                ),
              }
            : {}),
        },
        reqSnapshot,
        locale,
      );
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      if (action === 'delete') {
        onToast(
          result.hostMessage ??
            (result.warnings.length > 0
              ? t('buddy.settings.lifecycle.cleanupWarning')
              : t('buddy.settings.lifecycle.deleted')),
        );
        onBuddyDeleted(buddyId, reqExecutorId, reqBotId);
        return;
      }
      setConfirmLifecycle(null);
      onBuddyUpdated();
      setReloadNonce((n) => n + 1);
      onToast(
        result.hostMessage ??
          (result.warnings.length > 0
            ? t('buddy.settings.lifecycle.cleanupWarning')
            : action === 'restart'
              ? t('buddy.settings.lifecycle.restarted')
              : t('buddy.settings.lifecycle.resumed')),
      );
    } catch (error: unknown) {
      if (!isCurrentRequest(reqKey, reqEpoch)) return;
      const parsed = parseBuddySettingsError(error);
      if (isRevisionConflictError(parsed.code, parsed.message)) {
        setConfirmLifecycle(null);
        await handleSettingsConflict(reqExecutorId, reqBotId, reqSnapshot, reqKey, reqEpoch);
      } else {
        setSectionError({ code: parsed.code, message: describeError(parsed.code, parsed.message) });
      }
    } finally {
      if (isCurrentRequest(reqKey, reqEpoch)) {
        setSavingSection(null);
      }
    }
  };

  const previewBuddy: BuddyProfile | null = useMemo(() => {
    if (!targetExecutorId || !targetBotId) return buddy;
    return {
      id: buddy?.id ?? buddyId,
      botId: targetBotId,
      executorId: targetExecutorId,
      executorName: targetDeviceName,
      executorOnline: targetOnline,
      name: draftName || snapshot?.profile.name || buddy?.name || t('nav.buddies'),
      description: draftDesc || buddy?.description || null,
      avatar: draftAvatar || snapshot?.profile.avatar || buddy?.avatar || null,
      avatarColor: draftAvatarColor || snapshot?.profile.avatarColor || buddy?.avatarColor || null,
      status: snapshot?.profile.status ?? buddy?.status ?? 'active',
      canonicalSessionId: buddy?.canonicalSessionId ?? null,
      canonicalThreadId: buddy?.canonicalThreadId ?? null,
      sessionIds: buddy?.sessionIds ?? [],
      lastActivityAt: buddy?.lastActivityAt ?? 0,
      running: buddy?.running ?? false,
      needsYou: buddy?.needsYou ?? false,
    };
  }, [
    buddy,
    buddyId,
    targetExecutorId,
    targetBotId,
    targetDeviceName,
    targetOnline,
    draftName,
    draftDesc,
    draftAvatar,
    draftAvatarColor,
    snapshot,
    t,
  ]);

  const profileDirty = Boolean(
    snapshot &&
      (draftName.trim() !== snapshot.profile.name ||
        draftDesc !== snapshot.profile.description ||
        draftIdentity !== snapshot.profile.identitySource ||
        (snapshot.capabilities.canEditAvatarPreset &&
          ((Boolean(draftAvatar) && draftAvatar !== snapshot.profile.avatar) ||
            draftAvatarColor !== snapshot.profile.avatarColor))),
  );

  const modelDirty = Boolean(
    snapshot &&
      (draftFollowsDefault !== snapshot.profile.followsDefaultModel ||
        (!draftFollowsDefault && !sameModelRoute(draftModelRoute, snapshot.profile.modelRoute))),
  );

  const memoryDirty = Boolean(
    snapshot &&
      (draftMemoryEnabled !== snapshot.profile.memoryEnabled ||
        draftUserContext !== snapshot.profile.userContextSource),
  );

  const permissionsDirty = Boolean(
    snapshot && draftPermissions !== null && draftPermissions !== snapshot.profile.permissions,
  );

  const initialAvatarGlyph = snapshot
    ? resolveBuddyInitial(draftName || snapshot.profile.name)
    : '';
  const trimmedMemoryTitle = draftMemoryTitle.trim();
  const trimmedMemoryBody = draftMemoryBody.trim();
  const memoryTitleTooLong = Array.from(trimmedMemoryTitle).length > BOT_MEMORY_TITLE_MAX;
  const memoryBodyTooLong = Boolean(
    snapshot &&
      activeMemory &&
      trimmedMemoryBody &&
      !isBuddyMemoryUpdateWithinLimit(snapshot, activeMemory, trimmedMemoryTitle, trimmedMemoryBody),
  );
  const memoryEntryBusy = savingSection === 'memory-entry' || savingSection === 'memory-delete';
  const canSaveMemoryEntry = Boolean(
    targetOnline &&
      activeMemory &&
      trimmedMemoryTitle &&
      trimmedMemoryBody &&
      !memoryTitleTooLong &&
      !memoryBodyTooLong &&
      (trimmedMemoryTitle !== activeMemory.title || draftMemoryBody !== activeMemory.body) &&
      !memoryEntryBusy,
  );

  const navItems: OverlayPanelNavItem<BuddySettingsSection>[] = useMemo(
    () => [
      {
        id: 'profile',
        label: t('buddy.settings.tab.profile'),
        icon: <UserRound size={15} />,
      },
      {
        id: 'model',
        label: t('buddy.settings.tab.model'),
        icon: <Cpu size={15} />,
      },
      {
        id: 'memory',
        label: t('buddy.settings.tab.memory'),
        icon: <Brain size={15} />,
        badge: memoriesLoaded && memories.length > 0 ? memories.length : undefined,
      },
      {
        id: 'permissions',
        label: t('buddy.settings.tab.permissions'),
        icon: <Shield size={15} />,
      },
      {
        id: 'lifecycle',
        label: t('buddy.settings.tab.lifecycle'),
        icon: <RotateCcw size={15} />,
      },
    ],
    [t, memoriesLoaded, memories.length],
  );

  const activeNavItem = navItems.find((item) => item.id === section) ?? navItems[0]!;
  const modalTitle = previewBuddy?.name || t('buddy.settings.title');

  const showDeviceSelect =
    targetMembers.length > 1 || (target.kind === 'device-unavailable' && targetMembers.length > 0);
  const deviceSwitcher = showDeviceSelect ? (
    <div className="nara-buddy-settings-device">
      <label className="nara-buddy-settings-device-label" htmlFor="nara-buddy-device-select">
        {t('buddy.settings.computer')}
      </label>
      <select
        id="nara-buddy-device-select"
        className="nara-settings-select nara-buddy-settings-device-select"
        value={targetExecutorId}
        onChange={(e) => {
          if (e.target.value) onDeviceChange(e.target.value);
        }}
      >
        {target.kind === 'device-unavailable' && (
          <option value="" disabled>
            {runners.find((r) => r.deviceId === target.requestedDeviceId)?.name ||
              target.requestedDeviceId}
          </option>
        )}
        {targetMembers.map((member) => {
          const dev = runners.find((r) => r.deviceId === member.executorId);
          return (
            <option key={member.executorId} value={member.executorId}>
              {dev?.name || member.executorId}
            </option>
          );
        })}
      </select>
    </div>
  ) : targetExecutorId ? (
    <div className="nara-buddy-settings-foot-meta">
      <span
        className={`nara-dot ${targetOnline ? 'online' : ''}`.trim()}
        aria-hidden="true"
      />
      <span className="nara-buddy-settings-foot-name" title={targetDeviceName}>
        {targetDeviceName}
      </span>
    </div>
  ) : null;

  const mobileDeviceMeta = showDeviceSelect ? (
    <select
      className="nara-settings-select nara-buddy-settings-device-select-compact"
      aria-label={t('buddy.settings.computer')}
      value={targetExecutorId}
      onChange={(e) => {
        if (e.target.value) onDeviceChange(e.target.value);
      }}
    >
      {target.kind === 'device-unavailable' && (
        <option value="" disabled>
          {runners.find((r) => r.deviceId === target.requestedDeviceId)?.name ||
            target.requestedDeviceId}
        </option>
      )}
      {targetMembers.map((member) => {
        const dev = runners.find((r) => r.deviceId === member.executorId);
        return (
          <option key={member.executorId} value={member.executorId}>
            {dev?.name || member.executorId}
          </option>
        );
      })}
    </select>
  ) : undefined;

  const renderUnavailableBody = () => {
    if (target.kind === 'device-unavailable') {
      return (
        <div className="nara-buddy-settings-state">
          <AlertCircle size={18} aria-hidden="true" />
          <div className="nara-buddy-settings-state-title">
            {t('buddy.settings.deviceUnavailable')}
          </div>
        </div>
      );
    }
    if (!targetExecutorId || !targetBotId) {
      return (
        <div className="nara-buddy-settings-state">
          <AlertCircle size={18} aria-hidden="true" />
          <div className="nara-buddy-settings-state-title">{t('buddy.settings.notFound')}</div>
        </div>
      );
    }
    if (!targetOnline && !snapshot) {
      return (
        <div className="nara-buddy-settings-state">
          <AlertCircle size={18} aria-hidden="true" />
          <div className="nara-buddy-settings-state-title">
            {t('buddy.settings.offlineTitle')}
          </div>
          <div className="nara-buddy-settings-state-desc">
            {t('buddy.settings.offlineDesc', { device: targetDeviceName })}
          </div>
        </div>
      );
    }
    if (loading) {
      return (
        <div className="nara-buddy-settings-state" role="status">
          <span className="nara-working-light" aria-hidden="true" />
          <div className="nara-buddy-settings-state-desc">{t('buddy.settings.loading')}</div>
        </div>
      );
    }
    if (loadError) {
      return (
        <div className="nara-buddy-settings-state">
          <AlertTriangle size={18} aria-hidden="true" />
          <div className="nara-buddy-settings-state-title">
            {describeError(loadError.code, loadError.message)}
          </div>
          <button
            type="button"
            className="nara-btn-secondary nara-buddy-settings-btn"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            {t('buddy.settings.retry')}
          </button>
        </div>
      );
    }
    if (snapshot?.capabilities.mode === 'unsupported') {
      return (
        <div className="nara-buddy-settings-state">
          <AlertCircle size={18} aria-hidden="true" />
          <div className="nara-buddy-settings-state-title">
            {t('buddy.settings.err.unsupported', { device: targetDeviceName })}
          </div>
        </div>
      );
    }
    return null;
  };

  const unavailableBody = renderUnavailableBody();

  return (
    <OverlayPanelModal
      title={modalTitle}
      titleIcon={previewBuddy ? <BuddyAvatar buddy={previewBuddy} size={22} /> : undefined}
      navAriaLabel={t('buddy.settings.title')}
      items={navItems}
      activeId={section}
      activeTitle={activeNavItem.label}
      headerMeta={mobileDeviceMeta}
      sidebarFooter={deviceSwitcher}
      closeLabel={t('overlay.close')}
      testId="nara-buddy-settings-modal"
      onSelect={(next) => {
        setSectionError(null);
        setConfirmTrusted(false);
        setConfirmLifecycle(null);
        setDeleteKeepLocalProject(false);
        onSectionChange(next);
      }}
      onClose={onClose}
    >
      {unavailableBody ??
        (snapshot && (
          <div className="nara-settings-stack nara-buddy-settings-stack">
            {!targetOnline && (
              <div className="nara-buddy-settings-alert" role="status">
                <AlertCircle size={14} aria-hidden="true" />
                <span className="nara-buddy-settings-alert-text">
                  {t('buddy.settings.offlineDesc', { device: targetDeviceName })}
                </span>
              </div>
            )}
            {sectionError && (
              <div className="nara-buddy-settings-alert" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span className="nara-buddy-settings-alert-text">{sectionError.message}</span>
              </div>
            )}

            {section === 'profile' && (
              snapshot.capabilities.profileReported === false ? (
                <div className="nara-buddy-settings-state">
                  <AlertCircle size={18} aria-hidden="true" />
                  <div className="nara-buddy-settings-state-desc">
                    {t('buddy.settings.sectionUnavailable')}
                  </div>
                </div>
              ) : (
                <>
                  <div className="nara-settings-card">
                    <div className="nara-settings-card-head">{t('buddy.settings.avatar.title')}</div>
                    <div className="nara-buddy-avatar-editor">
                      <div className="nara-buddy-avatar-preview-row">
                        {previewBuddy && <BuddyAvatar buddy={previewBuddy} size={52} />}
                        <div className="nara-buddy-avatar-actions">
                          {snapshot.capabilities.canChooseAvatar && (
                            <>
                              <input
                                ref={fileInputRef}
                                type="file"
                                accept="image/png,image/jpeg,image/webp"
                                className="nara-sr-only"
                                onChange={(e) => void handleAvatarFileChange(e)}
                              />
                              <button
                                type="button"
                                className="nara-btn-secondary nara-buddy-settings-btn"
                                disabled={!targetOnline || uploadingAvatar}
                                onClick={() => fileInputRef.current?.click()}
                              >
                                {uploadingAvatar ? (
                                  <span className="nara-working-light" aria-hidden="true" />
                                ) : (
                                  <Upload size={13} aria-hidden="true" />
                                )}
                                <span>{t('buddy.settings.avatar.upload')}</span>
                              </button>
                            </>
                          )}
                          {snapshot.capabilities.canEditAvatarPreset &&
                            initialAvatarGlyph &&
                            draftAvatar !== initialAvatarGlyph && (
                              <button
                                type="button"
                                className="nara-btn-secondary nara-buddy-settings-btn"
                                disabled={uploadingAvatar}
                                onClick={() => setDraftAvatar(initialAvatarGlyph)}
                              >
                                {t('buddy.settings.avatar.useInitial')}
                              </button>
                            )}
                        </div>
                      </div>

                      {snapshot.capabilities.canEditAvatarPreset && (
                        <>
                          <div className="nara-buddy-preset-row" role="group" aria-label={t('buddy.settings.avatar.presets')}>
                            {BOT_AVATAR_PRESETS.map((preset) => {
                              const selected = draftAvatar.toLowerCase() === preset.value;
                              return (
                                <button
                                  key={preset.id}
                                  type="button"
                                  className={`nara-buddy-preset-btn ${selected ? 'is-selected' : ''}`}
                                  aria-pressed={selected}
                                  aria-label={preset.id}
                                  title={preset.id}
                                  onClick={() => setDraftAvatar(preset.value)}
                                >
                                  <img src={preset.src} alt="" draggable={false} />
                                </button>
                              );
                            })}
                          </div>
                          <div className="nara-buddy-hue-row" role="group" aria-label={t('buddy.settings.avatar.color')}>
                            {BOT_AVATAR_HUES.map((hue) => {
                              const selected = draftAvatarColor.toLowerCase() === hue;
                              const hueLabel = t(HUE_LABEL_KEYS[hue]);
                              return (
                                <button
                                  key={hue}
                                  type="button"
                                  className={`nara-buddy-hue-btn ${selected ? 'is-selected' : ''}`}
                                  data-hue={hue}
                                  aria-pressed={selected}
                                  aria-label={hueLabel}
                                  title={hueLabel}
                                  onClick={() => setDraftAvatarColor(hue)}
                                />
                              );
                            })}
                          </div>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="nara-settings-card">
                    <div className="nara-settings-card-head">{t('buddy.settings.profile.details')}</div>
                    <div className="nara-buddy-form-body">
                      <label className="nara-buddy-field">
                        <span className="nara-buddy-field-label">{t('buddy.settings.profile.name')}</span>
                        <input
                          type="text"
                          className="nara-buddy-input"
                          value={draftName}
                          maxLength={200}
                          disabled={!snapshot.capabilities.canEditProfile}
                          onChange={(e) => setDraftName(e.target.value)}
                        />
                      </label>
                      <label className="nara-buddy-field">
                        <span className="nara-buddy-field-label">{t('buddy.settings.profile.about')}</span>
                        <textarea
                          className="nara-buddy-textarea"
                          rows={2}
                          value={draftDesc}
                          disabled={!snapshot.capabilities.canEditProfile}
                          placeholder={t('buddy.settings.profile.aboutPlaceholder')}
                          onChange={(e) => setDraftDesc(e.target.value)}
                        />
                      </label>
                      <label className="nara-buddy-field">
                        <span className="nara-buddy-field-label">{t('buddy.settings.profile.personality')}</span>
                        <textarea
                          className="nara-buddy-textarea"
                          rows={5}
                          value={draftIdentity}
                          disabled={!snapshot.capabilities.canEditProfile}
                          placeholder={t('buddy.settings.profile.personalityPlaceholder')}
                          onChange={(e) => setDraftIdentity(e.target.value)}
                        />
                      </label>
                    </div>
                  </div>

                  {snapshot.capabilities.canEditProfile && (
                    <div className="nara-buddy-settings-actions">
                      <button
                        type="button"
                        className="nara-btn-primary nara-buddy-settings-btn"
                        disabled={!targetOnline || !profileDirty || savingSection === 'profile'}
                        onClick={() => void handleSaveProfile()}
                      >
                        {savingSection === 'profile' && (
                          <span className="nara-working-light" aria-hidden="true" />
                        )}
                        <span>{t('buddy.settings.save')}</span>
                      </button>
                    </div>
                  )}
                </>
              )
            )}

            {section === 'model' && (
              snapshot.capabilities.modelReported === false ? (
                <div className="nara-buddy-settings-state">
                  <AlertCircle size={18} aria-hidden="true" />
                  <div className="nara-buddy-settings-state-desc">
                    {t('buddy.settings.sectionUnavailable')}
                  </div>
                </div>
              ) : (
                <>
                  <div className="nara-settings-card nara-buddy-model-card">
                    <div className="nara-settings-row">
                      <div className="nara-shortcut-info">
                        <span className="nara-shortcut-label">
                          {t('buddy.settings.model.followDefault')}
                        </span>
                        {snapshot.defaultModelRoute && (
                          <span className="nara-shortcut-desc">
                            {t('buddy.settings.model.defaultSummary', {
                              model: formatRouteSummary(snapshot.defaultModelRoute, t),
                            })}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={draftFollowsDefault}
                        aria-label={t('buddy.settings.model.followDefault')}
                        className={`nara-switch ${draftFollowsDefault ? 'on' : ''}`}
                        disabled={!snapshot.capabilities.canEditModel}
                        onClick={() => {
                          const nextFollows = !draftFollowsDefault;
                          setDraftFollowsDefault(nextFollows);
                          if (!nextFollows && !draftModelRoute && snapshot.defaultModelRoute) {
                            setDraftModelRoute(snapshot.defaultModelRoute);
                          }
                        }}
                      >
                        <span className="nara-switch-thumb" />
                      </button>
                    </div>

                    {!draftFollowsDefault && (
                      <div className="nara-settings-row nara-buddy-model-picker-row">
                        <div className="nara-shortcut-info">
                          <span className="nara-shortcut-label">
                            {t('buddy.settings.model.custom')}
                          </span>
                          {draftModelRoute && (
                            <span className="nara-shortcut-desc">
                              {formatRouteSummary(draftModelRoute, t)}
                            </span>
                          )}
                        </div>
                        <ModelPicker
                          catalog={modelCatalog}
                          selection={modelSelection}
                          fallbackDisplay={fallbackModelDisplay}
                          loading={modelCatalogLoading}
                          disabled={!snapshot.capabilities.canEditModel}
                          homeDeviceId={targetExecutorId}
                          homeDeviceName={targetDeviceName}
                          open={modelPickerOpen}
                          onOpenChange={setModelPickerOpen}
                          onSelect={(nextSelection) => {
                            const resolved = resolveSelectedModel(nextSelection, modelCatalog);
                            if (!resolved) return;
                            setDraftModelRoute({
                              harness: pickerHarnessToRouteHarness(resolved.harness.id),
                              model: resolved.harness.wireModelId,
                              providerId: resolved.item.providerId || null,
                              effort: resolved.effort,
                              fastMode: resolved.speed,
                              ...(resolved.item.agentDeviceId
                                ? { agentDeviceId: resolved.item.agentDeviceId }
                                : {}),
                            });
                          }}
                        />
                      </div>
                    )}
                  </div>

                  {snapshot.capabilities.canEditModel && (
                    <div className="nara-buddy-settings-actions">
                      <button
                        type="button"
                        className="nara-btn-primary nara-buddy-settings-btn"
                        disabled={
                          !targetOnline ||
                          !modelDirty ||
                          (!draftFollowsDefault && !draftModelRoute) ||
                          savingSection === 'model'
                        }
                        onClick={() => void handleSaveModel()}
                      >
                        {savingSection === 'model' && (
                          <span className="nara-working-light" aria-hidden="true" />
                        )}
                        <span>{t('buddy.settings.save')}</span>
                      </button>
                    </div>
                  )}
                </>
              )
            )}

            {section === 'memory' && (
              snapshot.capabilities.memoryReported === false && !snapshot.capabilities.canManageMemories ? (
                <div className="nara-buddy-settings-state">
                  <AlertCircle size={18} aria-hidden="true" />
                  <div className="nara-buddy-settings-state-desc">
                    {t('buddy.settings.sectionUnavailable')}
                  </div>
                </div>
              ) : (
                <>
                  {snapshot.capabilities.memoryReported !== false && (
                    <div className="nara-settings-card">
                      <div className="nara-settings-row">
                        <div className="nara-shortcut-info">
                          <span className="nara-shortcut-label">
                            {t('buddy.settings.memory.remember')}
                          </span>
                          <span className="nara-shortcut-desc">
                            {t('buddy.settings.memory.rememberDesc')}
                          </span>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={draftMemoryEnabled}
                          aria-label={t('buddy.settings.memory.remember')}
                          className={`nara-switch ${draftMemoryEnabled ? 'on' : ''}`}
                          disabled={!snapshot.capabilities.canEditMemory}
                          onClick={() => setDraftMemoryEnabled((prev) => !prev)}
                        >
                          <span className="nara-switch-thumb" />
                        </button>
                      </div>
                      <div className="nara-buddy-form-body">
                        <label className="nara-buddy-field">
                          <span className="nara-buddy-field-label">
                            {t('buddy.settings.memory.userContext')}
                          </span>
                          <textarea
                            className="nara-buddy-textarea"
                            rows={4}
                            value={draftUserContext}
                            disabled={!snapshot.capabilities.canEditMemory}
                            placeholder={t('buddy.settings.memory.userContextPlaceholder')}
                            onChange={(e) => setDraftUserContext(e.target.value)}
                          />
                        </label>
                        {snapshot.capabilities.canEditMemory && (
                          <div className="nara-buddy-settings-actions">
                            <button
                              type="button"
                              className="nara-btn-primary nara-buddy-settings-btn"
                              disabled={!targetOnline || !memoryDirty || savingSection === 'memory'}
                              onClick={() => void handleSaveMemorySettings()}
                            >
                              {savingSection === 'memory' && (
                                <span className="nara-working-light" aria-hidden="true" />
                              )}
                              <span>{t('buddy.settings.save')}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {snapshot.capabilities.canManageMemories && (
                    <div className="nara-settings-card">
                      <div className="nara-settings-card-head nara-buddy-memory-head">
                        <span>{t('buddy.settings.memory.savedTitle')}</span>
                        {memoriesLoading && <span className="nara-working-light" aria-hidden="true" />}
                      </div>

                      {activeMemory ? (
                        <div className="nara-buddy-form-body">
                          <div className="nara-buddy-memory-editor-bar">
                            <button
                              type="button"
                              className="nara-btn-secondary nara-buddy-settings-inline-btn"
                              disabled={memoryEntryBusy}
                              onClick={() => {
                                setActiveMemory(null);
                                setConfirmDeleteMemory(false);
                              }}
                            >
                              <ArrowLeft size={13} aria-hidden="true" />
                              <span>{t('buddy.settings.memory.back')}</span>
                            </button>
                            <span className="nara-buddy-memory-badge">
                              {t(MEMORY_TYPE_LABEL_KEYS[activeMemory.type])}
                            </span>
                          </div>
                          <label className="nara-buddy-field">
                            <span className="nara-buddy-field-label">
                              {t('buddy.settings.memory.entryTitle')}
                            </span>
                            <input
                              type="text"
                              className="nara-buddy-input"
                              value={draftMemoryTitle}
                              maxLength={BOT_MEMORY_TITLE_MAX}
                              onChange={(e) => setDraftMemoryTitle(e.target.value)}
                            />
                          </label>
                          <label className="nara-buddy-field">
                            <span className="nara-buddy-field-label">
                              {t('buddy.settings.memory.entryBody')}
                            </span>
                            <textarea
                              className="nara-buddy-textarea"
                              rows={6}
                              value={draftMemoryBody}
                              onChange={(e) => setDraftMemoryBody(e.target.value)}
                            />
                          </label>
                          {memoryBodyTooLong && (
                            <div className="nara-buddy-settings-alert" role="alert">
                              <AlertTriangle size={14} aria-hidden="true" />
                              <span className="nara-buddy-settings-alert-text">
                                {t('buddy.settings.memory.bodyTooLong')}
                              </span>
                            </div>
                          )}
                          <div className="nara-buddy-memory-editor-actions">
                            {confirmDeleteMemory ? (
                              <div className="nara-buddy-inline-confirm">
                                <span>{t('buddy.settings.memory.confirmDelete')}</span>
                                <button
                                  type="button"
                                  className="nara-btn-danger nara-buddy-settings-inline-btn"
                                  disabled={!targetOnline || memoryEntryBusy}
                                  onClick={() => void handleDeleteMemoryEntry()}
                                >
                                  {t('buddy.settings.memory.delete')}
                                </button>
                                <button
                                  type="button"
                                  className="nara-btn-secondary nara-buddy-settings-inline-btn"
                                  onClick={() => setConfirmDeleteMemory(false)}
                                >
                                  {t('buddy.settings.cancel')}
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="nara-btn-secondary nara-buddy-settings-inline-btn is-danger"
                                onClick={() => setConfirmDeleteMemory(true)}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                                <span>{t('buddy.settings.memory.delete')}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="nara-btn-primary nara-buddy-settings-btn"
                              disabled={!canSaveMemoryEntry}
                              onClick={() => void handleSaveMemoryEntry()}
                            >
                              {savingSection === 'memory-entry' && (
                                <span className="nara-working-light" aria-hidden="true" />
                              )}
                              <span>{t('buddy.settings.save')}</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="nara-buddy-memory-list-wrap">
                          <div className="nara-buddy-memory-search">
                            <Search size={13} aria-hidden="true" />
                            <input
                              type="text"
                              value={memorySearchInput}
                              placeholder={t('buddy.settings.memory.searchPlaceholder')}
                              aria-label={t('buddy.settings.memory.searchPlaceholder')}
                              onChange={(e) => setMemorySearchInput(e.target.value)}
                            />
                            {memorySearchInput && (
                              <button
                                type="button"
                                className="nara-icon-btn"
                                aria-label={t('threads.clearSearch')}
                                onClick={() => setMemorySearchInput('')}
                              >
                                <X size={12} />
                              </button>
                            )}
                          </div>

                          {loadingMemoryEntry ? (
                            <div className="nara-buddy-memory-empty" role="status">
                              <span className="nara-working-light" aria-hidden="true" />
                            </div>
                          ) : memories.length === 0 ? (
                            <div className="nara-buddy-memory-empty">
                              {memoryQuery
                                ? t('buddy.settings.memory.noMatches')
                                : t('buddy.settings.memory.empty')}
                            </div>
                          ) : (
                            <div className="nara-buddy-memory-list">
                              {memories.map((entry) => (
                                <button
                                  key={entry.filename}
                                  type="button"
                                  className="nara-buddy-memory-row"
                                  onClick={() => void handleOpenMemoryEntry(entry)}
                                >
                                  <div className="nara-buddy-memory-row-top">
                                    <span className="nara-buddy-memory-row-title">{entry.title}</span>
                                    <span className="nara-buddy-memory-badge">
                                      {t(MEMORY_TYPE_LABEL_KEYS[entry.type])}
                                    </span>
                                  </div>
                                  {(entry.preview || entry.updatedAt) && (
                                    <div className="nara-buddy-memory-row-sub">
                                      <span className="nara-buddy-memory-row-preview">
                                        {entry.preview}
                                      </span>
                                      {entry.updatedAt && (
                                        <span className="nara-buddy-memory-row-date">
                                          {formatMemoryDate(entry.updatedAt, locale)}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )
            )}

            {section === 'permissions' && (
              snapshot.capabilities.permissionsReported === false ||
              snapshot.profile.permissions === null ? (
                <div className="nara-buddy-settings-state">
                  <AlertCircle size={18} aria-hidden="true" />
                  <div className="nara-buddy-settings-state-desc">
                    {t('buddy.settings.sectionUnavailable')}
                  </div>
                </div>
              ) : (
                <>
                  <div className="nara-settings-card">
                    <div className="nara-settings-card-head">
                      {t('buddy.settings.permissions.title')}
                    </div>
                    <div className="nara-buddy-perm-list" role="radiogroup" aria-label={t('buddy.settings.permissions.title')}>
                      {PERMISSION_OPTIONS.map((option) => {
                        const selected = draftPermissions === option.value;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            disabled={!snapshot.capabilities.canEditPermissions}
                            className={`nara-buddy-perm-option ${selected ? 'is-selected' : ''} ${option.caution ? 'is-caution' : ''}`}
                            onClick={() => {
                              setDraftPermissions(option.value);
                              setConfirmTrusted(false);
                            }}
                          >
                            <span className="nara-buddy-perm-radio" aria-hidden="true" />
                            <span className="nara-buddy-perm-copy">
                              <span className="nara-buddy-perm-label">{t(option.labelKey)}</span>
                              <span className="nara-buddy-perm-desc">{t(option.descKey)}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="nara-buddy-perm-note">
                      <AlertTriangle size={13} aria-hidden="true" />
                      <span>{t('buddy.settings.permissions.warning')}</span>
                    </div>
                  </div>

                  {snapshot.capabilities.canEditPermissions && (
                    <div className="nara-buddy-settings-actions">
                      {confirmTrusted ? (
                        <div className="nara-buddy-inline-confirm">
                          <span>{t('buddy.settings.permissions.confirmTrusted')}</span>
                            <button
                              type="button"
                              className="nara-btn-danger nara-buddy-settings-inline-btn"
                              disabled={!targetOnline || savingSection === 'permissions'}
                              onClick={() => void handleSavePermissions()}
                            >
                              {t('buddy.settings.permissions.confirmApply')}
                            </button>
                            <button
                              type="button"
                              className="nara-btn-secondary nara-buddy-settings-inline-btn"
                              onClick={() => setConfirmTrusted(false)}
                            >
                              {t('buddy.settings.cancel')}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="nara-btn-primary nara-buddy-settings-btn"
                            disabled={!targetOnline || !permissionsDirty || savingSection === 'permissions'}
                            onClick={() => void handleSavePermissions()}
                          >
                          {savingSection === 'permissions' && (
                            <span className="nara-working-light" aria-hidden="true" />
                          )}
                          <span>{t('buddy.settings.save')}</span>
                        </button>
                      )}
                    </div>
                  )}
                </>
              )
            )}

            {section === 'lifecycle' && (
              <>
                <div className="nara-settings-card">
                  <div className="nara-settings-row">
                    <div className="nara-shortcut-info">
                      <span className="nara-shortcut-label">
                        {t('buddy.settings.lifecycle.status')}
                      </span>
                      <span className="nara-shortcut-desc">{targetDeviceName}</span>
                    </div>
                    <span
                      className={`nara-settings-pill ${
                        snapshot.profile.status === 'active' ||
                        snapshot.profile.statusTone === 'positive'
                          ? 'ok'
                          : ''
                      }`}
                    >
                      {snapshot.profile.status === 'paused'
                        ? t('buddy.settings.lifecycle.statusPaused')
                        : snapshot.profile.status === 'error'
                          ? t('buddy.settings.lifecycle.statusError')
                          : snapshot.profile.status === 'active'
                            ? t('buddy.settings.lifecycle.statusActive')
                            : snapshot.profile.statusDisplayLabel ||
                              t('buddy.settings.lifecycle.statusActive')}
                    </span>
                  </div>

                  {(snapshot.capabilities.canRestart || snapshot.capabilities.canResume) && (
                    <div className="nara-settings-row nara-buddy-lifecycle-row">
                      <div className="nara-shortcut-info">
                        <span className="nara-shortcut-label">
                          {snapshot.capabilities.canResume
                            ? t('buddy.settings.lifecycle.resume')
                            : t('buddy.settings.lifecycle.restart')}
                        </span>
                        <span className="nara-shortcut-desc">
                          {snapshot.capabilities.canResume
                            ? t('buddy.settings.lifecycle.resumeDesc')
                            : t('buddy.settings.lifecycle.restartDesc')}
                        </span>
                      </div>
                      {confirmLifecycle === 'restart' || confirmLifecycle === 'resume' ? (
                        <div className="nara-buddy-inline-confirm">
                          <button
                            type="button"
                            className="nara-btn-primary nara-buddy-settings-inline-btn"
                            disabled={!targetOnline || savingSection === `lifecycle:${confirmLifecycle}`}
                            onClick={() => void handleRunLifecycle(confirmLifecycle)}
                          >
                            {confirmLifecycle === 'resume'
                              ? t('buddy.settings.lifecycle.resume')
                              : t('buddy.settings.lifecycle.restart')}
                          </button>
                          <button
                            type="button"
                            className="nara-btn-secondary nara-buddy-settings-inline-btn"
                            onClick={() => setConfirmLifecycle(null)}
                          >
                            {t('buddy.settings.cancel')}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="nara-btn-secondary nara-buddy-settings-btn"
                          disabled={!targetOnline}
                          onClick={() =>
                            setConfirmLifecycle(
                              snapshot.capabilities.canResume ? 'resume' : 'restart',
                            )
                          }
                        >
                          {snapshot.capabilities.canResume ? (
                            <Play size={13} aria-hidden="true" />
                          ) : (
                            <RotateCcw size={13} aria-hidden="true" />
                          )}
                          <span>
                            {snapshot.capabilities.canResume
                              ? t('buddy.settings.lifecycle.resume')
                              : t('buddy.settings.lifecycle.restart')}
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {snapshot.capabilities.canDelete && (
                  <div className="nara-settings-card nara-buddy-danger-card">
                    <div className="nara-settings-card-head nara-buddy-danger-head">
                      {t('buddy.settings.lifecycle.delete')}
                    </div>
                    <div className="nara-buddy-form-body">
                      <p className="nara-buddy-danger-desc">
                        {snapshot.capabilities.canKeepLocalProjectOnDelete && deleteKeepLocalProject
                          ? t('buddy.settings.lifecycle.deleteDescKeepProject', {
                              name: snapshot.profile.name,
                            })
                          : snapshot.capabilities.mode === 'resource' &&
                              !snapshot.capabilities.canKeepLocalProjectOnDelete
                            ? t('buddy.settings.lifecycle.deleteDescLegacy')
                            : t('buddy.settings.lifecycle.deleteDesc', {
                                name: snapshot.profile.name,
                              })}
                      </p>
                      {snapshot.capabilities.canKeepLocalProjectOnDelete && (
                        <label className="nara-action-modal-check nara-buddy-danger-check">
                          <input
                            type="checkbox"
                            checked={deleteKeepLocalProject}
                            disabled={!targetOnline || savingSection === 'lifecycle:delete'}
                            onChange={(e) => setDeleteKeepLocalProject(e.target.checked)}
                          />
                          <span
                            className={`nara-checkbox-box ${deleteKeepLocalProject ? 'checked' : ''}`}
                            aria-hidden="true"
                          >
                            {deleteKeepLocalProject && <Check size={12} strokeWidth={2.75} />}
                          </span>
                          <span>{t('buddy.settings.lifecycle.keepLocalProject')}</span>
                        </label>
                      )}
                      <div className="nara-buddy-settings-actions">
                        {confirmLifecycle === 'delete' ? (
                          <div className="nara-buddy-inline-confirm">
                            <span>
                              {t('buddy.settings.lifecycle.deleteConfirmTitle', {
                                name: snapshot.profile.name,
                              })}
                            </span>
                            <button
                              type="button"
                              className="nara-btn-danger nara-buddy-settings-inline-btn"
                              disabled={!targetOnline || savingSection === 'lifecycle:delete'}
                              onClick={() => void handleRunLifecycle('delete')}
                            >
                              {savingSection === 'lifecycle:delete' ? (
                                <span className="nara-working-light" aria-hidden="true" />
                              ) : (
                                <Trash2 size={13} aria-hidden="true" />
                              )}
                              <span>{t('buddy.settings.lifecycle.deleteConfirm')}</span>
                            </button>
                            <button
                              type="button"
                              className="nara-btn-secondary nara-buddy-settings-inline-btn"
                              disabled={savingSection === 'lifecycle:delete'}
                              onClick={() => setConfirmLifecycle(null)}
                            >
                              {t('buddy.settings.cancel')}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="nara-btn-danger nara-buddy-settings-btn"
                            disabled={!targetOnline || savingSection === 'lifecycle:delete'}
                            onClick={() => setConfirmLifecycle('delete')}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            <span>{t('buddy.settings.lifecycle.delete')}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        ))}
    </OverlayPanelModal>
  );
}

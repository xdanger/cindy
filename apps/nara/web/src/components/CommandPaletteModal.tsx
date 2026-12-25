import { Users, UserPlus } from 'lucide-react';
import { resolveBotGroupTitle, type UnifiedBotGroup } from '../net/botGroups';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useSyncExternalStore,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Clock,
  ExternalLink,
  FolderClosed,
  Folders,
  Gauge,
  GitFork,
  Keyboard,
  Link2,
  ListChecks,
  Mail,
  MailOpen,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Search,
  Settings,
  Share2,
  SquarePen,
  SunMoon,
  Tag,
  Trash2,
  X,
  Activity,
} from 'lucide-react';
import { normalizeSearchText } from '@cindy/maker-shared/search-text';
import { api } from '../api';
import type { DisplayShortcuts } from '../app/types';
import { listNumberTargets, subscribeNumberTargets } from '../numberShortcutTargets';
import { NUMBER_SHORTCUT_SLOTS, formatShortcutForDisplay } from '../shortcuts';
import { buildHighlightSegments, findTermMatchIndices } from '../conversationSearch';
import { formatThreadDisplayTitle, useI18n, type MessageKey } from '../i18n';
import { isImeComposing } from '../ime';
import { isBuddyMainThread } from '../net/buddies';
import { isOrcaWorkerThread } from '../orca';
import { projectPluginPageThreads } from '../pluginPageActivity';
import { formatRelativeScheduleTime } from '../schedules';
import { resolveThreadMenuCapabilities } from '../threadContextMenuModel';
import {
  NO_PROJECT_KEY,
  deriveThreadProject,
  getThreadRecencyTimestamp,
  groupThreadsByProject,
} from '../threadFilters';
import type { BuddyProfile, UnifiedThread } from '../types';
import { BuddyAvatar } from './BuddyAvatar';
import { ThreadCrystal } from './ThreadCrystal';
import { useModalFocusScope } from './useModalFocusScope';

export type PaletteStatusTab = 'active' | 'archived' | 'all';

interface PaletteEntry {
  id: string;
  section: 'projects' | 'threads' | 'commands';
  label: string;
  subtitle?: string;
  meta?: string;
  keywords?: string;
  shortcut?: string;
  icon: ReactNode;
  projectKey?: string;
  archived?: boolean;
  run: () => void;
}

interface PaletteProjectScope {
  projectKey: string;
  label: string;
}

export interface CommandPaletteModalProps {
  open: boolean;
  isMac: boolean;
  isMobile: boolean;
  threads: readonly UnifiedThread[];
  statusMode: 'active' | 'archived';
  activeThread: UnifiedThread | null;
  canToggleRightSidebar: boolean;
  canCreateThread: boolean;
  canCloseFeatureTab: boolean;
  canRenameActiveThread: boolean;
  buddies: readonly BuddyProfile[];
  activeBuddyId: string | null;
  displayShortcuts: DisplayShortcuts;
  onClose: () => void;
  onOpenThread: (thread: UnifiedThread) => void;
  groups?:UnifiedBotGroup[];
  onGroup?:(group:UnifiedBotGroup)=>void;
  onBuddySettings?:(buddy:BuddyProfile)=>void;
  onSelectBuddy: (buddy: BuddyProfile) => void;
  creation?: import('../useBuddyCreation').CreationActions;
  onNewThread: () => void;
  onOpenSearch: () => void;
  onGoThreads: () => void;
  onGoAutomations: () => void;
  onGoProjects: () => void;
  onOpenStatus: () => void;
  onOpenUsage: () => void;
  onToggleSidebar: () => void;
  onToggleRightSidebar: () => void;
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
  onCycleTheme: () => void;
  onCloseFeatureTab: () => void;
  onArchiveToggleThread: (thread: UnifiedThread) => void;
  onTogglePinThread: (thread: UnifiedThread) => void;
  onSnoozeThread: (thread: UnifiedThread) => void;
  onEditTagsThread: (thread: UnifiedThread) => void;
  onRenameThread: (thread: UnifiedThread) => void;
  onForkThread: (thread: UnifiedThread) => void;
  onCopyThreadLink: (thread: UnifiedThread) => void;
  onOpenThreadInNewTab: (thread: UnifiedThread) => void;
  onShareThread: (thread: UnifiedThread) => void;
  onDeleteThread: (thread: UnifiedThread) => void;
  onMarkReadThread?: (thread: UnifiedThread) => void;
  onMarkUnreadThread?: (thread: UnifiedThread) => void;
  onSelectTasks?: () => void;
}

const MAX_LISTED_ENTRIES = 50;
const PALETTE_STATUS_TABS: readonly PaletteStatusTab[] = ['active', 'archived', 'all'];

interface PaletteQueryTerm {
  rawLower: string;
  normalized: string;
}

function matchesQuery(entry: PaletteEntry, terms: readonly PaletteQueryTerm[]): boolean {
  if (terms.length === 0) return true;
  const lower = `${entry.label} ${entry.subtitle ?? ''} ${entry.keywords ?? ''} ${entry.shortcut ?? ''}`.toLowerCase();
  if (terms.every((term) => lower.includes(term.rawLower))) return true;
  const normalized = normalizeSearchText(lower);
  const sameText = normalized === lower;
  return terms.every(
    (term) =>
      normalized.includes(term.normalized) ||
      (!sameText && lower.includes(term.normalized)) ||
      (term.rawLower !== term.normalized && lower.includes(term.rawLower)),
  );
}

function projectMatchRank(entry: PaletteEntry, terms: readonly PaletteQueryTerm[]): number {
  const lower = entry.label.toLowerCase();
  const first = terms[0];
  if (terms.every((term) => lower.includes(term.rawLower))) {
    return !first || lower.startsWith(first.rawLower) ? 0 : 1;
  }
  const normalized = normalizeSearchText(lower);
  const sameText = normalized === lower;
  if (
    terms.every(
      (term) =>
        normalized.includes(term.normalized) ||
        (!sameText && lower.includes(term.normalized)) ||
        (term.rawLower !== term.normalized && lower.includes(term.rawLower)),
    )
  ) {
    return !first || normalized.startsWith(first.normalized) || lower.startsWith(first.rawLower)
      ? 2
      : 3;
  }
  return 4;
}

function renderHighlightedText(text: string, terms: readonly string[]): ReactNode {
  if (terms.length === 0) return text;
  const segments = buildHighlightSegments(text, findTermMatchIndices(text, terms));
  if (segments.length <= 1 && !segments[0]?.matched) return text;
  return segments.map((seg, idx) =>
    seg.matched ? (
      <mark key={idx} className="nara-search-mark">
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

export function CommandPaletteModal({ open, ...props }: CommandPaletteModalProps) {
  if (!open) return null;
  return <CommandPaletteContent {...props} />;
}

function CommandPaletteContent({
  isMac,
  isMobile,
  threads,
  statusMode,
  activeThread,
  canToggleRightSidebar,
  canCreateThread,
  canCloseFeatureTab,
  canRenameActiveThread,
  buddies,
  activeBuddyId,
  displayShortcuts,
  onClose,
  onOpenThread,
  groups,
  onGroup,
  onBuddySettings,
  onSelectBuddy,
  creation,
  onNewThread,
  onOpenSearch,
  onGoThreads,
  onGoAutomations,
  onGoProjects,
  onOpenStatus,
  onOpenUsage,
  onToggleSidebar,
  onToggleRightSidebar,
  onOpenSettings,
  onOpenShortcuts,
  onCycleTheme,
  onCloseFeatureTab,
  onArchiveToggleThread,
  onTogglePinThread,
  onSnoozeThread,
  onEditTagsThread,
  onRenameThread,
  onForkThread,
  onCopyThreadLink,
  onOpenThreadInNewTab,
  onShareThread,
  onDeleteThread,
  onMarkReadThread,
  onMarkUnreadThread,
  onSelectTasks,
}: Omit<CommandPaletteModalProps, 'open'>) {
  const { t, tp,locale:paletteLocale } = useI18n();
  const translateTime = useCallback(
    (key: string, params?: Record<string, string | number>) => t(key as MessageKey, params),
    [t],
  );
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const restoreFocusRef = useRef(true);
  const scopeOriginRef = useRef<{ query: string; projectKey: string } | null>(null);
  const restoreProjectKeyRef = useRef<string | null>(null);
  const fetchedOtherModeRef = useRef(false);

  const otherMode: 'active' | 'archived' = statusMode === 'active' ? 'archived' : 'active';
  const [cachedOtherThreads, setCachedOtherThreads] = useState<UnifiedThread[]>(
    () => projectPluginPageThreads(api.getCachedThreads(otherMode)?.threads ?? []),
  );
  const [loadingOtherMode, setLoadingOtherMode] = useState(false);

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [projectScope, setProjectScope] = useState<PaletteProjectScope | null>(null);
  const [statusTab, setStatusTab] = useState<PaletteStatusTab>('active');

  const closePalette = useCallback(
    (restoreFocus: boolean) => {
      restoreFocusRef.current = restoreFocus;
      onClose();
    },
    [onClose],
  );

  useModalFocusScope(dialogRef, () => closePalette(true), inputRef, {
    restoreFocus: false,
    containFocus: true,
  });

  useEffect(
    () => () => {
      if (
        restoreFocusRef.current &&
        previousFocusRef.current &&
        previousFocusRef.current.isConnected
      ) {
        previousFocusRef.current.focus();
      }
    },
    [],
  );

  const mountedRef = useRef(true);
  const otherModeRef = useRef(otherMode);
  otherModeRef.current = otherMode;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    fetchedOtherModeRef.current = false;
    setCachedOtherThreads(projectPluginPageThreads(api.getCachedThreads(otherMode)?.threads ?? []));
    setLoadingOtherMode(false);
  }, [otherMode]);

  const needsOtherMode =
    (otherMode === 'archived' && statusTab !== 'active') ||
    (otherMode === 'active' && statusTab !== 'archived');

  useEffect(() => {
    if (!needsOtherMode || fetchedOtherModeRef.current) return;
    fetchedOtherModeRef.current = true;
    const requestedMode = otherMode;
    setLoadingOtherMode(true);
    void api
      .listThreads(requestedMode, 80, null, false)
      .then((res) => {
        if (!mountedRef.current || otherModeRef.current !== requestedMode) return;
        if (Array.isArray(res?.threads)) {
          setCachedOtherThreads(projectPluginPageThreads(res.threads));
        }
      })
      .catch(() => {
        if (mountedRef.current && otherModeRef.current === requestedMode) {
          fetchedOtherModeRef.current = false;
        }
      })
      .finally(() => {
        if (mountedRef.current && otherModeRef.current === requestedMode) {
          setLoadingOtherMode(false);
        }
      });
  }, [needsOtherMode, otherMode]);

  const commandsOnly = !projectScope && query.trimStart().startsWith('>');
  const projectsOnly = !projectScope && !commandsOnly && query.trimStart().startsWith('@');
  const rawQueryText = (
    commandsOnly
      ? query.replace(/^\s*>\s*/, '')
      : projectsOnly
        ? query.replace(/^\s*@\s*/, '')
        : query
  ).trim();
  const highlightTerms = useMemo(
    () => (rawQueryText ? rawQueryText.split(/\s+/).filter(Boolean) : []),
    [rawQueryText],
  );
  const queryTerms = useMemo<PaletteQueryTerm[]>(
    () =>
      highlightTerms.map((term) => {
        const rawLower = term.toLowerCase();
        return { rawLower, normalized: normalizeSearchText(rawLower) };
      }),
    [highlightTerms],
  );

  const allThreads = useMemo(() => {
    const merged = new Map<string, UnifiedThread>();
    const add = (th: UnifiedThread) => {
      if ((isOrcaWorkerThread(th) && th.status !== 'archived') || th.isBuddyThread) return;
      if (!merged.has(th.id)) merged.set(th.id, th);
    };
    for (const th of threads) add(th);
    for (const th of cachedOtherThreads) add(th);
    return [...merged.values()].sort(
      (a, b) => getThreadRecencyTimestamp(b) - getThreadRecencyTimestamp(a),
    );
  }, [threads, cachedOtherThreads]);

  const activeThreads = useMemo(
    () => allThreads.filter((th) => th.status !== 'archived'),
    [allThreads],
  );

  const projectEntries = useMemo<PaletteEntry[]>(() => {
    if (commandsOnly || projectScope) return [];
    const groups = groupThreadsByProject(activeThreads).filter(
      (group) => group.hasProject && group.key !== NO_PROJECT_KEY,
    );
    return groups.map((group) => {
      const latestTs = group.threads.reduce(
        (max, th) => Math.max(max, getThreadRecencyTimestamp(th)),
        0,
      );
      const countText = tp(
        group.threads.length,
        'projects.threadCountOne',
        'projects.threadCountOther',
        { count: group.threads.length },
      );
      return {
        id: `project:${group.key}`,
        section: 'projects',
        label: group.label,
        subtitle: countText,
        meta:
          latestTs > 0
            ? (formatRelativeScheduleTime(latestTs, translateTime) ?? undefined)
            : undefined,
        keywords: group.fullPath ?? undefined,
        icon: <FolderClosed size={15} />,
        projectKey: group.key,
        run: () => undefined,
      };
    });
  }, [activeThreads, commandsOnly, projectScope, t, tp]);

  const threadEntries = useMemo<PaletteEntry[]>(() => {
    const scoped = projectScope
      ? allThreads.filter((th) => deriveThreadProject(th).key === projectScope.projectKey)
      : allThreads;
    return scoped.map((th) => {
      const archived = th.status === 'archived';
      const title = formatThreadDisplayTitle(th.title, t);
      const project = deriveThreadProject(th);
      const ts = getThreadRecencyTimestamp(th);
      const tagKeywords = th.tags?.map((tag) => tag.name).join(' ') ?? '';
      return {
        id: `thread:${th.id}`,
        section: 'threads',
        label: title,
        subtitle: projectScope || !project.hasProject ? undefined : project.label,
        meta: ts > 0 ? (formatRelativeScheduleTime(ts, translateTime) ?? undefined) : undefined,
        keywords: `${th.preview ?? ''} ${tagKeywords} ${th.workingDir ?? ''}`,
        icon: archived ? (
          <Archive size={15} />
        ) : (
          <ThreadCrystal running={th.running} size={15} />
        ),
        archived,
        run: () => onOpenThread(th),
      };
    });
  }, [allThreads, onOpenThread, projectScope, t]);

  const buddySlots = useSyncExternalStore(subscribeNumberTargets, () => listNumberTargets('buddy'));
  const commandEntries = useMemo<PaletteEntry[]>(() => {
    const entries: PaletteEntry[] = [];

    if (creation)
      for (const kind of ['buddy', 'group'] as const) {
        if (creation[kind])
          entries.push({
            id: 'create:' + kind,
            section: 'commands',
            label: t(`buddy.create.${kind}`),
            keywords: kind,
            icon: kind === 'buddy' ? <UserPlus size={16} /> : <Users size={16} />,
            run: () => creation.open(kind),
          });
      }
    if (canCreateThread) {
      entries.push({
        id: 'cmd:new-thread',
        section: 'commands',
        label: t('shortcuts.action.newThread.label'),
        subtitle: t('shortcuts.action.newThread.desc'),
        keywords: 'new thread task create compose',
        shortcut: displayShortcuts.newThread,
        icon: <SquarePen size={15} />,
        run: onNewThread,
      });
    }

    entries.push({
      id: 'cmd:search-threads',
      section: 'commands',
      label: t('shortcuts.action.searchThreads.label'),
      subtitle: t('shortcuts.action.searchThreads.desc'),
      keywords: 'search find messages fulltext threads',
      shortcut: displayShortcuts.searchThreads,
      icon: <Search size={15} />,
      run: onOpenSearch,
    });

    for(const group of groups??[]){
      const label=resolveBotGroupTitle(group,paletteLocale);
      entries.push({id:'group:'+group.id,section:'commands',label,keywords:label,icon:<span>#</span>,run:()=>onGroup?.(group)});
    }
    for (const buddy of buddies) {
      const slot = buddySlots.findIndex((item) => item.key === 'buddy:' + buddy.id);
      entries.push({
        id: `cmd:buddy:${buddy.id}`,
        section: 'commands',
        label: buddy.name,
        subtitle: t('nav.buddies'),
        keywords: `buddy assistant ${buddy.name}`,
        shortcut:
          slot >= 0 && slot < NUMBER_SHORTCUT_SLOTS
            ? formatShortcutForDisplay(`Alt+${slot + 1}`, isMac)
            : undefined,
        icon: <BuddyAvatar buddy={buddy} size={16} />,
        run: () => onSelectBuddy(buddy),
      });
    }

    if(onBuddySettings)for(const buddy of buddies){
      entries.push({id:'settings:'+buddy.id,section:'commands',label:t('buddy.settings.openFor',{name:buddy.name}),keywords:buddy.name,icon:<BuddyAvatar buddy={buddy} size={16}/>,run:()=>onBuddySettings(buddy)});
    }
    entries.push(
      {
        id: 'cmd:go-threads',
        section: 'commands',
        label: t('shortcuts.action.goThreads.label'),
        subtitle: t('shortcuts.action.goThreads.desc'),
        keywords: 'threads tasks list workspace',
        shortcut: displayShortcuts.goThreads,
        icon: <MessageSquare size={15} />,
        run: onGoThreads,
      },
      {
        id: 'cmd:go-automations',
        section: 'commands',
        label: t('shortcuts.action.goAutomations.label'),
        subtitle: t('shortcuts.action.goAutomations.desc'),
        keywords: 'automations schedule cron',
        shortcut: displayShortcuts.goAutomations,
        icon: <Clock size={15} />,
        run: onGoAutomations,
      },
      {
        id: 'cmd:go-projects',
        section: 'commands',
        label: t('shortcuts.action.goProjects.label'),
        subtitle: t('shortcuts.action.goProjects.desc'),
        keywords: 'projects folders workdirs',
        shortcut: displayShortcuts.goProjects,
        icon: <Folders size={15} />,
        run: onGoProjects,
      },
      {
        id: 'cmd:go-status',
        section: 'commands',
        label: t('shortcuts.action.goStatus.label'),
        subtitle: t('shortcuts.action.goStatus.desc'),
        keywords: 'status devices sync logs diagnostics',
        shortcut: displayShortcuts.goStatus,
        icon: <Activity size={15} />,
        run: onOpenStatus,
      },
      {
        id: 'cmd:go-usage',
        section: 'commands',
        label: t('nav.usage'),
        keywords: 'usage quota tokens billing cost',
        icon: <Gauge size={15} />,
        run: onOpenUsage,
      },
      {
        id: 'cmd:toggle-sidebar',
        section: 'commands',
        label: t('shortcuts.action.toggleSidebar.label'),
        subtitle: t('shortcuts.action.toggleSidebar.desc'),
        keywords: 'sidebar panel toggle left',
        shortcut: displayShortcuts.toggleSidebar,
        icon: <PanelLeft size={15} />,
        run: onToggleSidebar,
      },
    );

    if (canToggleRightSidebar) {
      entries.push({
        id: 'cmd:toggle-right-sidebar',
        section: 'commands',
        label: t('shortcuts.action.toggleRightSidebar.label'),
        subtitle: t('shortcuts.action.toggleRightSidebar.desc'),
        keywords: 'details right sidebar panel files',
        shortcut: displayShortcuts.toggleRightSidebar,
        icon: <PanelRight size={15} />,
        run: onToggleRightSidebar,
      });
    }

    if (canCloseFeatureTab) {
      entries.push({
        id: 'cmd:close-tab',
        section: 'commands',
        label: t('shortcuts.action.closeTab.label'),
        subtitle: t('shortcuts.action.closeTab.desc'),
        keywords: 'close tab panel',
        shortcut: displayShortcuts.closeTab,
        icon: <X size={15} />,
        run: onCloseFeatureTab,
      });
    }

    if (activeThread) {
      const isMainBuddyThread = buddies.some((buddy) => isBuddyMainThread(buddy, activeThread.id));
      const caps = resolveThreadMenuCapabilities(activeThread, {
        isMainBuddyThread,
      });
      if ((caps.canArchive || caps.canUnarchive) && !caps.writesBlocked) {
        entries.push({
          id: 'cmd:archive-thread',
          section: 'commands',
          label: caps.canUnarchive ? t('threadMenu.unarchive') : t('threadMenu.archive'),
          keywords: 'archive unarchive restore thread task',
          icon: caps.canUnarchive ? <ArchiveRestore size={15} /> : <Archive size={15} />,
          run: () => onArchiveToggleThread(activeThread),
        });
      }
      if (caps.canPin && !caps.writesBlocked) {
        entries.push({
          id: 'cmd:pin-thread',
          section: 'commands',
          label: activeThread.pinned ? t('threadMenu.unpin') : t('threadMenu.pin'),
          keywords: 'pin unpin star thread',
          icon: activeThread.pinned ? <PinOff size={15} /> : <Pin size={15} />,
          run: () => onTogglePinThread(activeThread),
        });
      }
      const markThread = onMarkReadThread ?? onMarkUnreadThread;
      if (markThread) {
        entries.push({
          id: 'cmd:mark-thread',
          section: 'commands',
          label: onMarkReadThread ? t('threadMenu.markRead') : t('threadMenu.markUnread'),
          keywords: 'mark read unread seen',
          icon: onMarkReadThread ? <MailOpen size={15} /> : <Mail size={15} />,
          run: () => markThread(activeThread),
        });
      }
      if (caps.canSnooze && !caps.writesBlocked) {
        entries.push({
          id: 'cmd:snooze-thread',
          section: 'commands',
          label: t('threadMenu.snooze.title'),
          keywords: 'snooze remind later',
          icon: <Clock size={15} />,
          run: () => onSnoozeThread(activeThread),
        });
      }
      if (caps.canTag && !caps.writesBlocked) {
        entries.push({
          id: 'cmd:tags-thread',
          section: 'commands',
          label: t('tags.manageTitle'),
          keywords: 'tags label organize',
          icon: <Tag size={15} />,
          run: () => onEditTagsThread(activeThread),
        });
      }
      if (caps.canRename && !caps.writesBlocked && canRenameActiveThread) {
        entries.push({
          id: 'cmd:rename-thread',
          section: 'commands',
          label: t('threadMenu.rename.action'),
          keywords: 'rename title edit thread',
          icon: <Pencil size={15} />,
          run: () => onRenameThread(activeThread),
        });
      }
      if (caps.canFork && !caps.writesBlocked) {
        entries.push({
          id: 'cmd:fork-thread',
          section: 'commands',
          label: t('threadMenu.fork'),
          keywords: 'fork branch clone duplicate thread',
          icon: <GitFork size={15} />,
          run: () => onForkThread(activeThread),
        });
      }
      entries.push(
        {
          id: 'cmd:copy-link',
          section: 'commands',
          label: t('threadMenu.copyLink'),
          keywords: 'copy link url share',
          icon: <Link2 size={15} />,
          run: () => onCopyThreadLink(activeThread),
        },
        {
          id: 'cmd:open-new-tab',
          section: 'commands',
          label: t('threadMenu.openInNewTab'),
          keywords: 'open new tab window',
          icon: <ExternalLink size={15} />,
          run: () => onOpenThreadInNewTab(activeThread),
        },
      );
      if (caps.canShare && !caps.writesBlocked) {
        entries.push({
          id: 'cmd:share-thread',
          section: 'commands',
          label: t('threadMenu.share.title'),
          keywords: 'share invite collaborators',
          icon: <Share2 size={15} />,
          run: () => onShareThread(activeThread),
        });
      }
      if (caps.canDelete && !caps.writesBlocked) {
        entries.push({
          id: 'cmd:delete-thread',
          section: 'commands',
          label: t('threadMenu.delete'),
          keywords: 'delete remove trash thread',
          icon: <Trash2 size={15} />,
          run: () => onDeleteThread(activeThread),
        });
      }
    }

    if (onSelectTasks) {
      entries.push({
        id: 'cmd:select-tasks',
        section: 'commands',
        label: t('taskBulk.select'),
        keywords: 'select multiple bulk archive tasks',
        icon: <ListChecks size={15} />,
        run: onSelectTasks,
      });
    }

    entries.push(
      {
        id: 'cmd:open-settings',
        section: 'commands',
        label: t('shortcuts.action.openPreferences.label'),
        subtitle: t('shortcuts.action.openPreferences.desc'),
        keywords: 'settings preferences config',
        shortcut: displayShortcuts.openPreferences,
        icon: <Settings size={15} />,
        run: onOpenSettings,
      },
      {
        id: 'cmd:open-shortcuts',
        section: 'commands',
        label: t('shortcuts.action.openShortcuts.label'),
        subtitle: t('shortcuts.action.openShortcuts.desc'),
        keywords: 'keyboard shortcuts keybindings customize',
        shortcut: displayShortcuts.openShortcuts,
        icon: <Keyboard size={15} />,
        run: onOpenShortcuts,
      },
      {
        id: 'cmd:cycle-theme',
        section: 'commands',
        label: t('shortcuts.action.cycleTheme.label'),
        subtitle: t('shortcuts.action.cycleTheme.desc'),
        keywords: 'theme appearance light dark system',
        shortcut: displayShortcuts.cycleTheme,
        icon: <SunMoon size={15} />,
        run: onCycleTheme,
      },
    );

    return entries;
  }, [
    paletteLocale,activeBuddyId,buddySlots,isMac,
    activeThread,
    buddies,
    canCloseFeatureTab,
    canCreateThread,
    canRenameActiveThread,
    canToggleRightSidebar,
    displayShortcuts,
    onArchiveToggleThread,
    onCloseFeatureTab,
    onCopyThreadLink,
    onCycleTheme,
    onDeleteThread,
    onEditTagsThread,
    onForkThread,
    onGoAutomations,
    onGoProjects,
    onGoThreads,
    onMarkReadThread,
    onMarkUnreadThread,
    onSelectTasks,
    creation,
    onNewThread,
    onOpenSearch,
    onOpenSettings,
    onOpenShortcuts,
    onOpenStatus,
    onOpenThreadInNewTab,
    onOpenUsage,
    onRenameThread,
    groups,onGroup,onBuddySettings,onSelectBuddy,
    onShareThread,
    onSnoozeThread,
    onTogglePinThread,
    onToggleRightSidebar,
    onToggleSidebar,
    t,
  ]);

  const statusCounts = useMemo(() => {
    let active = 0;
    let archived = 0;
    for (const entry of threadEntries) {
      if (!matchesQuery(entry, queryTerms)) continue;
      if (entry.archived) archived += 1;
      else active += 1;
    }
    return { active, archived, all: active + archived };
  }, [queryTerms, threadEntries]);

  const visibleThreadEntries = useMemo(() => {
    if (statusTab === 'archived') return threadEntries.filter((entry) => entry.archived);
    if (statusTab === 'all') return threadEntries;
    return threadEntries.filter((entry) => !entry.archived);
  }, [statusTab, threadEntries]);

  const filteredItems = useMemo(() => {
    const matchThreads = () => visibleThreadEntries.filter((entry) => matchesQuery(entry, queryTerms));
    const matchProjects = () =>
      projectEntries
        .filter((entry) => matchesQuery(entry, queryTerms))
        .map((entry, order) => ({ entry, order, rank: projectMatchRank(entry, queryTerms) }))
        .sort((a, b) => a.rank - b.rank || a.order - b.order)
        .map(({ entry }) => entry);

    if (projectScope) return matchThreads().slice(0, MAX_LISTED_ENTRIES);
    if (projectsOnly) return matchProjects().slice(0, MAX_LISTED_ENTRIES);

    const matchedProjects =
      commandsOnly || statusTab === 'archived' || queryTerms.length === 0
        ? []
        : matchProjects().slice(0, 3);
    const matchedThreads = commandsOnly
      ? []
      : matchThreads().slice(
          0,
          statusTab === 'archived' ? MAX_LISTED_ENTRIES : queryTerms.length > 0 ? 12 : 6,
        );
    const matchedCommands =
      statusTab === 'archived' && !commandsOnly
        ? []
        : commandEntries
            .filter((entry) => matchesQuery(entry, queryTerms))
            .slice(0, commandsOnly || queryTerms.length > 0 ? 30 : 8);
    return [...matchedProjects, ...matchedThreads, ...matchedCommands];
  }, [
    commandEntries,
    commandsOnly,
    projectEntries,
    projectScope,
    projectsOnly,
    queryTerms,
    statusTab,
    visibleThreadEntries,
  ]);

  const filteredItemsRef = useRef(filteredItems);
  filteredItemsRef.current = filteredItems;

  useEffect(() => {
    const restoreKey = restoreProjectKeyRef.current;
    restoreProjectKeyRef.current = null;
    const restoredIndex = restoreKey
      ? filteredItemsRef.current.findIndex((item) => item.projectKey === restoreKey)
      : -1;
    setActiveIndex(Math.max(restoredIndex, 0));
  }, [query, commandsOnly, projectScope, statusTab]);

  useEffect(() => {
    if (activeIndex >= filteredItems.length && filteredItems.length > 0) {
      setActiveIndex(filteredItems.length - 1);
    }
  }, [activeIndex, filteredItems.length]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-palette-index="${activeIndex}"]`);
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex]);

  const enterProject = useCallback(
    (entry: PaletteEntry) => {
      if (!entry.projectKey) return;
      scopeOriginRef.current = { query, projectKey: entry.projectKey };
      setProjectScope({ projectKey: entry.projectKey, label: entry.label });
      setQuery('');
      inputRef.current?.focus();
    },
    [query],
  );

  const exitProject = useCallback(() => {
    const origin = scopeOriginRef.current;
    scopeOriginRef.current = null;
    restoreProjectKeyRef.current = origin?.projectKey ?? null;
    setProjectScope(null);
    setQuery(origin?.query ?? '');
    inputRef.current?.focus();
  }, []);

  const executeEntry = useCallback(
    (entry: PaletteEntry | undefined) => {
      if (!entry) return;
      if (entry.projectKey) {
        enterProject(entry);
        return;
      }
      closePalette(false);
      window.requestAnimationFrame(() => {
        entry.run();
      });
    },
    [closePalette, enterProject],
  );

  const showStatusTabs = !commandsOnly && !projectsOnly;

  const switchStatusTab = useCallback((direction: 1 | -1) => {
    setStatusTab((previous) => {
      const nextIndex = Math.min(
        Math.max(PALETTE_STATUS_TABS.indexOf(previous) + direction, 0),
        PALETTE_STATUS_TABS.length - 1,
      );
      return PALETTE_STATUS_TABS[nextIndex] ?? previous;
    });
    setActiveIndex(0);
  }, []);

  const handleStatusSwitchKeyDown = (event: ReactKeyboardEvent<HTMLElement>): boolean => {
    if (!showStatusTabs || isImeComposing(event)) return false;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return false;
    if (event.altKey || event.shiftKey) return false;
    const modifierPressed = isMac ? event.metaKey : event.ctrlKey;
    if (!modifierPressed) return false;
    event.preventDefault();
    event.stopPropagation();
    switchStatusTab(event.key === 'ArrowRight' ? 1 : -1);
    return true;
  };

  const activeEntry = filteredItems[activeIndex];
  const activeIsProject = Boolean(activeEntry?.projectKey);
  const sectionLabels: Record<PaletteEntry['section'], string> = {
    projects: t('palette.section.projects'),
    threads: t('palette.section.threads'),
    commands: t('palette.section.commands'),
  };
  const statusTabLabels: Record<PaletteStatusTab, string> = {
    active: t('palette.statusActive'),
    archived: t('palette.statusArchived'),
    all: t('palette.statusAll'),
  };
  const placeholder = projectScope
    ? t('palette.projectPlaceholder', { project: projectScope.label })
    : commandsOnly
      ? t('palette.commandsPlaceholder')
      : t('palette.placeholder');
  const emptyText = projectScope
    ? t('palette.emptyProjectThreads')
    : projectsOnly
      ? t('palette.emptyProjects')
      : t('palette.empty');

  const listboxId = useId();
  const activeOptionId =
    filteredItems.length > 0 && activeIndex >= 0 && activeIndex < filteredItems.length
      ? `${listboxId}-opt-${activeIndex}`
      : undefined;

  return (
    <div
      className="nara-modal-backdrop nara-palette-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closePalette(true);
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('palette.title')}
        data-testid="command-palette-dialog"
        className="nara-palette-card"
        onKeyDown={(event) => {
          handleStatusSwitchKeyDown(event);
          if (event.key === 'Enter') event.stopPropagation();
        }}
      >
        <div className="nara-palette-head">
          <div className="nara-palette-input-shell">
            {projectScope ? (
              <span className="nara-palette-scope-chip">
                <FolderClosed size={12} aria-hidden="true" />
                <span className="nara-palette-scope-label">{projectScope.label}</span>
                <button
                  type="button"
                  tabIndex={-1}
                  className="nara-palette-scope-exit"
                  aria-label={t('palette.exitProject', { project: projectScope.label })}
                  title={t('palette.exitProject', { project: projectScope.label })}
                  onClick={exitProject}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ) : (
              <Search size={15} className="nara-palette-search-icon" aria-hidden="true" />
            )}
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={true}
              aria-controls={listboxId}
              aria-autocomplete="list"
              aria-activedescendant={activeOptionId}
              className="nara-palette-input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={placeholder}
              aria-label={t('palette.title')}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (handleStatusSwitchKeyDown(event)) return;
                const hasModifier = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
                const input = inputRef.current;
                const caretAtEnd =
                  Boolean(input) &&
                  input!.selectionStart === input!.value.length &&
                  input!.selectionEnd === input!.value.length;
                if (
                  activeEntry?.projectKey &&
                  !hasModifier &&
                  (event.key === 'Tab' || (event.key === 'ArrowRight' && caretAtEnd))
                ) {
                  event.preventDefault();
                  enterProject(activeEntry);
                  return;
                }
                if (
                  projectScope &&
                  event.key === 'Tab' &&
                  event.shiftKey &&
                  !event.altKey &&
                  !event.ctrlKey &&
                  !event.metaKey
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  exitProject();
                  return;
                }
                if (
                  projectScope &&
                  query === '' &&
                  !hasModifier &&
                  (event.key === 'Backspace' || event.key === 'ArrowLeft')
                ) {
                  event.preventDefault();
                  exitProject();
                  return;
                }
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  if (filteredItems.length > 0) {
                    setActiveIndex((prev) => (prev + 1) % filteredItems.length);
                  }
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  if (filteredItems.length > 0) {
                    setActiveIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
                  }
                  return;
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                  executeEntry(filteredItems[activeIndex]);
                }
              }}
            />
            {query && (
              <button
                type="button"
                tabIndex={-1}
                className="nara-icon-btn nara-palette-clear-btn"
                aria-label={t('threads.clearSearch')}
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
            {isMobile && (
              <button
                type="button"
                className="nara-icon-btn nara-palette-close-btn"
                aria-label={t('palette.footerClose')}
                onClick={() => closePalette(true)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            )}
          </div>

          {showStatusTabs && (
            <div className="nara-palette-tabs-row">
              <div
                className="nara-palette-tabs"
                role="tablist"
                aria-label={t('palette.statusAria')}
              >
                {PALETTE_STATUS_TABS.map((tab) => {
                  const selected = statusTab === tab;
                  return (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={`nara-palette-tab ${selected ? 'active' : ''}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setStatusTab(tab);
                        setActiveIndex(0);
                      }}
                    >
                      <span>{statusTabLabels[tab]}</span>
                      {queryTerms.length > 0 && (
                        <span className="nara-palette-tab-count">{statusCounts[tab]}</span>
                      )}
                    </button>
                  );
                })}
              </div>
              {loadingOtherMode && (
                <span className="nara-palette-loading">
                  <span className="nara-search-pulse" aria-hidden="true" />
                  <span>{t('palette.loadingArchived')}</span>
                </span>
              )}
            </div>
          )}
        </div>

        <div ref={listRef} id={listboxId} className="nara-palette-list" role="listbox">
          {filteredItems.length === 0 ? (
            <div className="nara-palette-empty">{emptyText}</div>
          ) : (
            filteredItems.map((item, index) => {
              const isSelected = index === activeIndex;
              const startsSection =
                index === 0 || filteredItems[index - 1]!.section !== item.section;
              return (
                <div key={item.id}>
                  {startsSection && (
                    <div
                      className={`nara-palette-section ${index > 0 ? 'has-divider' : ''}`}
                    >
                      {sectionLabels[item.section]}
                    </div>
                  )}
                  <button
                    type="button"
                    id={`${listboxId}-opt-${index}`}
                    role="option"
                    aria-selected={isSelected}
                    data-palette-index={index}
                    className={`nara-palette-row ${isSelected ? 'selected' : ''}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onFocus={() => setActiveIndex(index)}
                    onKeyDown={(event) => {
                      if (isImeComposing(event)) return;
                      const plainKey = !(
                        event.altKey ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.shiftKey
                      );
                      if (
                        plainKey &&
                        item.projectKey &&
                        (event.key === 'Tab' || event.key === 'ArrowRight')
                      ) {
                        event.preventDefault();
                        enterProject(item);
                        return;
                      }
                      if (
                        plainKey &&
                        projectScope &&
                        query === '' &&
                        (event.key === 'Backspace' || event.key === 'ArrowLeft')
                      ) {
                        event.preventDefault();
                        exitProject();
                        return;
                      }
                      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                      const direction = event.key === 'ArrowDown' ? 1 : -1;
                      const nextIndex =
                        (index + direction + filteredItems.length) % filteredItems.length;
                      event.preventDefault();
                      listRef.current
                        ?.querySelector<HTMLButtonElement>(`[data-palette-index="${nextIndex}"]`)
                        ?.focus();
                    }}
                    onClick={() => executeEntry(item)}
                  >
                    <span className="nara-palette-row-icon" aria-hidden="true">
                      {item.icon}
                    </span>
                    <span className="nara-palette-row-body">
                      <span className="nara-palette-row-label">
                        {renderHighlightedText(item.label, highlightTerms)}
                      </span>
                      {(item.subtitle || item.meta) && (
                        <span className="nara-palette-row-meta">
                          {[item.subtitle, item.meta].filter(Boolean).join(' · ')}
                        </span>
                      )}
                    </span>
                    {item.projectKey ? (
                      <span className="nara-palette-row-project-cue" aria-hidden="true">
                        {isSelected && <kbd className="nara-kbd">↵</kbd>}
                        <ChevronRight size={14} />
                      </span>
                    ) : item.shortcut ? (
                      <kbd className="nara-kbd">{item.shortcut}</kbd>
                    ) : null}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="nara-palette-footer">
          <div className="nara-palette-footer-hints">
            <span className="nara-palette-hint">
              <kbd className="nara-kbd">↑</kbd>
              <kbd className="nara-kbd">↓</kbd>
              <span>{t('palette.footerNavigate')}</span>
            </span>
            <span className="nara-palette-hint">
              <kbd className="nara-kbd">↵</kbd>
              <span>
                {activeIsProject ? t('palette.footerOpenProject') : t('palette.footerRun')}
              </span>
            </span>
            {projectScope && (
              <span className="nara-palette-hint">
                <kbd className="nara-kbd">⌫</kbd>
                <span>{t('palette.footerBack')}</span>
              </span>
            )}
            {showStatusTabs && (
              <span className="nara-palette-hint">
                <kbd className="nara-kbd">{isMac ? '⌘←' : 'Ctrl+←'}</kbd>
                <kbd className="nara-kbd">{isMac ? '⌘→' : 'Ctrl+→'}</kbd>
                <span>{t('palette.footerSwitch')}</span>
              </span>
            )}
            <button
              type="button"
              className="nara-palette-footer-close"
              onClick={() => closePalette(true)}
            >
              <kbd className="nara-kbd">Esc</kbd>
              <span>{t('palette.footerClose')}</span>
            </button>
          </div>
          {!commandsOnly && !projectScope && (
            <span className="nara-palette-prefix-hint">{t('palette.prefixHint')}</span>
          )}
        </div>
      </div>
    </div>
  );
}

import {
  Fragment,
  createContext,
  isValidElement,
  useContext,
  type ReactNode,
} from 'react';
import {
  Activity,
  Archive,
  Bot,
  Clock,
  Folders,
  Gauge,
  Home,
  MessageSquare,
  Puzzle,
  Settings,
} from 'lucide-react';
import {
  formatAutomationDisplayName,
  formatThreadDisplayTitle,
  useI18n,
  type MessageKey,
} from '../i18n';
import {
  ArchivedThreadLookupContext,
  BuddyLookupContext,
  KnownThreadLookupContext,
} from '../messageLinks';
import { BUILTIN_CINDY_BUDDY_ID } from '../net/buddies';
import {
  getOrcaWorkerRouteIds,
  readOrcaWorkerIdentity,
  resolveOrcaLeadThreadKeyForWorker,
  resolveWorkerThreadKey,
  type NaraOrcaTeamWorker,
} from '../orca';
import { formatOrcaWorkerName, type OrcaWorkerNameSource } from '../orcaWorkerName';
import { buildProjects, type ProjectSummary } from '../projects';
import {
  isHashOnlyHref,
  resolveBuddyFromRoute,
  resolveBuddyRouteThreadId,
  resolveInternalNaraLink,
  type BuddySettingsSection,
  type InternalNaraLink,
  type SettingsSection,
  type StatusTab,
} from '../router';
import { linkedTaskStatus, type LinkedTaskStatus } from '../startedTasks';
import { parseThreadKey } from '../threadKey';
import {
  parseFeatureTabFromId,
  type ThreadFeatureTab,
  type ThreadTabsMap,
} from '../threadTabs';
import type {
  BuddyProfile,
  RunnerDevice,
  RunnerProjectCatalog,
  UnifiedSchedule,
  UnifiedThread,
} from '../types';
import { BuddyAvatar } from './BuddyAvatar';
import { NaraLink } from './NaraLink';
import { LinkedPrBody, useLinkedPr, usePrLinkTitle } from './PrMarks';
import { ProjectIcon } from './ProjectIcon';
import { ThreadCrystal } from './ThreadCrystal';
import { featureTabLabel } from './thread/types';

export interface ResolvedInternalThread {
  thread: UnifiedThread;
  live: boolean;
}

export interface ResolvedInternalProject {
  name: string;
  icon: string | null;
  deviceId: string;
  dir: string;
}

type InternalWorkerTeam = readonly (OrcaWorkerNameSource & { id: string })[];

export interface ResolvedInternalWorker extends OrcaWorkerNameSource {
  id: string;
  team: InternalWorkerTeam | null;
  thread?: UnifiedThread;
  live: boolean;
}

export interface InternalLinkCatalog {
  lookupThread: (threadId: string) => ResolvedInternalThread | undefined;
  lookupWorker: (leadThreadId: string, workerRouteId: string) => ResolvedInternalWorker | undefined;
  lookupBuddy: (buddyId: string) => BuddyProfile | undefined;
  lookupSchedule: (scheduleId: string) => UnifiedSchedule | undefined;
  lookupProject: (projectId: string) => ResolvedInternalProject | undefined;
  lookupRunnerName: (executorId: string) => string | undefined;
  lookupThreadTab: (threadId: string, tabId: string) => ThreadFeatureTab | undefined;
}

export interface InternalLinkCatalogSource {
  statusMode: 'active' | 'archived';
  lookupLiveThread: (threadId: string) => UnifiedThread | undefined;
  threadById: ReadonlyMap<string, UnifiedThread>;
  getCachedThreads: (status: 'active' | 'archived') => readonly UnifiedThread[];
  threads: readonly UnifiedThread[];
  activeOrcaRoster?: { leadThreadId: string; workers: readonly NaraOrcaTeamWorker[] } | null;
  buddies: readonly BuddyProfile[];
  schedules: readonly UnifiedSchedule[];
  projects: readonly ProjectSummary[];
  projectCatalogs: ReadonlyMap<string, RunnerProjectCatalog>;
  runners: readonly RunnerDevice[];
  threadTabsByThread: ThreadTabsMap;
}

const InternalLinkCatalogContext = createContext<InternalLinkCatalog | null>(null);

export function InternalLinkCatalogProvider({
  catalog,
  children,
}: {
  catalog: InternalLinkCatalog;
  children: ReactNode;
}) {
  return (
    <InternalLinkCatalogContext.Provider value={catalog}>
      {children}
    </InternalLinkCatalogContext.Provider>
  );
}

export function createInternalLinkCatalog(source: InternalLinkCatalogSource): InternalLinkCatalog {
  let cachedThreadsById: Map<string, UnifiedThread> | null = null;
  let workersByLeadId: Map<string, Map<string, ResolvedInternalWorker>> | null = null;
  let scheduleById: Map<string, UnifiedSchedule> | null = null;
  let projectById: Map<string, ResolvedInternalProject> | null = null;
  let builtProjectsByDevice: Map<string, Map<string, ResolvedInternalProject>> | null = null;
  let runnerNameById: Map<string, string> | null = null;

  const ensureCachedThreads = () => {
    if (!cachedThreadsById) {
      cachedThreadsById = new Map();
      for (const status of ['active', 'archived'] as const) {
        for (const thread of source.getCachedThreads(status)) {
          if (!cachedThreadsById.has(thread.id)) {
            cachedThreadsById.set(thread.id, thread);
          }
        }
      }
    }
    return cachedThreadsById;
  };

  const lookupThreadEntry = (threadId: string): ResolvedInternalThread | undefined => {
    const liveThread = source.lookupLiveThread(threadId);
    if (liveThread) return { thread: liveThread, live: true };
    const known = source.threadById.get(threadId) ?? ensureCachedThreads().get(threadId);
    return known ? { thread: known, live: false } : undefined;
  };

  const ensureWorkersByLead = () => {
    if (!workersByLeadId) {
      workersByLeadId = new Map();
      const recordAlias = (leadThreadId: string, alias: string, resolved: ResolvedInternalWorker) => {
        let bucket = workersByLeadId!.get(leadThreadId);
        if (!bucket) {
          bucket = new Map();
          workersByLeadId!.set(leadThreadId, bucket);
        }
        if (!bucket.has(alias)) {
          bucket.set(alias, resolved);
        }
      };
      const roster = source.activeOrcaRoster;
      if (roster && roster.workers.length > 0) {
        const leadExecutorId = parseThreadKey(roster.leadThreadId)?.executorId;
        if (leadExecutorId) {
          const team = roster.workers.map((rosterWorker) => {
            const id = resolveWorkerThreadKey(leadExecutorId, rosterWorker);
            const targetEntry = lookupThreadEntry(id);
            return {
              id,
              title: (targetEntry?.thread.title ?? rosterWorker.title ?? '').trim(),
              orcaWorkerIdentity: readOrcaWorkerIdentity(rosterWorker),
              thread: targetEntry?.thread,
              live: targetEntry?.live ?? false,
            };
          });
          roster.workers.forEach((rosterWorker, index) => {
            for (const alias of getOrcaWorkerRouteIds(rosterWorker)) {
              recordAlias(roster.leadThreadId, alias, { ...team[index]!, team });
            }
          });
        }
      }
      const recordThread = (leadThreadId: string, worker: UnifiedThread, team: InternalWorkerTeam | null) => {
        const liveWorker = source.lookupLiveThread(worker.id);
        const thread = liveWorker ?? worker;
        recordAlias(leadThreadId, worker.sessionId, {
          id: worker.id,
          title: thread.title.trim(),
          orcaWorkerIdentity:
            worker.orcaWorkerIdentity ?? team?.find((member) => member.id === worker.id)?.orcaWorkerIdentity,
          team,
          thread,
          live: Boolean(liveWorker),
        });
      };
      const pools: Iterable<UnifiedThread>[] = [
        source.threads,
        source.threadById.values(),
        ensureCachedThreads().values(),
      ];
      for (const pool of pools) {
        for (const thread of pool) {
          if (thread.orcaWorkers) {
            for (const worker of thread.orcaWorkers) {
              recordThread(thread.id, worker, thread.orcaWorkers);
            }
          }
          const leadKey = resolveOrcaLeadThreadKeyForWorker(thread);
          if (leadKey) {
            recordThread(leadKey, thread, lookupThreadEntry(leadKey)?.thread.orcaWorkers ?? null);
          }
        }
      }
    }
    return workersByLeadId;
  };

  return {
    lookupThread: lookupThreadEntry,
    lookupWorker(leadThreadId, workerRouteId) {
      return ensureWorkersByLead().get(leadThreadId)?.get(workerRouteId);
    },
    lookupBuddy(buddyId) {
      return resolveBuddyFromRoute(buddyId, source.buddies) ?? undefined;
    },
    lookupSchedule(scheduleId) {
      scheduleById ??= new Map(source.schedules.map((schedule) => [schedule.id, schedule]));
      return scheduleById.get(scheduleId);
    },
    lookupProject(projectId) {
      projectById ??= new Map(source.projects.map((project) => [project.id, project]));
      const existing = projectById.get(projectId);
      if (existing) return existing;
      const parsed = parseThreadKey(projectId);
      if (!parsed) return undefined;
      builtProjectsByDevice ??= new Map();
      let deviceProjects = builtProjectsByDevice.get(parsed.executorId);
      if (!deviceProjects) {
        const runner = source.runners.find((entry) => entry.deviceId === parsed.executorId);
        const activeThreads =
          source.statusMode === 'active' ? source.threads : source.getCachedThreads('active');
        const deviceThreads = activeThreads.filter((thread) => thread.executorId === parsed.executorId);
        const built = buildProjects({
          runners: runner ? [runner] : [],
          threads: deviceThreads,
          catalogs: source.projectCatalogs,
          now: 0,
        });
        deviceProjects = new Map(
          built.map((project) => [
            project.id,
            {
              name: project.name,
              icon: project.icon ?? project.threads.find((entry) => entry.projectIcon)?.projectIcon ?? null,
              deviceId: project.deviceId,
              dir: project.dir,
            },
          ]),
        );
        builtProjectsByDevice.set(parsed.executorId, deviceProjects);
      }
      return deviceProjects.get(projectId);
    },
    lookupRunnerName(executorId) {
      runnerNameById ??= new Map(
        source.runners
          .filter((runner) => runner.name.trim().length > 0)
          .map((runner) => [runner.deviceId, runner.name.trim()]),
      );
      return runnerNameById.get(executorId);
    },
    lookupThreadTab(threadId, tabId) {
      return source.threadTabsByThread[threadId]?.tabs.find((tab) => tab.id === tabId);
    },
  };
}

const THREAD_STATUS_LABEL_KEYS: Readonly<Record<LinkedTaskStatus, MessageKey>> = {
  running: 'thread.runningLabel',
  'needs-you': 'message.startedTasks.needsYou',
  idle: 'message.startedTasks.idle',
};

const STATUS_TAB_LABEL_KEYS: Readonly<Record<StatusTab, MessageKey>> = {
  devices: 'status.tab.devices',
  sync: 'status.tab.sync',
  push: 'status.tab.push',
  logs: 'status.tab.logs',
};

const SETTINGS_SECTION_LABEL_KEYS: Readonly<Record<SettingsSection, MessageKey>> = {
  general: 'settings.tab.general',
  appearance: 'settings.tab.appearance',
  plugins: 'settings.tab.plugins',
  mcp: 'settings.tab.mcp',
  shortcuts: 'settings.tab.shortcuts',
};

const BUDDY_SETTINGS_SECTION_LABEL_KEYS: Readonly<Record<BuddySettingsSection, MessageKey>> = {
  profile: 'buddy.settings.tab.profile',
  model: 'buddy.settings.tab.model',
  memory: 'buddy.settings.tab.memory',
  permissions: 'buddy.settings.tab.permissions',
  lifecycle: 'buddy.settings.tab.lifecycle',
};

const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

function shortEntityId(raw: string): string {
  const trimmed = raw.trim();
  if (UUID_PREFIX_RE.test(trimmed) || trimmed.length > 12) {
    return trimmed.slice(0, 8);
  }
  return trimmed;
}

function pathnameSegments(canonicalHref: string): string[] {
  const pathname = canonicalHref.split(/[?#]/, 1)[0] ?? '';
  return pathname.split('/').filter(Boolean);
}

function stripSingleTrailingSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
}

function extractPlainLabel(node: ReactNode): string | null {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (Array.isArray(node)) {
    let out = '';
    for (const child of node) {
      const text = extractPlainLabel(child);
      if (text === null) return null;
      out += text;
    }
    return out;
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) {
    return extractPlainLabel(node.props.children);
  }
  return null;
}

function canonicalComparableUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith('//') && !trimmed.startsWith('/')) {
    return null;
  }
  const baseHref = typeof window !== 'undefined' ? window.location.href : '';
  try {
    const parsed = baseHref ? new URL(trimmed, baseHref) : new URL(trimmed);
    return `${parsed.origin}${stripSingleTrailingSlash(parsed.pathname)}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function isBareInternalLinkLabel(
  children: ReactNode,
  href: string,
  rawHref?: string,
  canonicalHref?: string,
): boolean {
  const plain = extractPlainLabel(children)?.trim();
  if (!plain) return false;
  const normalizedPlain = stripSingleTrailingSlash(plain);
  const comparablePlain = canonicalComparableUrl(plain);
  for (const candidate of [href, rawHref, canonicalHref]) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    if (plain === trimmed || normalizedPlain === stripSingleTrailingSlash(trimmed)) {
      return true;
    }
    if (comparablePlain) {
      const comparableCandidate = canonicalComparableUrl(trimmed);
      if (comparableCandidate && comparablePlain === comparableCandidate) {
        return true;
      }
    }
  }
  return false;
}

function rootHostLabel(href: string): string {
  const baseHref = typeof window !== 'undefined' ? window.location.href : '';
  try {
    const parsed = baseHref ? new URL(href, baseHref) : new URL(href);
    return parsed.host || '/';
  } catch {
    return '/';
  }
}

function renderGlyph(icon: ReactNode, extraClass?: string): ReactNode {
  return (
    <span className={extraClass ? `nara-internal-link-icon ${extraClass}` : 'nara-internal-link-icon'} aria-hidden="true">
      {icon}
    </span>
  );
}

function renderCrystalIcon(
  status: LinkedTaskStatus | null,
  t: (key: MessageKey) => string,
): ReactNode {
  const statusLabel = status ? t(THREAD_STATUS_LABEL_KEYS[status]) : undefined;
  return (
    <span
      className={`nara-internal-link-icon is-crystal is-${status ?? 'unknown'}`}
      data-status={status ?? undefined}
      role={statusLabel ? 'img' : undefined}
      aria-label={statusLabel}
      aria-hidden={statusLabel ? undefined : true}
    >
      <ThreadCrystal running={status === 'running'} size={13} />
    </span>
  );
}

function resolveThreadTarget(
  route: { threadId: string; workerId?: string },
  resolveThread: (threadId: string) => ResolvedInternalThread | undefined,
  catalog: InternalLinkCatalog | null,
  isArchived: (threadId: string) => boolean,
  t: (key: MessageKey) => string,
): {
  entry: ResolvedInternalThread | undefined;
  workerLabel: string | undefined;
  status: LinkedTaskStatus | null;
} {
  const entry = resolveThread(route.threadId);
  const inlineWorker = route.workerId
    ? entry?.thread.orcaWorkers?.find((candidate) => candidate.sessionId === route.workerId)
    : undefined;
  const catalogWorker = route.workerId
    ? catalog?.lookupWorker(route.threadId, route.workerId)
    : undefined;
  const workerEntry: ResolvedInternalWorker | undefined =
    catalogWorker ??
    (inlineWorker
      ? {
          id: inlineWorker.id,
          title: inlineWorker.title.trim(),
          team: entry?.thread.orcaWorkers ?? null,
          orcaWorkerIdentity: inlineWorker.orcaWorkerIdentity,
          thread: inlineWorker,
          live: Boolean(entry?.live),
        }
      : undefined);
  const statusThread = route.workerId ? workerEntry?.thread : entry?.thread;
  const statusLive = route.workerId ? Boolean(workerEntry?.live) : Boolean(entry?.live);
  const archived = statusThread
    ? isArchived(statusThread.id) || statusThread.status === 'archived'
    : true;
  const status = statusThread && statusLive && !archived ? linkedTaskStatus(statusThread) : null;
  const workerLabel =
    workerEntry && (workerEntry.title || workerEntry.orcaWorkerIdentity)
      ? formatOrcaWorkerName(workerEntry, workerEntry.team, t)
      : undefined;
  return { entry, workerLabel, status };
}

function formatThreadMeta(
  route: { threadId: string; tabId?: string; line?: number; workerId?: string },
  workerLabel: string | undefined,
  catalog: InternalLinkCatalog | null,
  t: (key: MessageKey) => string,
): string | null {
  const parts: string[] = [];
  if (route.workerId) {
    parts.push(workerLabel || shortEntityId(route.workerId));
  }
  if (route.tabId) {
    const savedTab = catalog?.lookupThreadTab(route.threadId, route.tabId);
    const tab = savedTab ?? parseFeatureTabFromId(route.tabId);
    if (tab) {
      const label = featureTabLabel(tab, t);
      parts.push(route.line !== undefined ? `${label}:${route.line}` : label);
    }
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

interface InternalLinkPresentation {
  icon: ReactNode;
  label: string;
  meta: string | null;
  tooltip: string;
  fallback: boolean;
}

function describeInternalLink(
  href: string,
  target: InternalNaraLink,
  catalog: InternalLinkCatalog | null,
  resolveThread: (threadId: string) => ResolvedInternalThread | undefined,
  resolveBuddy: (buddyId: string) => BuddyProfile | undefined,
  isArchived: (threadId: string) => boolean,
  t: (key: MessageKey) => string,
): InternalLinkPresentation {
  const { route } = target;
  const segments = pathnameSegments(target.href);

  const buildTooltip = (
    label: string,
    meta: string | null,
    fallback: boolean,
    executorId?: string,
  ): string => {
    const deviceName = executorId ? catalog?.lookupRunnerName(executorId) : undefined;
    if (fallback) {
      return deviceName ? `${deviceName} · ${target.href}` : target.href;
    }
    const summary = meta ? `${label} · ${meta}` : label;
    return deviceName ? `${summary} · ${deviceName}` : summary;
  };

  switch (route.kind) {
    case 'threads': {
      if (!route.threadId) {
        const label =
          route.statusMode === 'archived' ? t('threads.recentlyArchived') : t('nav.threads');
        const icon =
          route.statusMode === 'archived'
            ? renderGlyph(<Archive size={13} strokeWidth={1.85} />)
            : renderGlyph(<MessageSquare size={13} strokeWidth={1.85} />);
        return { icon, label, meta: null, tooltip: label, fallback: false };
      }
      const parsed = parseThreadKey(route.threadId);
      const { entry, workerLabel, status } = resolveThreadTarget(
        { threadId: route.threadId, workerId: route.workerId },
        resolveThread,
        catalog,
        isArchived,
        t,
      );
      const label = entry
        ? formatThreadDisplayTitle(entry.thread.title, t)
        : shortEntityId(parsed?.sessionId ?? route.threadId);
      const meta = formatThreadMeta(
        { threadId: route.threadId, tabId: route.tabId, line: route.line, workerId: route.workerId },
        workerLabel,
        catalog,
        t,
      );
      const fallback = !entry;
      return {
        icon: renderCrystalIcon(status, t),
        label,
        meta,
        tooltip: buildTooltip(label, meta, fallback, entry?.thread.executorId ?? parsed?.executorId),
        fallback,
      };
    }
    case 'buddy': {
      const buddy = resolveBuddy(route.buddyId);
      if (route.threadId) {
        const effectiveThreadId = buddy
          ? resolveBuddyRouteThreadId(route.buddyId, route.threadId, buddy)
          : route.threadId;
        const parsed = parseThreadKey(effectiveThreadId);
        const { entry, workerLabel, status } = resolveThreadTarget(
          { threadId: effectiveThreadId, workerId: route.workerId },
          resolveThread,
          catalog,
          isArchived,
          t,
        );
        const label = entry
          ? formatThreadDisplayTitle(entry.thread.title, t)
          : shortEntityId(parsed?.sessionId ?? effectiveThreadId);
        const meta = formatThreadMeta(
          {
            threadId: effectiveThreadId,
            tabId: route.tabId,
            line: route.line,
            workerId: route.workerId,
          },
          workerLabel,
          catalog,
          t,
        );
        const fallback = !entry;
        const buddyPrefix = buddy?.name.trim();
        const baseTooltip = buildTooltip(
          label,
          meta,
          fallback,
          entry?.thread.executorId ?? parsed?.executorId,
        );
        return {
          icon: renderCrystalIcon(status, t),
          label,
          meta,
          tooltip: buddyPrefix && !fallback && buddyPrefix !== label ? `${buddyPrefix} · ${baseTooltip}` : baseTooltip,
          fallback,
        };
      }
      const buddyIcon = buddy ? (
        <span className="nara-internal-link-icon is-avatar" aria-hidden="true">
          <BuddyAvatar buddy={buddy} size={15} />
        </span>
      ) : null;
      if (segments.length <= 1) {
        const label = t('nav.buddies');
        return {
          icon: renderGlyph(<Bot size={13} strokeWidth={1.85} />),
          label,
          meta: null,
          tooltip: label,
          fallback: false,
        };
      }
      const isBuiltinCindy =
        route.buddyId === BUILTIN_CINDY_BUDDY_ID || route.buddyId === 'cindy';
      const parsed = parseThreadKey(route.buddyId);
      const label =
        buddy?.name.trim() || (isBuiltinCindy ? 'Cindy' : shortEntityId(parsed?.sessionId ?? route.buddyId));
      const fallback = !buddy && !isBuiltinCindy;
      return {
        icon: buddyIcon ?? renderGlyph(<Bot size={13} strokeWidth={1.85} />),
        label,
        meta: null,
        tooltip: buildTooltip(label, null, fallback, buddy?.executorId ?? parsed?.executorId),
        fallback,
      };
    }
    case 'buddy-settings': {
      const buddy = resolveBuddy(route.buddyId);
      const buddyIcon = buddy ? (
        <span className="nara-internal-link-icon is-avatar" aria-hidden="true">
          <BuddyAvatar buddy={buddy} size={15} />
        </span>
      ) : null;
      const isBuiltinCindy =
        route.buddyId === BUILTIN_CINDY_BUDDY_ID || route.buddyId === 'cindy';
      const parsed = parseThreadKey(route.buddyId);
      const label =
        buddy?.name.trim() || (isBuiltinCindy ? 'Cindy' : shortEntityId(parsed?.sessionId ?? route.buddyId));
      const fallback = !buddy && !isBuiltinCindy;
      const hasExplicitSection = segments[segments.length - 1]?.toLowerCase() !== 'settings';
      const meta = hasExplicitSection
        ? t(BUDDY_SETTINGS_SECTION_LABEL_KEYS[route.section])
        : t('settings.title');
      return {
        icon: buddyIcon ?? renderGlyph(<Settings size={13} strokeWidth={1.85} />),
        label,
        meta,
        tooltip: buildTooltip(label, meta, fallback, route.deviceId ?? buddy?.executorId ?? parsed?.executorId),
        fallback,
      };
    }
    case 'bot-group': {
      const label = shortEntityId(route.groupId);
      return {
        icon: renderGlyph(<Bot size={13} strokeWidth={1.85} />),
        label,
        meta: null,
        tooltip: buildTooltip(label, null, true, route.deviceId),
        fallback: true,
      };
    }
    case 'automations': {
      if (!route.scheduleId) {
        const label = t('nav.automations');
        return {
          icon: renderGlyph(<Clock size={13} strokeWidth={1.85} />),
          label,
          meta: null,
          tooltip: label,
          fallback: false,
        };
      }
      const parsed = parseThreadKey(route.scheduleId);
      const schedule = catalog?.lookupSchedule(route.scheduleId);
      const label = schedule
        ? formatAutomationDisplayName(schedule.name, t)
        : shortEntityId(parsed?.sessionId ?? route.scheduleId);
      const fallback = !schedule;
      const runningLabel = schedule?.running ? t('thread.runningLabel') : undefined;
      return {
        icon: (
          <span
            className={
              runningLabel
                ? 'nara-internal-link-icon is-running is-automation-running'
                : 'nara-internal-link-icon'
            }
            data-status={runningLabel ? 'running' : undefined}
            role={runningLabel ? 'img' : undefined}
            aria-label={runningLabel}
            aria-hidden={runningLabel ? undefined : true}
          >
            <Clock size={13} strokeWidth={1.85} />
          </span>
        ),
        label,
        meta: null,
        tooltip: buildTooltip(label, null, fallback, schedule?.executorId ?? parsed?.executorId),
        fallback,
      };
    }
    case 'projects': {
      if (!route.projectId) {
        const label = t('nav.projects');
        return {
          icon: renderGlyph(<Folders size={13} strokeWidth={1.85} />),
          label,
          meta: null,
          tooltip: label,
          fallback: false,
        };
      }
      const parsed = parseThreadKey(route.projectId);
      const project = catalog?.lookupProject(route.projectId);
      const name = project?.name.trim() ?? '';
      const label = name || shortEntityId(parsed?.sessionId ?? route.projectId);
      const fallback = !name;
      const icon = project ? (
        <span className="nara-internal-link-icon is-project" aria-hidden="true">
          <ProjectIcon
            icon={project.icon}
            name={project.name}
            deviceId={project.deviceId}
            dir={project.dir}
            size={14}
            inline
          />
        </span>
      ) : (
        renderGlyph(<Folders size={13} strokeWidth={1.85} />)
      );
      return {
        icon,
        label,
        meta: null,
        tooltip: buildTooltip(label, null, fallback, project?.deviceId ?? parsed?.executorId),
        fallback,
      };
    }
    case 'plugin-page': {
      const surfaceKey: MessageKey =
        route.surface === 'panel'
          ? 'plugins.surface.panel'
          : route.surface === 'taskView'
            ? 'plugins.surface.taskView'
            : route.surface === 'settings'
              ? 'plugins.surface.settings'
              : 'plugins.surface.mainView';
      const label = route.pluginId;
      const meta = t(surfaceKey);
      return {
        icon: renderGlyph(<Puzzle size={13} strokeWidth={1.85} />),
        label,
        meta,
        tooltip: buildTooltip(label, meta, false, route.runnerId),
        fallback: false,
      };
    }
    case 'status': {
      const label = t('nav.status');
      const meta = segments.length >= 2 ? t(STATUS_TAB_LABEL_KEYS[route.tab]) : null;
      return {
        icon: renderGlyph(<Activity size={13} strokeWidth={1.85} />),
        label,
        meta,
        tooltip: meta ? `${label} · ${meta}` : label,
        fallback: false,
      };
    }
    case 'settings': {
      const label = t('settings.title');
      const meta = segments.length >= 2 ? t(SETTINGS_SECTION_LABEL_KEYS[route.section]) : null;
      return {
        icon: renderGlyph(<Settings size={13} strokeWidth={1.85} />),
        label,
        meta,
        tooltip: meta ? `${label} · ${meta}` : label,
        fallback: false,
      };
    }
    case 'usage': {
      const label = t('nav.usage');
      return {
        icon: renderGlyph(<Gauge size={13} strokeWidth={1.85} />),
        label,
        meta: null,
        tooltip: label,
        fallback: false,
      };
    }
    case 'root': {
      const label = rootHostLabel(href);
      return {
        icon: renderGlyph(<Home size={13} strokeWidth={1.85} />),
        label,
        meta: null,
        tooltip: href,
        fallback: false,
      };
    }
  }
}

function InternalLinkChip({
  href,
  target,
  useResolvedLabel,
  children,
}: {
  href: string;
  target: InternalNaraLink;
  useResolvedLabel: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const catalog = useContext(InternalLinkCatalogContext);
  const lookupKnownThread = useContext(KnownThreadLookupContext);
  const buddies = useContext(BuddyLookupContext);
  const isArchived = useContext(ArchivedThreadLookupContext);

  const resolveThread = (threadId: string): ResolvedInternalThread | undefined => {
    const fromCatalog = catalog?.lookupThread(threadId);
    if (fromCatalog) return fromCatalog;
    const known = lookupKnownThread(threadId);
    return known ? { thread: known, live: true } : undefined;
  };

  const resolveBuddy = (buddyId: string): BuddyProfile | undefined =>
    catalog?.lookupBuddy(buddyId) ?? resolveBuddyFromRoute(buddyId, buddies) ?? undefined;

  const presentation = describeInternalLink(
    href,
    target,
    catalog,
    resolveThread,
    resolveBuddy,
    isArchived,
    t,
  );

  return (
    <NaraLink
      href={href}
      className={useResolvedLabel ? 'nara-internal-link' : 'nara-internal-link is-custom-label'}
      data-route-kind={target.route.kind}
      title={presentation.tooltip}
    >
      {presentation.icon}
      <span
        className={
          useResolvedLabel && presentation.fallback
            ? 'nara-internal-link-label is-fallback'
            : 'nara-internal-link-label'
        }
      >
        {useResolvedLabel ? presentation.label : children}
      </span>
      {useResolvedLabel && presentation.meta && (
        <>
          <span className="nara-internal-link-sep"> · </span>
          <span className="nara-internal-link-meta">{presentation.meta}</span>
        </>
      )}
    </NaraLink>
  );
}

export function InlineNaraLink({
  href,
  rawHref,
  bare,
  children,
}: {
  href?: string;
  rawHref?: string;
  bare?: boolean;
  children: ReactNode;
}) {
  const internalTarget = isHashOnlyHref(href) ? null : resolveInternalNaraLink(href);
  const linkedPr = useLinkedPr(internalTarget ? undefined : href);
  const prTitle = usePrLinkTitle(linkedPr);
  if (href && linkedPr) {
    return (
      <NaraLink href={href} className="nara-pr-inline" title={prTitle}>
        <LinkedPrBody
          linked={linkedPr}
          bare={bare || isBareInternalLinkLabel(children, href, rawHref)}
        >
          {children}
        </LinkedPrBody>
      </NaraLink>
    );
  }
  if (!href || !internalTarget) {
    return <NaraLink href={href}>{children}</NaraLink>;
  }
  const useResolvedLabel =
    bare ?? isBareInternalLinkLabel(children, href, rawHref, internalTarget.href);
  return (
    <InternalLinkChip href={href} target={internalTarget} useResolvedLabel={useResolvedLabel}>
      {children}
    </InternalLinkChip>
  );
}

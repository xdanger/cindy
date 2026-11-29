import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SESSION_SYNC_CHANNEL } from '@cindy/device-link';
import {
  Activity,
  Laptop,
  LogOut,
  MessageSquare,
  Moon,
  PanelLeftOpen,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { api } from './api';
import type {
  AuthState,
  BuddyProfile,
  ControllerStatus,
  LogEntry,
  PendingInteractionEntry,
  RawMessage,
  RemotePushEvent,
  RunnerDevice,
  UnifiedThread,
} from './types';
import { LoginView } from './components/LoginView';
import { ThreadSidebar, type SidebarFilter } from './components/ThreadSidebar';
import { BuddyAvatar, BuddySidebar } from './components/BuddySidebar';
import { DEFAULT_THREAD_FILTERS, type ThreadFiltersState } from './threadFilters';
import { ThreadView, type StreamingState } from './components/ThreadView';
import { EMPTY_STREAMING, reconcileStreamingWithMessages } from './streamingReconcile';
import { parseMessageTimestamp, unwrapMessages } from './messageOrder';
import { HomeView } from './components/HomeView';
import { StatusView } from './components/StatusView';
import { NewThreadModal } from './components/NewThreadModal';
import {
  LAST_BUDDY_STORAGE_KEY,
  listThreadsForBuddy,
  pickDefaultBuddy,
  pickPrimaryThreadForBuddy,
} from './net/buddies';
import {
  CoalescedSyncScheduler,
  INITIAL_SYNC_DIAGNOSTICS,
  getActiveSyncErrorCount,
  pushSyncRun,
  pushTraceEvent,
  type SyncDiagnosticsState,
} from './syncDiagnostics';

type NavSection = 'buddy' | 'threads' | 'status';
type ThemeMode = 'system' | 'light' | 'dark';

function buildBuddyCanonicalStub(buddy: BuddyProfile): UnifiedThread | null {
  if (!buddy.canonicalThreadId || !buddy.canonicalSessionId) return null;
  return {
    id: buddy.canonicalThreadId,
    sessionId: buddy.canonicalSessionId,
    executorId: buddy.executorId,
    executorName: buddy.executorName,
    executorOnline: buddy.executorOnline,
    title: buddy.name,
    preview: buddy.description,
    workingDir: null,
    projectDir: null,
    projectName: buddy.name,
    companionId: buddy.botId,
    isBuddyThread: true,
    agentKind: null,
    model: null,
    status: 'active',
    pinned: false,
    running: buddy.running,
    needsYou: buddy.needsYou,
    waitingOn: buddy.needsYou ? 'user' : 'none',
    pendingInteractionCount: 0,
    createdAt: buddy.lastActivityAt || Date.now(),
    updatedAt: buddy.lastActivityAt || Date.now(),
  };
}

export function App() {
  const [bootstrapped, setBootstrapped] = useState(false);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [controller, setController] = useState<ControllerStatus | null>(null);
  const [credentialStorageMode, setCredentialStorageMode] = useState<string>('unknown');
  const [logs, setLogs] = useState<LogEntry[]>([]);

  const [navSection, setNavSection] = useState<NavSection>('threads');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<SidebarFilter>('all');
  const [filters, setFilters] = useState<ThreadFiltersState>(() => {
    const savedGroup = localStorage.getItem('nara_group_by_project');
    return {
      ...DEFAULT_THREAD_FILTERS,
      groupByProject: savedGroup === null ? true : savedGroup === 'true',
    };
  });
  const [statusMode, setStatusMode] = useState<'active' | 'archived'>('active');
  const [limitPerRunner, setLimitPerRunner] = useState(80);

  const [threads, setThreads] = useState<UnifiedThread[]>([]);
  const [buddies, setBuddies] = useState<BuddyProfile[]>([]);
  const [activeBuddyId, setActiveBuddyId] = useState<string | null>(() => {
    const saved = localStorage.getItem(LAST_BUDDY_STORAGE_KEY);
    return saved && saved.trim() ? saved.trim() : null;
  });
  const [runners, setRunners] = useState<RunnerDevice[]>([]);
  const [syncDiag, setSyncDiag] = useState<SyncDiagnosticsState>(INITIAL_SYNC_DIAGNOSTICS);

  const [openTabIds, setOpenTabIds] = useState<string[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);

  const [messages, setMessages] = useState<RawMessage[]>([]);
  const [pendingInteractions, setPendingInteractions] = useState<PendingInteractionEntry[]>([]);
  const [inTurn, setInTurn] = useState(false);
  const [streaming, setStreaming] = useState<StreamingState>(EMPTY_STREAMING);
  const [loadingMessages, setLoadingMessages] = useState(false);

  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [newThreadExecutorId, setNewThreadExecutorId] = useState<string | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const accountTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('nara_theme');
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  });

  const activeThreadIdRef = useRef<string | null>(null);
  activeThreadIdRef.current = activeThreadId;
  const threadsRef = useRef<UnifiedThread[]>(threads);
  threadsRef.current = threads;
  const authRef = useRef<AuthState | null>(auth);
  authRef.current = auth;
  const liveStreamRevisionRef = useRef<number>(0);
  const statusModeRef = useRef<'active' | 'archived'>(statusMode);
  statusModeRef.current = statusMode;
  const limitPerRunnerRef = useRef<number>(limitPerRunner);
  limitPerRunnerRef.current = limitPerRunner;
  const diagSeqRef = useRef<number>(1);
  const threadsSyncSeqRef = useRef<number>(0);
  const messageLoadSeqRef = useRef<number>(0);
  const syncSchedulerRef = useRef<CoalescedSyncScheduler | null>(null);
  const hasAutoLandedRef = useRef<boolean>(false);
  const openBuddyRef = useRef<((buddy: BuddyProfile, availableThreads?: UnifiedThread[]) => void) | null>(null);

  // Close Account menu on outside click or Escape
  useEffect(() => {
    if (!accountOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        accountMenuRef.current?.contains(target) ||
        accountTriggerRef.current?.contains(target)
      ) {
        return;
      }
      setAccountOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAccountOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [accountOpen]);

  const handleFiltersChange = useCallback((next: ThreadFiltersState) => {
    setFilters(next);
    localStorage.setItem('nara_group_by_project', String(next.groupByProject));
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      root.removeAttribute('data-theme');
      localStorage.removeItem('nara_theme');
    } else {
      root.setAttribute('data-theme', theme);
      localStorage.setItem('nara_theme', theme);
    }
  }, [theme]);

  const appendLog = useCallback((entry: LogEntry) => {
    setLogs((prev) => [...prev.slice(-149), entry]);
  }, []);

  const runThreadsSyncNow = useCallback(
    async (reason: string, mode?: 'active' | 'archived', limit?: number, force = false) => {
      const targetMode = mode ?? statusModeRef.current;
      const targetLimit = limit ?? limitPerRunnerRef.current;
      const runId = diagSeqRef.current++;
      const seq = ++threadsSyncSeqRef.current;
      const startedAt = Date.now();
      setSyncDiag((prev) =>
        pushSyncRun(prev, {
          id: runId,
          target: 'threads',
          reason,
          startedAt,
          finishedAt: null,
          durationMs: null,
          outcome: 'running',
        }),
      );
      try {
        const res = await api.listThreads(targetMode, targetLimit, null, force);
        const finishedAt = Date.now();
        const onlineCount = res.runners.filter((r) => r.online && r.remoteControlEnabled).length;
        if (seq !== threadsSyncSeqRef.current) {
          setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'threads',
              reason,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'stale-dropped',
              threadCount: res.threads.length,
              runnerCount: res.runners.length,
              onlineRunnerCount: onlineCount,
            }),
          );
          return;
        }
        setThreads(res.threads);
        setRunners(res.runners);
        const nextBuddies = res.buddies ?? [];
        setBuddies(nextBuddies);
        if (!hasAutoLandedRef.current && nextBuddies.length > 0 && !activeThreadIdRef.current) {
          hasAutoLandedRef.current = true;
          const cachedId = localStorage.getItem(LAST_BUDDY_STORAGE_KEY);
          const initialBuddy = pickDefaultBuddy(nextBuddies, cachedId);
          if (initialBuddy) {
            openBuddyRef.current?.(initialBuddy, res.threads);
          }
        }
        if (res.errors.length > 0) {
          for (const e of res.errors) {
            appendLog({ at: finishedAt, level: 'warn', message: `设备同步失败 (${e.executorName}): ${e.error}` });
          }
          if (import.meta.env.DEV) {
            console.warn('[nara:sync] runner errors', { reason, durationMs: finishedAt - startedAt, errors: res.errors });
          }
        } else if (import.meta.env.DEV) {
          console.debug('[nara:sync] ok', {
            reason,
            durationMs: finishedAt - startedAt,
            threads: res.threads.length,
            buddies: nextBuddies.length,
            onlineRunners: onlineCount,
          });
        }
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'ok',
            threadCount: res.threads.length,
            runnerCount: res.runners.length,
            onlineRunnerCount: onlineCount,
            runnerErrors: res.errors,
            unhealthyRunners: res.unhealthyRunners ?? res.errors,
          }),
        );
      } catch (err) {
        const finishedAt = Date.now();
        const message = err instanceof Error ? err.message : String(err);
        appendLog({ at: finishedAt, level: 'error', message: `同步 Thread 失败 (${reason}): ${message}` });
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'error',
            error: message,
          }),
        );
      }
    },
    [appendLog],
  );

  useEffect(() => {
    const scheduler = new CoalescedSyncScheduler({
      debounceMs: 180,
      run: (reason) => runThreadsSyncNow(reason),
      onCoalesced: (reason) => {
        const now = Date.now();
        const runId = diagSeqRef.current++;
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt: now,
            finishedAt: now,
            durationMs: 0,
            outcome: 'coalesced',
          }),
        );
      },
      onQueueChange: (queuedReason) => {
        setSyncDiag((prev) =>
          prev.queuedThreadsReason === queuedReason ? prev : { ...prev, queuedThreadsReason: queuedReason },
        );
      },
    });
    syncSchedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      syncSchedulerRef.current = null;
    };
  }, [runThreadsSyncNow]);

  const scheduleThreadsSync = useCallback(
    (reason: string, immediate = false) => {
      if (syncSchedulerRef.current) {
        syncSchedulerRef.current.request(reason, immediate);
      } else {
        void runThreadsSyncNow(reason);
      }
    },
    [runThreadsSyncNow],
  );

  const loadMessagesForThread = useCallback(
    async (threadId: string, reason = 'open', opts?: { silent?: boolean }) => {
      const silent = opts?.silent ?? false;
      const startRev = liveStreamRevisionRef.current;
      const loadSeq = ++messageLoadSeqRef.current;
      const runId = diagSeqRef.current++;
      const startedAt = Date.now();
      if (!silent) {
        setLoadingMessages(true);
      }
      setSyncDiag((prev) =>
        pushSyncRun(prev, {
          id: runId,
          target: 'messages',
          reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
          startedAt,
          finishedAt: null,
          durationMs: null,
          outcome: 'running',
        }),
      );
      try {
        const data = await api.getThreadMessages(threadId, 80);
        const finishedAt = Date.now();
        if (activeThreadIdRef.current !== threadId || loadSeq !== messageLoadSeqRef.current) {
          setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'messages',
              reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'stale-dropped',
            }),
          );
          return;
        }
        const nextMessages = unwrapMessages(data.messages);
        const nextInTurn = Boolean(data.inTurn);
        setMessages(nextMessages);
        setPendingInteractions(Array.isArray(data.pendingInteractions) ? data.pendingInteractions : []);
        if (liveStreamRevisionRef.current === startRev) {
          setInTurn(nextInTurn);
          setStreaming((prev) => reconcileStreamingWithMessages(prev, nextMessages, nextInTurn));
        } else {
          // Newer live turn/streaming events arrived while this history read was in flight:
          // preserve live turn state and streaming output, only deduplicating persisted blocks.
          setStreaming((prev) => reconcileStreamingWithMessages(prev, nextMessages, true));
        }
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'messages',
            reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'ok',
            messageCount: nextMessages.length,
          }),
        );
      } catch (err) {
        const finishedAt = Date.now();
        const message = err instanceof Error ? err.message : String(err);
        appendLog({ at: finishedAt, level: 'error', message: `加载消息失败: ${message}` });
        setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'messages',
            reason: `${reason} · ${threadId.split('::')[1]?.slice(0, 8) ?? threadId.slice(0, 8)}`,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'error',
            error: message,
          }),
        );
      } finally {
        if (!silent && activeThreadIdRef.current === threadId && loadSeq === messageLoadSeqRef.current) {
          setLoadingMessages(false);
        }
      }
    },
    [appendLog],
  );

  const openThread = useCallback(
    async (thread: UnifiedThread, targetNav?: 'buddy' | 'threads') => {
      const prevId = activeThreadIdRef.current;
      activeThreadIdRef.current = thread.id;
      liveStreamRevisionRef.current += 1;
      setNavSection((cur) => {
        if (targetNav) return targetNav;
        if (cur === 'status') {
          return thread.isBuddyThread ? 'buddy' : 'threads';
        }
        return cur;
      });
      setActiveThreadId(thread.id);
      setOpenTabIds((prev) => (prev.includes(thread.id) ? prev : [...prev, thread.id]));
      setMessages([]);
      setPendingInteractions([]);
      setStreaming(EMPTY_STREAMING);
      setInTurn(thread.running);

      if (thread.executorOnline) {
        await api.subscribeThread(thread.id, prevId).catch(() => undefined);
      }
      await loadMessagesForThread(thread.id, 'open', { silent: false });
    },
    [loadMessagesForThread],
  );

  const selectBuddy = useCallback(
    (buddy: BuddyProfile, availableThreads?: UnifiedThread[]) => {
      hasAutoLandedRef.current = true;
      setNavSection('buddy');
      setActiveBuddyId(buddy.id);
      try {
        localStorage.setItem(LAST_BUDDY_STORAGE_KEY, buddy.id);
      } catch {
        // Ignore storage errors
      }
      const pool = availableThreads ?? threadsRef.current;
      const primary = pickPrimaryThreadForBuddy(pool, buddy) ?? buildBuddyCanonicalStub(buddy);
      if (primary) {
        void openThread(primary, 'buddy');
      }
    },
    [openThread],
  );
  openBuddyRef.current = selectBuddy;

  const bootstrap = useCallback(async () => {
    try {
      const state = await api.getState();
      setAuth(state.auth);
      setController(state.controller);
      setCredentialStorageMode(state.credentialStorageMode);
      if (state.controller?.recentLogs) {
        setLogs(state.controller.recentLogs);
      }
      setBootstrapped(true);
      if (state.auth.authenticated) {
        scheduleThreadsSync('bootstrap', true);
      }
    } catch {
      setBootstrapped(true);
    }
  }, [scheduleThreadsSync]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Reload threads when switching Active / Archived
  const prevStatusModeRef = useRef<'active' | 'archived'>(statusMode);
  useEffect(() => {
    if (prevStatusModeRef.current !== statusMode) {
      prevStatusModeRef.current = statusMode;
      if (authRef.current?.authenticated) {
        scheduleThreadsSync(`status-mode:${statusMode}`, true);
      }
    }
  }, [statusMode, scheduleThreadsSync]);

  // Silent background refresh on tab visibility regain, network online, and gentle 30s heartbeat
  useEffect(() => {
    if (!auth?.authenticated) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      scheduleThreadsSync('visibility:visible');
      const curId = activeThreadIdRef.current;
      if (curId) {
        const curThread = threadsRef.current.find((t) => t.id === curId);
        if (curThread?.executorOnline) {
          void loadMessagesForThread(curId, 'visibility', { silent: true });
        }
      }
    };
    const onOnline = () => {
      scheduleThreadsSync('network:online');
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    const heartbeat = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        scheduleThreadsSync('heartbeat:30s');
      }
    }, 30_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.clearInterval(heartbeat);
    };
  }, [auth?.authenticated, scheduleThreadsSync, loadMessagesForThread]);

  // Global keyboard shortcuts: ⌘K (New Thread), ⌘B (Toggle Sidebar)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setNewThreadOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Real-time events from browser-side WASM Agent-Net / Device-Link runtime
  useEffect(() => {
    return api.subscribeEvents((event) => {
      if (event.type === 'auth') {
        const next = event.data;
        setAuth(next);
        if (next.authenticated) {
          scheduleThreadsSync('event:auth', true);
        } else {
          hasAutoLandedRef.current = false;
          setThreads([]);
          setBuddies([]);
          setRunners([]);
          setOpenTabIds([]);
          setActiveThreadId(null);
        }
        return;
      }

      if (event.type === 'status') {
        const next = event.data as ControllerStatus;
        setController(next);
        if (next.status === 'online') {
          scheduleThreadsSync('status:online');
        }
        return;
      }

      if (event.type === 'presence') {
        const snap = event.data as
          | {
              deviceId?: string;
              online?: boolean;
              remoteControlEnabled?: boolean;
              busy?: boolean;
              becameConnectable?: boolean;
              connectivityChanged?: boolean;
            }
          | undefined;
        if (snap?.deviceId) {
          setRunners((prev) =>
            prev.map((r) =>
              r.deviceId === snap.deviceId
                ? {
                    ...r,
                    online: Boolean(snap.online),
                    remoteControlEnabled:
                      typeof snap.remoteControlEnabled === 'boolean'
                        ? snap.remoteControlEnabled
                        : r.remoteControlEnabled,
                    busy: typeof snap.busy === 'boolean' ? snap.busy : r.busy,
                  }
                : r,
            ),
          );
          if (!snap.online || snap.remoteControlEnabled === false) {
            setThreads((prev) =>
              prev.map((t) =>
                t.executorId === snap.deviceId ? { ...t, executorOnline: false, running: false } : t,
              ),
            );
          }
        }
        if (snap?.connectivityChanged !== false) {
          setSyncDiag((prev) =>
            pushTraceEvent(prev, {
              id: diagSeqRef.current++,
              at: Date.now(),
              deviceId: snap?.deviceId ?? 'unknown',
              channel: 'presence',
              detail: snap?.online ? 'online' : 'offline',
            }),
          );
        }
        // Only trigger a remote sync when a device newly becomes online & connectable.
        // Going offline and busy-only updates are already reflected in local state above.
        if (snap?.becameConnectable) {
          scheduleThreadsSync('event:presence:online');
        }
        return;
      }

      if (event.type === 'link-closed') {
        const info = event.data as { deviceId?: string } | undefined;
        setSyncDiag((prev) =>
          pushTraceEvent(prev, {
            id: diagSeqRef.current++,
            at: Date.now(),
            deviceId: info?.deviceId ?? 'unknown',
            channel: 'link-closed',
            detail: 're-syncing runners',
          }),
        );
        scheduleThreadsSync('event:link-closed');
        return;
      }

      if (event.type === 'log') {
        appendLog(event.data as LogEntry);
        return;
      }

      if (event.type === 'remote-push') {
        const push = event.data as RemotePushEvent;
        const { deviceId, channel, payload } = push;
        const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : null;
        const threadKey = sessionId ? `${deviceId}::${sessionId}` : null;

        if (channel !== 'maker:event') {
          setSyncDiag((prev) =>
            pushTraceEvent(prev, {
              id: diagSeqRef.current++,
              at: Date.now(),
              deviceId,
              channel,
              detail: sessionId ? `session:${sessionId.slice(0, 8)}` : 'global',
            }),
          );
        }

        if (
          channel === 'local-db:sessions:created' ||
          channel === 'local-db:sessions:patched' ||
          channel === 'local-db:project-aliases:changed' ||
          channel === 'local-db:recent-workdirs:changed'
        ) {
          scheduleThreadsSync(`push:${channel}`);
          return;
        }

        if (channel === 'local-db:sessions:activity' && threadKey) {
          const phase = typeof payload.phase === 'string' ? payload.phase : '';
          const running = phase === 'running';
          const needsInteraction =
            phase === 'needs-interaction' ||
            Boolean(payload.attention) ||
            phase === 'waiting_approval' ||
            phase === 'waiting_input' ||
            phase === 'needs_input';
          setThreads((prev) =>
            prev.map((t) =>
              t.id === threadKey
                ? {
                    ...t,
                    running,
                    needsYou: needsInteraction
                      ? true
                      : phase === 'running' || phase === 'completed' || phase === 'error'
                        ? false
                        : t.needsYou,
                    waitingOn: needsInteraction
                      ? 'user'
                      : (phase === 'running' || phase === 'completed' || phase === 'error') && t.waitingOn === 'user'
                        ? 'none'
                        : t.waitingOn,
                    pendingInteractionCount: needsInteraction
                      ? Math.max(1, t.pendingInteractionCount)
                      : phase === 'running' || phase === 'completed' || phase === 'error'
                        ? 0
                        : t.pendingInteractionCount,
                    updatedAt: Math.max(t.updatedAt, Date.now()),
                  }
                : t,
            ),
          );
          if (threadKey === activeThreadIdRef.current) {
            liveStreamRevisionRef.current += 1;
            setInTurn(running);
          }
          return;
        }

        if (channel === SESSION_SYNC_CHANNEL && threadKey && threadKey === activeThreadIdRef.current) {
          const ev =
            payload.event && typeof payload.event === 'object'
              ? (payload.event as { type?: string; data?: Record<string, unknown> })
              : null;
          const persistId =
            typeof payload.persistId === 'string' && payload.persistId.trim()
              ? payload.persistId.trim()
              : null;
          if (ev?.type === 'text' && typeof ev.data?.text === 'string') {
            liveStreamRevisionRef.current += 1;
            const snapshotText = ev.data.text;
            setStreaming((prev) => ({
              ...prev,
              text: snapshotText,
              persistId: persistId ?? prev.persistId ?? null,
            }));
            setInTurn(ev.data.isFinal !== true);
          } else if (payload.resyncRequired === true) {
            // History-only resync (no active text snapshot on host): clear stale streaming
            // immediately before fetching history so any newer deltas arriving mid-read survive.
            liveStreamRevisionRef.current += 1;
            setStreaming(EMPTY_STREAMING);
          }
          if (payload.resyncRequired === true) {
            void loadMessagesForThread(threadKey, 'session-sync:resync', { silent: true });
          }
          return;
        }

        if (channel === 'maker:interaction-request' && threadKey && payload.request) {
          setThreads((prev) =>
            prev.map((t) =>
              t.id === threadKey
                ? { ...t, needsYou: true, waitingOn: 'user', pendingInteractionCount: t.pendingInteractionCount + 1 }
                : t,
            ),
          );
          if (threadKey === activeThreadIdRef.current) {
            const req = payload.request as { requestId?: string };
            setPendingInteractions((prev) => {
              if (prev.some((x) => (x.request?.requestId ?? x.requestId) === req.requestId)) return prev;
              return [...prev, { request: payload.request as PendingInteractionEntry['request'] }];
            });
          }
          return;
        }

        if (channel === 'maker:interaction-dismissed' && typeof payload.requestId === 'string') {
          const reqId = payload.requestId;
          setPendingInteractions((prev) => prev.filter((x) => (x.request?.requestId ?? x.requestId) !== reqId));
          scheduleThreadsSync('push:interaction-dismissed');
          return;
        }

        if (channel === 'local-db:messages:created' && threadKey && payload.message) {
          const msg = payload.message as RawMessage;
          if (typeof msg.content === 'string') {
            const preview = msg.content.replace(/\s+/g, ' ').trim();
            if (preview && !preview.startsWith('{') && !preview.startsWith('[')) {
              const msgTs = parseMessageTimestamp(msg.createdAt) ?? Date.now();
              setThreads((prev) =>
                prev.map((t) =>
                  t.id === threadKey
                    ? { ...t, preview: preview.slice(0, 140), updatedAt: Math.max(t.updatedAt, msgTs) }
                    : t,
                ),
              );
            }
          }
          if (threadKey === activeThreadIdRef.current) {
            setMessages((prev) => {
              if (prev.some((m) => (m.id && m.id === msg.id) || (m.clientId && m.clientId === msg.clientId))) {
                return prev;
              }
              return [...prev, msg];
            });
            if (msg.role === 'assistant') {
              setStreaming((prev) => {
                if (
                  prev.persistId &&
                  (msg.clientId || msg.id) &&
                  msg.clientId !== prev.persistId &&
                  msg.id !== prev.persistId
                ) {
                  return prev;
                }
                return EMPTY_STREAMING;
              });
            }
          }
          return;
        }

        if (channel === 'maker:event' && threadKey && threadKey === activeThreadIdRef.current && payload.event) {
          liveStreamRevisionRef.current += 1;
          const ev = payload.event as { type?: string; data?: Record<string, unknown> };
          const persistId =
            typeof payload.persistId === 'string' && payload.persistId.trim()
              ? payload.persistId.trim()
              : null;
          if (ev.type === 'text' && typeof ev.data?.text === 'string') {
            const chunk = ev.data.text;
            const full = Boolean(ev.data.isFullText);
            setStreaming((prev) => {
              const nextText =
                full || (persistId && prev.persistId && prev.persistId !== persistId)
                  ? chunk
                  : prev.text + chunk;
              return {
                ...prev,
                text: nextText,
                persistId: persistId ?? prev.persistId ?? null,
              };
            });
            setInTurn(true);
          } else if (ev.type === 'thinking' && (typeof ev.data?.text === 'string' || typeof ev.data?.thinking === 'string')) {
            const chunk = String(ev.data.text ?? ev.data.thinking ?? '');
            const full = Boolean(ev.data.isFullText);
            setStreaming((prev) => ({ ...prev, thinking: full ? chunk : prev.thinking + chunk }));
            setInTurn(true);
          } else if (ev.type === 'tool_use') {
            const name = String(ev.data?.name ?? ev.data?.toolName ?? 'tool');
            const input = ev.data?.input ?? ev.data?.arguments ?? ev.data;
            const acpKind = typeof ev.data?.acpKind === 'string' ? ev.data.acpKind : undefined;
            const detail = JSON.stringify(input ?? {}, null, 2);
            setStreaming((prev) => ({ ...prev, tools: [...prev.tools, { name, input, acpKind, detail }] }));
            setInTurn(true);
          } else if (ev.type === 'status' && typeof ev.data?.isRunning === 'boolean') {
            setInTurn(ev.data.isRunning);
            if (!ev.data.isRunning) {
              setStreaming(EMPTY_STREAMING);
              void loadMessagesForThread(threadKey, 'maker:status-idle', { silent: true });
            }
          } else if (ev.type === 'done' || ev.type === 'error') {
            setInTurn(false);
            setStreaming(EMPTY_STREAMING);
            void loadMessagesForThread(threadKey, `maker:${ev.type}`, { silent: true });
          }
        }
      }
    });
  }, [appendLog, loadMessagesForThread, scheduleThreadsSync]);

  const threadById = useMemo(() => {
    const map = new Map<string, UnifiedThread>(threads.map((t) => [t.id, t]));
    for (const buddy of buddies) {
      if (buddy.canonicalThreadId && !map.has(buddy.canonicalThreadId)) {
        const stub = buildBuddyCanonicalStub(buddy);
        if (stub) map.set(stub.id, stub);
      }
    }
    return map;
  }, [threads, buddies]);
  const nonBuddyThreads = useMemo(() => threads.filter((t) => !t.isBuddyThread), [threads]);
  const activeBuddy = useMemo(
    () => (activeBuddyId ? buddies.find((b) => b.id === activeBuddyId) ?? null : buddies[0] ?? null),
    [activeBuddyId, buddies],
  );
  const activeBuddyThreads = useMemo(
    () => (activeBuddy ? listThreadsForBuddy(threads, activeBuddy) : []),
    [threads, activeBuddy],
  );
  const openTabs = useMemo(
    () => openTabIds.map((id) => threadById.get(id)).filter((t): t is UnifiedThread => Boolean(t)),
    [openTabIds, threadById],
  );
  const activeThread = activeThreadId ? threadById.get(activeThreadId) ?? null : null;
  const onlineRunnerCount = useMemo(
    () => runners.filter((r) => r.online && r.remoteControlEnabled).length,
    [runners],
  );

  const handleCloseTab = (threadId: string) => {
    setOpenTabIds((prev) => {
      const next = prev.filter((id) => id !== threadId);
      if (activeThreadId === threadId) {
        const fallbackId = next[next.length - 1] ?? null;
        setActiveThreadId(fallbackId);
        if (fallbackId) {
          const fallbackThread = threadById.get(fallbackId);
          if (fallbackThread) void openThread(fallbackThread);
        }
      }
      return next;
    });
  };

  const handleThreadCreated = async (res: { threadId: string; executorId: string; sessionId: string }) => {
    setStatusMode('active');
    const refreshed = await api.listThreads('active', 80).catch(() => null);
    if (refreshed) {
      setThreads(refreshed.threads);
      setRunners(refreshed.runners);
      const created = refreshed.threads.find((t) => t.id === res.threadId);
      if (created) {
        await openThread(created);
        return;
      }
    }
    setActiveThreadId(res.threadId);
    setOpenTabIds((prev) => (prev.includes(res.threadId) ? prev : [...prev, res.threadId]));
    await loadMessagesForThread(res.threadId);
  };

  if (!bootstrapped) {
    return <div className="nara-login-shell" />;
  }

  if (!auth?.authenticated) {
    return (
      <LoginView
        region={auth?.region ?? 'cn'}
        onRegionChange={async (next) => {
          const state = await api.setRegion(next);
          setAuth(state.auth);
          setController(state.controller);
        }}
        onAuthenticated={() => void bootstrap()}
      />
    );
  }

  const initials = (auth.user?.displayName || auth.user?.email || 'N').slice(0, 2).toUpperCase();
  const activeSyncErrors = getActiveSyncErrorCount(syncDiag);
  const hasConnectionAlert = controller?.status !== 'online' || activeSyncErrors > 0;
  const themeOptions: ReadonlyArray<{ mode: ThemeMode; label: string; icon: typeof Laptop }> = [
    { mode: 'system', label: '跟随系统', icon: Laptop },
    { mode: 'light', label: '亮色', icon: Sun },
    { mode: 'dark', label: '暗色', icon: Moon },
  ];

  return (
    <div className="nara-shell">
      {/* Left Icon Rail (Amp-style: Buddies above Threads; clean single avatar at bottom) */}
      <nav className="nara-rail" aria-label="Primary Navigation">
        <div className="nara-rail-group">
          {buddies.map((buddy) => {
            const isSelected = navSection === 'buddy' && activeBuddy?.id === buddy.id;
            return (
              <button
                key={buddy.id}
                type="button"
                className={`nara-rail-buddy-btn ${isSelected ? 'active' : ''}`}
                onClick={() => selectBuddy(buddy)}
                title={`${buddy.name}${buddy.executorOnline ? '' : '（离线）'}`}
                aria-label={`Buddy ${buddy.name}`}
              >
                <BuddyAvatar buddy={buddy} size={32} />
                {buddy.needsYou ? (
                  <span className="nara-rail-buddy-dot needs" />
                ) : buddy.running ? (
                  <span className="nara-rail-buddy-dot running" />
                ) : null}
              </button>
            );
          })}

          {buddies.length > 0 && <div className="nara-rail-divider" aria-hidden="true" />}

          <button
            type="button"
            className={`nara-rail-btn ${navSection === 'threads' ? 'active' : ''}`}
            onClick={() => {
              hasAutoLandedRef.current = true;
              setNavSection('threads');
            }}
            title="Threads"
            aria-label="Threads"
          >
            <MessageSquare size={18} />
          </button>
        </div>

        <div className="nara-rail-group">
          <button
            ref={accountTriggerRef}
            type="button"
            className={`nara-avatar-btn ${accountOpen ? 'active' : ''}`}
            onClick={() => setAccountOpen((v) => !v)}
            title={auth.user?.displayName || 'Account'}
            aria-label="Account menu"
            aria-expanded={accountOpen}
          >
            <span>{initials}</span>
            {hasConnectionAlert && (
              <span
                className={`nara-avatar-alert-dot ${
                  controller?.status !== 'online' ? 'offline' : 'warn'
                }`}
              />
            )}
          </button>
        </div>
      </nav>

      {/* Amp-style Account, Appearance & System Popover */}
      {accountOpen && (
        <div ref={accountMenuRef} className="nara-account-menu" role="dialog" aria-label="Account">
          <div className="nara-account-head">
            <div className="nara-account-name">{auth.user?.displayName || 'User'}</div>
            <div className="nara-account-sub">
              {auth.user?.orgName || auth.user?.email || auth.region.toUpperCase()}
            </div>
            <div className="nara-account-e2ee">
              <ShieldCheck
                size={12}
                style={{ color: controller?.primaryEncrypted ? 'var(--nara-green)' : 'var(--nara-fg-muted)' }}
              />
              <span>
                {controller?.primaryEncrypted
                  ? `Agent-Net E2EE · ${onlineRunnerCount} Online`
                  : `${controller?.status ?? 'offline'} · ${onlineRunnerCount} Online`}
              </span>
            </div>
          </div>

          <div className="nara-account-divider" />

          {/* Appearance: icon-only 3-mode selector (no outer border; extensible for future color palettes) */}
          <div className="nara-account-section">
            <div className="nara-account-section-label">Appearance</div>
            <div className="nara-theme-segment" role="radiogroup" aria-label="Color Mode">
              {themeOptions.map(({ mode, label, icon: Icon }) => {
                const selected = theme === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={label}
                    className={`nara-theme-option ${selected ? 'active' : ''}`}
                    onClick={() => setTheme(mode)}
                    title={label}
                  >
                    <Icon size={15} />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="nara-account-divider" />

          {/* Unified Status Entry (Devices / Sync / Push / Logs tabs inside) */}
          <div className="nara-account-list">
            <button
              type="button"
              className={`nara-account-item ${navSection === 'status' ? 'active' : ''}`}
              onClick={() => {
                setAccountOpen(false);
                hasAutoLandedRef.current = true;
                setNavSection('status');
              }}
            >
              <Activity size={14} />
              <span className="nara-account-item-label">Status</span>
              {activeSyncErrors > 0 ? (
                <span className="nara-account-item-badge err">{activeSyncErrors} err</span>
              ) : (
                <span className={`nara-account-item-badge ${onlineRunnerCount > 0 ? 'ok' : ''}`}>
                  {onlineRunnerCount} online
                </span>
              )}
            </button>
          </div>

          <div className="nara-account-divider" />

          <div className="nara-account-list">
            <button
              type="button"
              className="nara-account-item danger"
              onClick={async () => {
                setAccountOpen(false);
                hasAutoLandedRef.current = false;
                await api.logout();
                await bootstrap();
              }}
            >
              <LogOut size={14} />
              <span className="nara-account-item-label">退出登录</span>
            </button>
          </div>
        </div>
      )}

      {/* Left Sidebar: Buddy Conversations when in Buddy view, otherwise Amp-style Project Threads */}
      {sidebarOpen &&
        (navSection === 'buddy' && activeBuddy ? (
          <BuddySidebar
            buddy={activeBuddy}
            threads={activeBuddyThreads}
            selectedThreadId={activeThreadId}
            onToggleSidebar={() => setSidebarOpen(false)}
            onSelectThread={(t) => void openThread(t, 'buddy')}
          />
        ) : (
          <ThreadSidebar
            threads={nonBuddyThreads}
            selectedThreadId={navSection === 'threads' ? activeThreadId : null}
            statusMode={statusMode}
            filter={filter}
            filters={filters}
            searchOpen={searchOpen}
            searchQuery={searchQuery}
            initialLoading={syncDiag.lastThreadsSyncAt === null && syncDiag.inFlightThreads}
            canCreateThread={onlineRunnerCount > 0}
            hasMoreOlder={limitPerRunner < 200 && nonBuddyThreads.length >= 20}
            onToggleSidebar={() => setSidebarOpen(false)}
            onToggleSearch={() => setSearchOpen((v) => !v)}
            onSearchChange={setSearchQuery}
            onFilterChange={setFilter}
            onFiltersChange={handleFiltersChange}
            onStatusModeChange={setStatusMode}
            onShowOlder={() => {
              const nextLimit = 200;
              setLimitPerRunner(nextLimit);
              void runThreadsSyncNow('show-older', statusMode, nextLimit);
            }}
            onSelectThread={(t) => void openThread(t, 'threads')}
            onNewThread={() => {
              setNewThreadExecutorId(null);
              setNewThreadOpen(true);
            }}
          />
        ))}

      {/* Main Inset Surface */}
      <div className="nara-main-wrap">
        <main className="nara-main-surface">
          {!sidebarOpen && (
            <button
              type="button"
              className="nara-icon-btn"
              style={{ position: 'absolute', top: 6, left: 8, zIndex: 10 }}
              onClick={() => setSidebarOpen(true)}
              title="展开侧栏 (⌘B)"
              aria-label="Show Sidebar"
            >
              <PanelLeftOpen size={16} />
            </button>
          )}

          {navSection === 'status' ? (
            <StatusView
              runners={runners}
              controller={controller}
              credentialStorageMode={credentialStorageMode}
              logs={logs}
              diag={syncDiag}
              onNewThreadOnRunner={(deviceId) => {
                setNewThreadExecutorId(deviceId);
                setNewThreadOpen(true);
              }}
              onForceSync={() => void runThreadsSyncNow('debug:manual', undefined, undefined, true)}
              onClearSyncDiag={() => setSyncDiag(INITIAL_SYNC_DIAGNOSTICS)}
            />
          ) : activeThread ? (
            <ThreadView
              openTabs={openTabs}
              activeThread={activeThread}
              messages={messages}
              streaming={streaming}
              pendingInteractions={pendingInteractions}
              inTurn={inTurn}
              loadingMessages={loadingMessages}
              onSelectTab={(t) => void openThread(t)}
              onCloseTab={handleCloseTab}
              onNewThread={() => {
                setNewThreadExecutorId(null);
                setNewThreadOpen(true);
              }}
              onSend={async (text, mode) => {
                await api.sendMessage(activeThread.id, text, mode);
                liveStreamRevisionRef.current += 1;
                setInTurn(true);
                setTimeout(() => void loadMessagesForThread(activeThread.id, 'post-send', { silent: true }), 600);
              }}
              onAbort={async () => {
                await api.abortThread(activeThread.id);
              }}
              onArchiveToggle={async () => {
                const next = activeThread.status === 'archived' ? 'active' : 'archived';
                await api.archiveThread(activeThread.id, next);
                handleCloseTab(activeThread.id);
                scheduleThreadsSync('archive-toggle', true);
              }}
              onResolveInteraction={async (requestId, decision) => {
                await api.resolveInteraction(activeThread.executorId, requestId, decision);
                setPendingInteractions((prev) =>
                  prev.filter((e) => (e.request?.requestId ?? e.requestId) !== requestId),
                );
                scheduleThreadsSync('interaction-resolved', true);
              }}
            />
          ) : (
            <HomeView
              onlineRunnerCount={onlineRunnerCount}
              onNewThread={() => {
                setNewThreadExecutorId(null);
                setNewThreadOpen(true);
              }}
              onOpenRunners={() => setNavSection('status')}
            />
          )}
        </main>
      </div>

      {/* Floating Amp-style New Thread Modal */}
      <NewThreadModal
        open={newThreadOpen}
        runners={runners}
        preferredExecutorId={newThreadExecutorId}
        onClose={() => {
          setNewThreadOpen(false);
          setNewThreadExecutorId(null);
        }}
        onCreated={(res) => void handleThreadCreated(res)}
      />
    </div>
  );
}

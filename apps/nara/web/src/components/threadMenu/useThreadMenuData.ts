import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { reconcileTaskTags, taskTagErrorKey, type TaskTag } from '@cindy/maker-shared';
import type { SharedTaskHostState } from '@cindy/device-link';
import { api } from '../../api';
import type { MessageKey } from '../../i18n';
import type { ThreadMenuCapabilities } from '../../threadContextMenuModel';
import type { RunnerProjectOption, UnifiedThread, WorktreeRemovalPreflight } from '../../types';
import {
  getCachedTagCatalog,
  getTagCatalogGeneration,
  updateCachedTagCatalog,
} from './tagCatalogCache';
import type { OpenSubmenu } from './ThreadMenuSubmenus';

const TAG_QUICK_ERROR_MAP: Record<string, MessageKey> = {
  unavailable: 'tags.err.unavailable',
  offline: 'tags.err.offline',
  conflict: 'tags.err.conflict',
  favoritesFull: 'tags.err.favoritesFull',
  alreadyExists: 'tags.err.alreadyExists',
  remoteBusy: 'tags.err.remoteBusy',
  loadFailed: 'tags.err.loadFailed',
  failed: 'tags.err.failed',
};

interface UseThreadMenuDataParams {
  thread: UnifiedThread;
  authScopeKey: string;
  isMainBuddyThread: boolean;
  caps: ThreadMenuCapabilities;
  openSubmenu: OpenSubmenu;
  onTargetSwitch: () => void;
  onTagsChanged: (thread: UnifiedThread, nextTags: TaskTag[], catalog: TaskTag[]) => void;
  onError?: (message: string) => void;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
}

export function useThreadMenuData({
  thread,
  authScopeKey,
  isMainBuddyThread,
  caps,
  openSubmenu,
  onTargetSwitch,
  onTagsChanged,
  onError,
  t,
}: UseThreadMenuDataParams) {
  const [tags, setTags] = useState<TaskTag[]>(() =>
    getCachedTagCatalog(authScopeKey, thread.executorId),
  );
  const [selectedTags, setSelectedTags] = useState<TaskTag[]>(thread.tags ?? []);
  const [tagsUnavailable, setTagsUnavailable] = useState(false);
  const [tagsBusy, setTagsBusy] = useState(false);
  const [hoveredTagId, setHoveredTagId] = useState<string | null>(null);

  const [sharingState, setSharingState] = useState<SharedTaskHostState | null>(null);
  const [projects, setProjects] = useState<RunnerProjectOption[] | null>(null);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState(false);
  const [projectsRetrySeq, setProjectsRetrySeq] = useState(0);
  const preflightRef = useRef<WorktreeRemovalPreflight | null>(null);

  const onTargetSwitchRef = useRef(onTargetSwitch);
  onTargetSwitchRef.current = onTargetSwitch;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const prevTargetKeyRef = useRef(`${authScopeKey}\0${thread.id}`);
  const targetSwitchSeqRef = useRef(0);
  useLayoutEffect(() => {
    const nextKey = `${authScopeKey}\0${thread.id}`;
    if (prevTargetKeyRef.current === nextKey) return;
    prevTargetKeyRef.current = nextKey;
    targetSwitchSeqRef.current += 1;
    onTargetSwitchRef.current();
    setTags(getCachedTagCatalog(authScopeKey, thread.executorId));
    setSelectedTags(thread.tags ?? []);
    setTagsBusy(false);
    setTagsUnavailable(false);
    setHoveredTagId(null);
    setSharingState(null);
    setProjects(null);
    setProjectsLoading(false);
    setProjectsError(false);
    preflightRef.current = null;
  }, [thread.id, thread.executorId, authScopeKey]);

  useEffect(() => {
    if (caps.writesBlocked || isMainBuddyThread) return;
    let alive = true;
    void api
      .getWorktreeRemovalPreview(thread.id)
      .then((res) => {
        if (alive) preflightRef.current = res;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [thread.id, caps.writesBlocked, isMainBuddyThread]);

  useEffect(() => {
    if (!caps.canTag || caps.writesBlocked || !authScopeKey) return;
    let alive = true;
    const capturedScope = authScopeKey;
    const capturedGen = getTagCatalogGeneration();
    void api
      .executeTaskTags(thread.executorId, { action: 'get', sessionIds: [thread.sessionId] })
      .then((res) => {
        if (!alive || capturedGen !== getTagCatalogGeneration()) return;
        updateCachedTagCatalog(capturedScope, thread.executorId, res.tags, capturedGen);
        setTags(res.tags);
        const row = res.sessions.find((s) => s.sessionId === thread.sessionId);
        if (row) {
          setSelectedTags(row.tags);
        } else {
          setSelectedTags((prev) => reconcileTaskTags(prev, res.tags));
        }
      })
      .catch((err) => {
        if (!alive || capturedGen !== getTagCatalogGeneration()) return;
        if (taskTagErrorKey(err, 'get') === 'unavailable') {
          setTagsUnavailable(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [caps.canTag, caps.writesBlocked, authScopeKey, thread.executorId, thread.sessionId]);

  useEffect(() => {
    if (!caps.canShare || caps.writesBlocked) return;
    let alive = true;
    void api
      .invokeSharedTaskHost<SharedTaskHostState>(thread.executorId, {
        action: 'state',
        sessionId: thread.sessionId,
      })
      .then((res) => {
        if (alive) setSharingState(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [caps.canShare, caps.writesBlocked, thread.executorId, thread.sessionId]);

  useEffect(() => {
    if (openSubmenu !== 'move' || projects !== null || caps.writesBlocked) return;
    let alive = true;
    setProjectsLoading(true);
    setProjectsError(false);
    void api
      .getRunnerProjects(thread.executorId)
      .then((rows) => {
        if (alive) setProjects(rows);
      })
      .catch(() => {
        if (alive) setProjectsError(true);
      })
      .finally(() => {
        if (alive) setProjectsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [openSubmenu, projects, caps.writesBlocked, thread.executorId, projectsRetrySeq]);

  const toggleTagQuick = async (tag: TaskTag) => {
    if (tagsBusy || caps.writesBlocked || !authScopeKey) return;
    const attached = selectedTags.some((tItem) => tItem.id === tag.id);
    const action = attached ? 'detach' : 'attach';
    const capturedScope = authScopeKey;
    const capturedThread = thread;
    const capturedSwitchSeq = targetSwitchSeqRef.current;
    const capturedGen = getTagCatalogGeneration();
    setTagsBusy(true);
    try {
      const res = await api.executeTaskTags(capturedThread.executorId, {
        action,
        sessionIds: [capturedThread.sessionId],
        tagIds: [tag.id],
      });
      if (capturedGen !== getTagCatalogGeneration()) return;
      updateCachedTagCatalog(capturedScope, capturedThread.executorId, res.tags, capturedGen);
      const next = res.sessions.find((s) => s.sessionId === capturedThread.sessionId)?.tags ?? [];
      onTagsChanged(capturedThread, next, res.tags);
      if (mountedRef.current && targetSwitchSeqRef.current === capturedSwitchSeq) {
        setTags(res.tags);
        setSelectedTags(next);
      }
    } catch (err) {
      if (capturedGen !== getTagCatalogGeneration()) return;
      const errKey = taskTagErrorKey(err, action);
      onError?.(t(TAG_QUICK_ERROR_MAP[errKey] ?? 'tags.err.failed'));
    } finally {
      if (mountedRef.current && targetSwitchSeqRef.current === capturedSwitchSeq) {
        setTagsBusy(false);
      }
    }
  };

  const retryProjects = () => {
    setProjects(null);
    setProjectsError(false);
    setProjectsRetrySeq((seq) => seq + 1);
  };

  return {
    tags,
    selectedTags,
    tagsUnavailable,
    tagsBusy,
    hoveredTagId,
    setHoveredTagId,
    sharingState,
    projects,
    projectsLoading,
    projectsError,
    preflightRef,
    toggleTagQuick,
    retryProjects,
  };
}

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { BellOff, BellRing, CalendarClock, GitBranch, Lock, MessageSquare, MessageSquarePlus, Monitor, RefreshCw } from 'lucide-react';
import {
  applyMobileTemplateParams,
  deriveMobileScheduleSessionMode,
  hasMobileScheduleRealBinding,
  updateDraftBoundSessionId,
  updateDraftSessionMode,
  updateDraftWorkspaceKind,
  validateMobileScheduleDraft,
  type MobileScheduleDraft,
} from '@cindy/maker-shared/schedule-form';
import { registerAccountCacheReset } from '../../accountCacheReset';
import { api } from '../../api';
import { openParameters } from '../../automationTemplates';
import { isCronExpr } from '../../cronFires';
import type { RemoteScheduleWriteInput } from '@cindy/maker-shared/schedule-types';
import { useI18n } from '../../i18n';
import {
  formatFallbackModelDisplay,
  matchThreadModelSelection,
  reconcileModelSelection,
  resolveSelectedModel,
  type ModelSelectionState,
} from '../../modelPicker';
import {
  chooseDraftModel,
  draftFromRecord,
  isTimingLocked,
  pinModelLocation,
  rebaseDraft,
  saveScheduleEdit,
  scheduleCreateInput,
  scheduleExtras,
  findCreatedSchedule,
} from '../../scheduleEditing';
import { formatScheduleCadence } from '../../schedules';
import { makeThreadKey, parseThreadKey } from '../../threadKey';
import type { RunnerDevice, UnifiedSchedule, UnifiedThread } from '../../types';
import { DevicePicker, WorkdirPicker } from '../ComposerPickers';
import { ModelPicker } from '../ModelPicker';
import {
  readSavedDirModelSelection,
  readSavedExecutorFallbackModelSelection,
  readSavedWorkingDir,
  resolveInitialExecutorId,
} from '../newThread/prefs';
import { useProjectDirNames } from '../newThread/useProjectDirNames';
import { Reveal } from '../Reveal';
import { Spinner } from '../Spinner';
import { automationSaveErrorText } from './automationErrors';
import {
  nameFromPrompt,
  readAutomationSeed,
  type AutomationSeed,
  type AutomationSeedResult,
  type AutomationSource,
} from './automationSeed';
import { Segmented } from './Segmented';
import { bindableThreads, ThreadBindingPicker } from './ThreadBindingPicker';
import {
  isRunnerReady,
  readWriteSupport,
  useAutomationDevice,
  useDesktopNotificationSupport,
} from './useAutomationDevice';
import { isUncertainDeliveryError } from '../../net/uncertainDelivery';
import { WhenField } from './WhenField';

const LIST_WAIT_MS = 4_000;
const MAX_KEPT_DRAFTS = 24;
const keptDrafts = new Map<string, AutomationSeed>();
const draftResetListeners = new Set<() => void>();
let draftEpoch = 0;

function subscribeDraftReset(listener: () => void): () => void {
  draftResetListeners.add(listener);
  return () => {
    draftResetListeners.delete(listener);
  };
}

function getDraftEpoch(): number {
  return draftEpoch;
}

function rememberDraft(key: string, seed: AutomationSeed): void {
  keptDrafts.delete(key);
  keptDrafts.set(key, seed);
  while (keptDrafts.size > MAX_KEPT_DRAFTS) {
    const oldest = keptDrafts.keys().next().value;
    if (oldest === undefined) break;
    keptDrafts.delete(oldest);
  }
}

export function clearAutomationEditorDrafts(): void {
  draftEpoch += 1;
  keptDrafts.clear();
  for (const listener of [...draftResetListeners]) listener();
}

registerAccountCacheReset(clearAutomationEditorDrafts);

export interface AutomationEditorProps {
  source: AutomationSource;
  schedules: readonly UnifiedSchedule[];
  threads: readonly UnifiedThread[];
  runners: readonly RunnerDevice[];
  accountScope: string;
  isMobile: boolean;
  leadingControl?: ReactNode;
  onDone: (scheduleId: string | null) => void;
}

export function AutomationEditor(props: AutomationEditorProps) {
  const { source, threads, runners, leadingControl, onDone } = props;
  const { t } = useI18n();
  const resetEpoch = useSyncExternalStore(subscribeDraftReset, getDraftEpoch);
  const key = JSON.stringify([resetEpoch, props.accountScope, source]);
  const [settled, setSettled] = useState<{
    key: string;
    result: AutomationSeedResult | { status: 'error' };
  } | null>(null);
  const result = settled?.key === key ? settled.result : null;
  const online = useMemo(() => runners.filter(isRunnerReady), [runners]);
  const firstDevice = resolveInitialExecutorId(online, null, null);
  const needsDevice = !source.scheduleId && !source.copyId && !source.threadId;
  const waiting = needsDevice && !firstDevice;
  const latest = useRef({ threads, t, firstDevice });
  latest.current = { threads, t, firstDevice };

  useEffect(() => {
    if (waiting) return;
    const kept = keptDrafts.get(key);
    if (kept) {
      setSettled({ key, result: { status: 'ready', seed: kept } });
      return;
    }
    let active = true;
    setSettled(null);
    const { firstDevice, ...context } = latest.current;
    const deviceId = source.deviceId ?? firstDevice;
    readAutomationSeed(source, {
      ...context,
      deviceId,
      workingDir: deviceId ? (readSavedWorkingDir(deviceId) ?? '') : '',
    }).then(
      (next) => active && setSettled({ key, result: next }),
      () => active && setSettled({ key, result: { status: 'error' } }),
    );
    return () => {
      active = false;
    };
  }, [key, waiting]);

  const fallback = (title: string) => (
    <div className="nara-route-fallback">
      <Lock size={18} strokeWidth={1.7} aria-hidden="true" />
      <div className="nara-route-fallback-title">{title}</div>
      <button type="button" className="nara-btn-secondary" onClick={() => onDone(source.scheduleId ?? null)}>
        {t('automations.backToList')}
      </button>
    </div>
  );
  if (!waiting && result?.status === 'ready') {
    return <AutomationForm key={key} {...props} seed={result.seed} draftKey={key} online={online} />;
  }
  return (
    <div className="nara-home-shell">
      {leadingControl && <div className="nara-home-topbar">{leadingControl}</div>}
      <div className="nara-home">
        {waiting ? (
          <div className="nara-empty-muted">{t('automationEditor.noDevices')}</div>
        ) : result?.status === 'blocked' ? (
          fallback(t(`automationEditor.blocked.${result.reason}`))
        ) : result?.status === 'missing' ? (
          fallback(t('automations.unavailableTitle'))
        ) : result?.status === 'error' ? (
          fallback(t('automationEditor.loadFailed'))
        ) : null}
      </div>
    </div>
  );
}

function AutomationForm({
  source,
  schedules,
  threads,
  runners,
  online,
  accountScope,
  leadingControl,
  onDone,
  seed,
  draftKey,
}: AutomationEditorProps & {
  seed: AutomationSeed;
  draftKey: string;
  online: readonly RunnerDevice[];
}) {
  const { t, locale } = useI18n();
  const editing = Boolean(source.scheduleId);
  const [deviceId, setDeviceId] = useState(seed.deviceId);
  const [draft, setDraft] = useState(seed.draft);
  const [record, setRecord] = useState(seed.record);
  const [modelChosen, setModelChosen] = useState(seed.modelChosen);
  const [once, setOnce] = useState(seed.once);
  const [params, setParams] = useState<Record<string, string>>({});
  const [openPicker, setOpenPicker] = useState<'device' | 'folder' | 'model' | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const done = useRef(false);
  const alive = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const device = useAutomationDevice(deviceId);
  const runner = runners.find((item) => item.deviceId === deviceId) ?? null;
  const canReach = runner !== null && isRunnerReady(runner);
  const canNotify = useDesktopNotificationSupport(deviceId, canReach);
  const resolveDirName = useProjectDirNames({
    threads,
    executorId: deviceId,
    projectAliases: device.aliases,
    platform: runner?.platform || 'darwin',
    workingDir: draft.workingDir,
    recentDirs: device.recentDirs,
  });
  const edit = (patch: Partial<MobileScheduleDraft>) => setDraft((current) => ({ ...current, ...patch }));

  const mode = deriveMobileScheduleSessionMode(draft);
  const target = draft.targetSessionId
    ? threads.find((item) => item.id === makeThreadKey(deviceId, draft.targetSessionId))
    : undefined;
  const boundThread = mode === 'bound' ? target : undefined;
  const isBound = mode === 'bound';
  const placeFixed = isBound || (mode === 'persistent' && Boolean(draft.targetSessionId.trim()));

  useEffect(() => {
    if (editing || modelChosen || device.catalog.allItems.length === 0) return;
    setDraft((current) => {
      if (deriveMobileScheduleSessionMode(current) === 'bound') {
        return current.model
          ? { ...current, model: '', providerId: '', effort: '', fastMode: false, modelAgentKind: undefined, modelAgentDeviceId: undefined }
          : current;
      }
      if (current.model) return current;
      const saved =
        readSavedDirModelSelection(deviceId, current.workingDir) ??
        readSavedExecutorFallbackModelSelection(accountScope, deviceId);
      const resolved = resolveSelectedModel(reconcileModelSelection(saved, device.catalog), device.catalog);
      return resolved ? chooseDraftModel(current, resolved) : current;
    });
  }, [editing, modelChosen, device.catalog, deviceId, isBound, accountScope]);

  const boundToReview = boundThread?.source === 'review';
  useEffect(() => {
    if (boundToReview && !editing) setDraft((current) => updateDraftSessionMode(current, 'fresh'));
  }, [boundToReview, editing]);

  const kept = useRef<AutomationSeed>(seed);
  kept.current = { ...seed, deviceId, draft, modelChosen, once };
  useEffect(() => {
    const epoch = draftEpoch;
    return () => {
      if (epoch !== draftEpoch) return;
      const { draft: last } = kept.current;
      if (editing || done.current || !last.prompt.trim() || last.prompt === seed.draft.prompt) {
        keptDrafts.delete(draftKey);
      } else {
        rememberDraft(draftKey, kept.current);
      }
    };
  }, [draftKey, editing, seed]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!createdId) return;
    const finish = () => {
      done.current = true;
      onDoneRef.current(createdId);
    };
    if (schedules.some((item) => item.id === createdId)) return finish();
    const timer = window.setTimeout(finish, LIST_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [createdId, schedules]);

  const route =
    boundThread && !draft.model
      ? {
          agentKind: boundThread.agentKind,
          model: boundThread.model,
          providerId: boundThread.providerId,
          agentDeviceId: boundThread.agentDeviceId,
          effort: boundThread.effort,
          fastMode: boundThread.fastMode,
        }
      : {
          agentKind: draft.modelAgentKind ?? draft.agentKind,
          model: draft.model,
          providerId: draft.providerId,
          agentDeviceId: draft.modelAgentDeviceId,
          effort: draft.effort,
          fastMode: draft.fastMode,
        };
  const selection = matchThreadModelSelection(route, device.catalog, { localDeviceId: deviceId });
  const fallbackDisplay = route.model ? formatFallbackModelDisplay(route) : null;
  const chooseModel = (next: ModelSelectionState) => {
    const resolved = resolveSelectedModel(next, device.catalog);
    if (!resolved) return;
    setModelChosen(true);
    setDraft((current) => chooseDraftModel(current, resolved, Boolean(target?.agentDeviceId)));
  };
  const chooseDevice = (next: string) => {
    if (next === deviceId) return;
    setDeviceId(next);
    setModelChosen(false);
    setDraft((current) => ({
      ...updateDraftSessionMode(current, mode === 'persistent' ? 'persistent' : 'fresh'),
      workingDir: '',
      workspaceKind: 'dialogue',
      useWorktree: false,
      model: '',
      providerId: '',
      effort: '',
      fastMode: false,
      modelAgentKind: undefined,
      modelAgentDeviceId: undefined,
    }));
  };
  const chooseFolder = (workingDir: string) =>
    setDraft((current) => ({
      ...updateDraftWorkspaceKind(current, workingDir ? 'project' : 'dialogue'),
      workingDir,
    }));

  const parameters = openParameters(draft.prompt, seed.template);
  const missingParameter = parameters.some((item) => item.required && !(params[item.key] ?? item.default ?? '').trim());
  const finalDraft: MobileScheduleDraft = {
    ...draft,
    name: draft.name.trim() || nameFromPrompt(draft.prompt),
    prompt:
      parameters.length > 0 && !missingParameter
        ? applyMobileTemplateParams(draft.prompt, params, seed.template?.parameters)
        : draft.prompt,
  };
  const runsOnce = once === true && draft.runMode !== 'manual';
  const timingLocked = record ? isTimingLocked(record) : false;
  const cronValid =
    timingLocked || draft.runMode === 'manual' || Boolean(draft.intervalMinutes) || isCronExpr(draft.cronExpr);
  const ready =
    canReach && !missingParameter && cronValid && validateMobileScheduleDraft(finalDraft) === null;
  const extras = record ? scheduleExtras(record) : [];
  const listed = source.scheduleId ? schedules.find((item) => item.id === source.scheduleId) : undefined;

  const settleCreated = (id: string | null) => {
    done.current = true;
    if (!alive.current) {
      if (keptDrafts.get(draftKey) === kept.current) keptDrafts.delete(draftKey);
    } else if (id) setCreatedId(id);
    else onDoneRef.current(null);
  };

  const save = async () => {
    setSaving(true);
    setNotice(null);
    let input: RemoteScheduleWriteInput | null = null;
    try {
      const support = await readWriteSupport(deviceId);
      if (!alive.current) return;
      if (!editing) {
        input = scheduleCreateInput(finalDraft, support, runsOnce);
        const created = await api.createSchedule(deviceId, input);
        settleCreated(created ? makeThreadKey(deviceId, created.id) : null);
        return;
      }
      const target = parseThreadKey(source.scheduleId!)!;
      const baseline = draftFromRecord(record!);
      const saved = await saveScheduleEdit(
        {
          read: () => api.readScheduleRecord(target.executorId, target.sessionId),
          write: (patch, expected) => api.updateSchedule(target.executorId, target.sessionId, patch, expected),
        },
        { record: record!, baseline, draft: finalDraft, support },
      );
      if (!alive.current) return;
      setSaving(false);
      if (saved.status === 'saved') return onDone(source.scheduleId!);
      if (saved.status === 'missing') {
        return setNotice({ tone: 'error', text: t('automations.unavailableTitle') });
      }
      setRecord(saved.latest);
      setDraft(rebaseDraft(draft, baseline, draftFromRecord(saved.latest)));
      setRevision((value) => value + 1);
      setNotice({ tone: 'info', text: t('automationEditor.conflict') });
    } catch (error) {
      if (input && isUncertainDeliveryError(error)) {
        const found = await findCreatedSchedule(
          { deviceId, input, knownIds: new Set(schedules.map((item) => item.id)) },
          api.listSchedules,
          api.readScheduleRecord,
        );
        if (found) return settleCreated(found);
        setSaving(false);
        return setNotice({ tone: 'error', text: t('automationEditor.unconfirmed') });
      }
      setSaving(false);
      setNotice({ tone: 'error', text: automationSaveErrorText(error, t, runner?.name ?? deviceId) });
    }
  };

  const cancel = () => {
    done.current = true;
    onDone(source.scheduleId ?? null);
  };
  const toggles = [
    { key: 'silentWhenIdle', icon: <BellOff size={13} />, label: t('automationEditor.quiet'), shown: true },
    { key: 'notifyDesktop', icon: <BellRing size={13} />, label: t('automationEditor.notify'), shown: canNotify },
    {
      key: 'useWorktree',
      icon: <GitBranch size={13} />,
      label: t('automationEditor.worktree'),
      shown: draft.workspaceKind === 'project' && !placeFixed,
    },
  ] as const;

  return (
    <div className="nara-home-shell">
      {leadingControl && <div className="nara-home-topbar">{leadingControl}</div>}
      <form
        className="nara-desk is-overview nara-auto-editor"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !saving) void save();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }}
      >
        <header className="nara-auto-editor-head">
          <input
            className="nara-auto-editor-name"
            aria-label={t('automationEditor.name')}
            placeholder={nameFromPrompt(draft.prompt) || t('automationEditor.new')}
            value={draft.name}
            maxLength={120}
            readOnly={saving}
            onChange={(event) => edit({ name: event.target.value })}
          />
          <button type="button" className="nara-btn-secondary" disabled={saving} onClick={cancel}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="nara-btn-primary nara-auto-editor-save" disabled={!ready || saving} aria-busy={saving}>
            <span className={saving ? 'is-hidden' : undefined}>
              {editing ? t('common.save') : t('automationEditor.create')}
            </span>
            {saving && <Spinner size={13} />}
          </button>
        </header>
        <Reveal open={notice !== null} className="nara-auto-editor-notice">
          <div className={`nara-auto-notice is-${notice?.tone ?? 'info'}`} role={notice?.tone === 'error' ? 'alert' : 'status'}>
            {notice?.text}
          </div>
        </Reveal>
        <section className="nara-auto-editor-card nara-m-rise" inert={saving}>
          <textarea
            className="nara-auto-editor-prompt"
            aria-label={t('automations.field.prompt')}
            placeholder={t('automationEditor.prompt')}
            value={draft.prompt}
            autoFocus={!editing && !seed.template}
            rows={5}
            onChange={(event) => edit({ prompt: event.target.value })}
          />
          {parameters.map((parameter) => (
            <label key={parameter.key} className="nara-auto-editor-param">
              <span>{parameter.label}</span>
              <input
                type={parameter.type === 'number' ? 'number' : 'text'}
                list={parameter.options?.length ? `param-${parameter.key}` : undefined}
                placeholder={parameter.placeholder || parameter.default}
                value={params[parameter.key] ?? ''}
                autoFocus={parameter === parameters[0]}
                onChange={(event) => setParams((current) => ({ ...current, [parameter.key]: event.target.value }))}
              />
              {parameter.options?.length ? (
                <datalist id={`param-${parameter.key}`}>
                  {parameter.options.map((option) => (
                    <option key={option} value={option} />
                  ))}
                </datalist>
              ) : null}
            </label>
          ))}
          <div className="nara-auto-editor-place">
            {editing ? (
              <button type="button" className="nara-composer-pill" disabled>
                <Monitor size={14} className="nara-composer-pill-icon" aria-hidden="true" />
                <span className="nara-composer-pill-label">{runner?.name ?? deviceId}</span>
              </button>
            ) : (
              <DevicePicker
                runners={online}
                value={deviceId}
                open={openPicker === 'device'}
                onOpenChange={(open) => setOpenPicker(open ? 'device' : null)}
                onSelect={chooseDevice}
              />
            )}
            <WorkdirPicker
              value={isBound ? (boundThread?.projectDir ?? boundThread?.workingDir ?? '') : draft.workspaceKind === 'project' ? draft.workingDir : ''}
              recentDirs={device.recentDirs}
              resolveDirName={resolveDirName}
              deviceName={runner?.name}
              loading={device.loading}
              disabled={placeFixed}
              open={openPicker === 'folder'}
              onOpenChange={(open) => setOpenPicker(open ? 'folder' : null)}
              onSelect={chooseFolder}
            />
            <ModelPicker
              catalog={device.catalog}
              selection={selection}
              fallbackDisplay={fallbackDisplay}
              loading={device.loading}
              disabled={!canReach}
              homeDeviceName={runner?.name ?? null}
              homeDeviceId={deviceId}
              open={openPicker === 'model'}
              onOpenChange={(open) => setOpenPicker(open ? 'model' : null)}
              onSelect={chooseModel}
            />
          </div>
        </section>
        <section
          className="nara-auto-editor-card nara-m-rise"
          style={{ '--nara-i': 2 } as CSSProperties}
          inert={saving}
        >
          <div className="nara-auto-editor-row">
            <h2>{t('automationEditor.when')}</h2>
            {timingLocked ? (
              <span className="nara-auto-editor-fixed" title={t('automationEditor.kept')}>
                <Lock size={12} aria-hidden="true" />
                {listed
                  ? formatScheduleCadence(listed, t as (key: string, params?: Record<string, string | number>) => string, locale)
                  : t('automationEditor.kept')}
              </span>
            ) : (
              <WhenField key={revision} draft={draft} once={runsOnce} onChange={setDraft} />
            )}
          </div>
          <div className="nara-auto-editor-row">
            <h2>{t('automationEditor.thread')}</h2>
            <div className="nara-auto-editor-thread">
              <Segmented
                label={t('automationEditor.thread')}
                value={mode}
                options={[
                  { value: 'fresh', label: t('automationEditor.mode.fresh'), icon: <MessageSquarePlus size={14} /> },
                  { value: 'persistent', label: t('automationEditor.mode.persistent'), icon: <RefreshCw size={13} /> },
                  { value: 'bound', label: t('automationEditor.mode.bound'), icon: <MessageSquare size={14} /> },
                ]}
                onChange={(next) =>
                  setDraft((current) => {
                    const kept = next === 'persistent' && record?.persistentSession ? draftFromRecord(record) : null;
                    return updateDraftSessionMode(
                      {
                        ...current,
                        ...(kept?.targetSessionId
                          ? {
                              workspaceKind: kept.workspaceKind,
                              workingDir: kept.workingDir,
                              useWorktree: kept.useWorktree,
                            }
                          : {}),
                        targetSessionId: kept?.targetSessionId ?? '',
                      },
                      next,
                    );
                  })
                }
              />
              {isBound && (
                <div className="nara-m-pop">
                  <ThreadBindingPicker
                    threads={bindableThreads(threads, deviceId)}
                    value={hasMobileScheduleRealBinding(draft) ? draft.targetSessionId : ''}
                    onSelect={(thread) =>
                      setDraft((current) =>
                        updateDraftBoundSessionId(
                          thread.agentDeviceId && !target?.agentDeviceId ? pinModelLocation(current) : current,
                          thread.sessionId,
                          (thread.agentKind ?? undefined) as Parameters<typeof updateDraftBoundSessionId>[2],
                        ),
                      )
                    }
                  />
                </div>
              )}
            </div>
          </div>
          <div className="nara-auto-editor-row is-options">
            {once !== null && draft.runMode !== 'manual' && (
              <button
                type="button"
                className={`nara-auto-toggle${once ? ' is-on' : ''}`}
                aria-pressed={once}
                data-toggle="once"
                onClick={() => setOnce(!once)}
              >
                <CalendarClock size={13} />
                {t('automations.cadence.once')}
              </button>
            )}
            {toggles
              .filter((toggle) => toggle.shown)
              .map((toggle) => (
                <button
                  key={toggle.key}
                  type="button"
                  className={`nara-auto-toggle${draft[toggle.key] ? ' is-on' : ''}`}
                  aria-pressed={draft[toggle.key]}
                  onClick={() => edit({ [toggle.key]: !draft[toggle.key] })}
                >
                  {toggle.icon}
                  {toggle.label}
                </button>
              ))}
            {extras.map((extra) => (
              <span key={extra} className="nara-auto-editor-fixed" title={t('automationEditor.kept')}>
                <Lock size={11} aria-hidden="true" />
                {t(`automationEditor.extra.${extra}`)}
              </span>
            ))}
            {seed.notCopied.length > 0 && (
              <span className="nara-auto-editor-fixed is-plain">
                {t('automationEditor.notCopied', {
                  items: seed.notCopied.map((extra) => t(`automationEditor.extra.${extra}`)).join(' · '),
                })}
              </span>
            )}
          </div>
        </section>
      </form>
    </div>
  );
}

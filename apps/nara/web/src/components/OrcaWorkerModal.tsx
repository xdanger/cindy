import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, Plus, Shield, ShieldCheck, Users, X } from 'lucide-react';
import {
  createWorkerLabel,
  DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  normalizeOrcaWorkerLabel,
  normalizeOrcaWorkerRole,
  ORCA_PREDEFINED_WORKER_ROLES,
  type OrcaTeamWorker,
  type OrcaWorkerAgentKind,
  type OrcaWorkerPermissionMode,
} from '@cindy/maker-shared/orca-team';
import { useI18n, type MessageKey } from '../i18n';
import { useRunnerModelCatalog } from '../useRunnerModelCatalog';
import type {
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaUpdateWorkerOptions,
  RunnerDevice,
  UnifiedThread,
} from '../types';

export type OrcaWorkerModalMode =
  | { kind: 'start' }
  | { kind: 'create' }
  | { kind: 'edit'; worker: OrcaTeamWorker };

const PREDEFINED_ROLE_LABEL_KEYS: Record<(typeof ORCA_PREDEFINED_WORKER_ROLES)[number], MessageKey> = {
  reviewer: 'orca.role.reviewer',
  developer: 'orca.role.developer',
  tester: 'orca.role.tester',
};

function defaultAgentForLead(leadThread: UnifiedThread): OrcaWorkerAgentKind {
  if (leadThread.agentKind === 'codex') return 'codex';
  if (leadThread.agentKind === 'pi') return 'pi';
  return 'claude-code';
}

function agentDisplayName(agent: OrcaWorkerAgentKind): string {
  if (agent === 'codex') return 'Codex';
  if (agent === 'pi') return 'Pi';
  return 'Claude Code';
}

export function OrcaWorkerModal({
  mode,
  leadThread,
  existingWorkers,
  runners,
  onClose,
  onStartCollab,
  onCreateWorker,
  onUpdateWorker,
}: {
  mode: OrcaWorkerModalMode;
  leadThread: UnifiedThread;
  existingWorkers: readonly OrcaTeamWorker[];
  runners: readonly RunnerDevice[];
  onClose: () => void;
  onStartCollab: (options: OrcaEnableTeamOptions) => Promise<void>;
  onCreateWorker: (options: OrcaCreateWorkerOptions) => Promise<void>;
  onUpdateWorker: (workerId: string, patch: OrcaUpdateWorkerOptions) => Promise<void>;
}) {
  const { t } = useI18n();
  const isEdit = mode.kind === 'edit';
  const isStart = mode.kind === 'start';

  const onlineRunners = useMemo(
    () => runners.filter((r) => r.online && r.remoteControlEnabled),
    [runners],
  );

  const [role, setRole] = useState<string>(() =>
    isEdit ? mode.worker.role : ORCA_PREDEFINED_WORKER_ROLES[0],
  );
  const [customRoleOpen, setCustomRoleOpen] = useState(false);
  const [customRoleInput, setCustomRoleInput] = useState('');
  const [labelInput, setLabelInput] = useState<string>(() =>
    isEdit ? (mode.worker.label ?? '') : '',
  );
  const [task, setTask] = useState('');
  const [agent, setAgent] = useState<OrcaWorkerAgentKind>(() => defaultAgentForLead(leadThread));
  const [selectedModelKey, setSelectedModelKey] = useState<string>('');
  const [permissionMode, setPermissionMode] = useState<OrcaWorkerPermissionMode>(
    DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  );
  const [executionDeviceId, setExecutionDeviceId] = useState<string>(leadThread.executorId);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const taskInputRef = useRef<HTMLTextAreaElement | null>(null);
  const roleInputRef = useRef<HTMLInputElement | null>(null);

  const targetExecutorId = isEdit ? leadThread.executorId : executionDeviceId || leadThread.executorId;
  const { catalog } = useRunnerModelCatalog({
    executorId: targetExecutorId,
    enabled: !isEdit && Boolean(targetExecutorId),
    pickerOpen: !isEdit,
  });

  const modelChoices = useMemo(() => {
    const out: Array<{
      key: string;
      agent: OrcaWorkerAgentKind;
      modelId: string;
      providerId: string | null;
      label: string;
    }> = [];
    const seen = new Set<string>();
    for (const item of catalog.allItems) {
      if (item.kind !== 'builtin') continue;
      const harness = item.defaultHarness;
      const workerAgent: OrcaWorkerAgentKind | null =
        harness === 'claude-code' || harness === 'codex' || harness === 'pi'
          ? harness
          : null;
      if (!workerAgent) continue;
      const key = `${workerAgent}|${item.modelId}|${item.providerId ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        agent: workerAgent,
        modelId: item.modelId,
        providerId: item.providerId || null,
        label: `${item.displayName || item.modelId}${item.providerName ? ` · ${item.providerName}` : ''}`,
      });
    }
    return out;
  }, [catalog.allItems]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, submitting]);

  useEffect(() => {
    if (isEdit) {
      roleInputRef.current?.focus();
    } else {
      taskInputRef.current?.focus();
    }
  }, [isEdit]);

  const effectiveRole = customRoleOpen ? customRoleInput.trim() : role.trim();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);

    const validatedRole = normalizeOrcaWorkerRole(effectiveRole);
    if (!validatedRole.ok) {
      setErrorMsg(validatedRole.message);
      return;
    }

    if (isEdit) {
      const patch: OrcaUpdateWorkerOptions = {};
      if (validatedRole.value !== mode.worker.role) {
        patch.role = validatedRole.value;
      }
      const trimmedLabel = labelInput.trim();
      if (trimmedLabel && trimmedLabel !== (mode.worker.label ?? '')) {
        const validatedLabel = normalizeOrcaWorkerLabel(trimmedLabel);
        if (!validatedLabel.ok) {
          setErrorMsg(validatedLabel.message);
          return;
        }
        patch.label = validatedLabel.value;
      }
      if (!patch.role && !patch.label) {
        onClose();
        return;
      }
      setSubmitting(true);
      try {
        await onUpdateWorker(mode.worker.workerId, patch);
        onClose();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const existingLabels = existingWorkers
      .map((w) => w.label)
      .filter((v): v is string => typeof v === 'string' && v.length > 0);
    const derivedLabel = createWorkerLabel(validatedRole.value, existingLabels);
    const chosenModel = modelChoices.find((m) => m.key === selectedModelKey) ?? null;
    const effectiveAgent = chosenModel ? chosenModel.agent : agent;
    const remoteExecId =
      executionDeviceId && executionDeviceId !== leadThread.executorId
        ? executionDeviceId
        : undefined;
    const trimmedTask = task.trim() || undefined;

    setSubmitting(true);
    try {
      if (isStart) {
        await onStartCollab({
          workerAgent: effectiveAgent,
          role: validatedRole.value,
          label: derivedLabel,
          ...(trimmedTask ? { delegateTask: trimmedTask } : {}),
          ...(chosenModel ? { model: chosenModel.modelId } : {}),
          ...(chosenModel?.providerId ? { providerId: chosenModel.providerId } : {}),
          workerPermissionMode: permissionMode,
          ...(remoteExecId ? { executionDeviceId: remoteExecId } : {}),
        });
      } else {
        await onCreateWorker({
          role: validatedRole.value,
          label: derivedLabel,
          agent: effectiveAgent,
          ...(trimmedTask ? { initialTask: trimmedTask } : {}),
          ...(chosenModel ? { model: chosenModel.modelId } : {}),
          ...(chosenModel?.providerId ? { providerId: chosenModel.providerId } : {}),
          workerPermissionMode: permissionMode,
          ...(remoteExecId ? { executionDeviceId: remoteExecId } : {}),
        });
      }
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const titleText = isEdit
    ? t('orca.action.editWorker')
    : isStart
      ? t('orca.action.start')
      : t('orca.action.addWorker');

  const submitLabel = submitting
    ? t('orca.modal.submitting')
    : isEdit
      ? t('orca.modal.submitEdit')
      : isStart
        ? t('orca.modal.submitStart')
        : t('orca.modal.submitCreate');

  return (
    <div
      className="nara-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="nara-modal nara-orca-modal"
        role="dialog"
        aria-modal="true"
        aria-label={titleText}
      >
        <div className="nara-modal-header">
          <div className="nara-orca-modal-title-row">
            <Users size={15} strokeWidth={1.85} />
            <h2 className="nara-modal-title">{titleText}</h2>
          </div>
          <button
            type="button"
            className="nara-icon-btn"
            onClick={onClose}
            disabled={submitting}
            title={t('overlay.close')}
            aria-label={t('overlay.close')}
          >
            <X size={15} />
          </button>
        </div>

        <form className="nara-orca-modal-body" onSubmit={(e) => void handleSubmit(e)}>
          {isStart && <p className="nara-orca-modal-intro">{t('orca.modal.startIntro')}</p>}

          {isEdit ? (
            <>
              <label className="nara-orca-field">
                <span className="nara-orca-field-label">{t('orca.modal.roleLabel')}</span>
                <input
                  ref={roleInputRef}
                  type="text"
                  className="nara-input"
                  value={role}
                  maxLength={32}
                  onChange={(e) => setRole(e.target.value)}
                  disabled={submitting}
                />
              </label>
              <label className="nara-orca-field">
                <span className="nara-orca-field-label">{t('orca.modal.labelField')}</span>
                <input
                  type="text"
                  className="nara-input"
                  value={labelInput}
                  maxLength={32}
                  onChange={(e) => setLabelInput(e.target.value)}
                  disabled={submitting}
                />
                <span className="nara-orca-field-hint">{t('orca.modal.labelHint')}</span>
              </label>
            </>
          ) : (
            <>
              <div className="nara-orca-field">
                <span className="nara-orca-field-label">{t('orca.modal.roleLabel')}</span>
                <div className="nara-orca-role-chips" role="radiogroup" aria-label={t('orca.modal.roleLabel')}>
                  {ORCA_PREDEFINED_WORKER_ROLES.map((preset) => {
                    const active = !customRoleOpen && role === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`nara-orca-role-chip ${active ? 'active' : ''}`}
                        onClick={() => {
                          setCustomRoleOpen(false);
                          setRole(preset);
                        }}
                        disabled={submitting}
                      >
                        {t(PREDEFINED_ROLE_LABEL_KEYS[preset])}
                      </button>
                    );
                  })}
                  {customRoleOpen ? (
                    <input
                      type="text"
                      className="nara-orca-role-custom-input"
                      value={customRoleInput}
                      maxLength={32}
                      autoFocus
                      placeholder={t('orca.role.customPlaceholder')}
                      onChange={(e) => setCustomRoleInput(e.target.value)}
                      disabled={submitting}
                    />
                  ) : (
                    <button
                      type="button"
                      className="nara-orca-role-add-chip"
                      onClick={() => {
                        setCustomRoleOpen(true);
                        setCustomRoleInput('');
                      }}
                      disabled={submitting}
                      title={t('orca.role.addCustom')}
                      aria-label={t('orca.role.addCustom')}
                    >
                      <Plus size={13} />
                    </button>
                  )}
                </div>
              </div>

              <div className="nara-orca-task-box">
                <textarea
                  ref={taskInputRef}
                  className="nara-orca-task-textarea"
                  rows={3}
                  value={task}
                  onChange={(e) => setTask(e.target.value)}
                  placeholder={t('orca.modal.taskPlaceholder')}
                  disabled={submitting}
                />
                <div className="nara-orca-task-toolbar">
                  <button
                    type="button"
                    className={`nara-orca-perm-btn ${permissionMode === 'bypassPermissions' ? 'full' : ''}`}
                    onClick={() =>
                      setPermissionMode((prev) =>
                        prev === 'bypassPermissions' ? 'auto' : 'bypassPermissions',
                      )
                    }
                    disabled={submitting}
                    title={t('orca.modal.permissionLabel')}
                  >
                    {permissionMode === 'bypassPermissions' ? (
                      <ShieldCheck size={13} />
                    ) : (
                      <Shield size={13} />
                    )}
                    <span>
                      {permissionMode === 'bypassPermissions'
                        ? t('orca.modal.permissionFull')
                        : t('orca.modal.permissionAuto')}
                    </span>
                  </button>

                  <select
                    className="nara-orca-select"
                    aria-label={t('orca.modal.modelLabel')}
                    value={selectedModelKey}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSelectedModelKey(val);
                      const picked = modelChoices.find((m) => m.key === val);
                      if (picked) setAgent(picked.agent);
                    }}
                    disabled={submitting}
                  >
                    <option value="">
                      {t('orca.modal.modelDefault', { agent: agentDisplayName(agent) })}
                    </option>
                    {modelChoices.map((choice) => (
                      <option key={choice.key} value={choice.key}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {onlineRunners.length > 1 && (
                <label className="nara-orca-field">
                  <span className="nara-orca-field-label">{t('orca.modal.deviceLabel')}</span>
                  <select
                    className="nara-orca-select full"
                    value={executionDeviceId}
                    onChange={(e) => {
                      setExecutionDeviceId(e.target.value);
                      setSelectedModelKey('');
                    }}
                    disabled={submitting}
                  >
                    {onlineRunners.map((runner) => (
                      <option key={runner.deviceId} value={runner.deviceId}>
                        {runner.deviceId === leadThread.executorId
                          ? t('orca.modal.deviceCurrent', { name: runner.name })
                          : runner.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}

          {errorMsg && (
            <div className="nara-orca-modal-error" role="alert">
              <AlertCircle size={14} />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="nara-orca-modal-footer">
            <button
              type="button"
              className="nara-btn-secondary"
              onClick={onClose}
              disabled={submitting}
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              className="nara-btn-primary"
              disabled={submitting || !effectiveRole}
            >
              {!submitting && <Check size={14} />}
              <span>{submitLabel}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, Plus, Shield, ShieldCheck, Users, X } from 'lucide-react';
import {
  createWorkerLabel,
  normalizeOrcaWorkerLabel,
  normalizeOrcaWorkerRole,
  ORCA_PREDEFINED_WORKER_ROLES,
  type OrcaTeamWorker,
  type OrcaWorkerPermissionMode,
} from '@cindy/maker-shared/orca-team';
import {
  isLocalOnlyProviderForAgent,
  isSubscriptionDirectModel,
  type Provider,
} from '@cindy/model-providers';
import { api } from '../api';
import { useI18n, type MessageKey } from '../i18n';
import { useRunnerModelCatalog } from '../useRunnerModelCatalog';
import { useModalFocusScope } from './ThreadActionModals';
import type {
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaExecutionDeviceOption,
  OrcaUpdateWorkerOptions,
  UnifiedThread,
} from '../types';

export type OrcaWorkerModalMode =
  | { kind: 'start'; leadThreadId: string }
  | { kind: 'create'; leadThreadId: string }
  | { kind: 'edit'; leadThreadId: string; worker: OrcaTeamWorker };

type WorkerModalAgent = 'claude-code' | 'codex' | 'pi' | 'acp';
type WorkerPermissionChoice = 'default' | OrcaWorkerPermissionMode;

const PREDEFINED_ROLE_LABEL_KEYS: Record<(typeof ORCA_PREDEFINED_WORKER_ROLES)[number], MessageKey> = {
  reviewer: 'orca.role.reviewer',
  developer: 'orca.role.developer',
  tester: 'orca.role.tester',
};

function defaultAgentForLead(leadThread: UnifiedThread): WorkerModalAgent {
  if (leadThread.agentKind === 'codex') return 'codex';
  if (leadThread.agentKind === 'pi') return 'pi';
  if (leadThread.agentKind === 'acp') return 'acp';
  return 'claude-code';
}

function agentDisplayName(agent: WorkerModalAgent): string {
  if (agent === 'codex') return 'Codex';
  if (agent === 'pi') return 'Pi';
  if (agent === 'acp') return 'Plugin Engine';
  return 'Claude Code';
}

export function OrcaWorkerModal({
  mode,
  leadThread,
  existingWorkers,
  onClose,
  onStartCollab,
  onCreateWorker,
  onUpdateWorker,
}: {
  mode: OrcaWorkerModalMode;
  leadThread: UnifiedThread;
  existingWorkers: readonly OrcaTeamWorker[];
  onClose: () => void;
  onStartCollab: (leadThreadId: string, options: OrcaEnableTeamOptions) => Promise<void>;
  onCreateWorker: (leadThreadId: string, options: OrcaCreateWorkerOptions) => Promise<void>;
  onUpdateWorker: (
    leadThreadId: string,
    workerId: string,
    patch: OrcaUpdateWorkerOptions,
  ) => Promise<void>;
}) {
  const { t } = useI18n();
  const isEdit = mode.kind === 'edit';
  const isStart = mode.kind === 'start';
  const isSshLead = Boolean(leadThread.remoteHostId?.trim());

  const [role, setRole] = useState<string>(() =>
    isEdit ? mode.worker.role : ORCA_PREDEFINED_WORKER_ROLES[0],
  );
  const [customRoleOpen, setCustomRoleOpen] = useState(false);
  const [customRoleInput, setCustomRoleInput] = useState('');
  const [labelInput, setLabelInput] = useState<string>(() =>
    isEdit ? (mode.worker.label ?? '') : '',
  );
  const [task, setTask] = useState('');
  const [agent, setAgent] = useState<WorkerModalAgent>(() => defaultAgentForLead(leadThread));
  const [selectedModelKey, setSelectedModelKey] = useState<string>('');
  // Default follows the runner's configured Worker permission preference (omitted on wire).
  const [permissionChoice, setPermissionChoice] = useState<WorkerPermissionChoice>('default');
  const [executionDeviceId, setExecutionDeviceId] = useState<string>(leadThread.executorId);
  const [executionDevices, setExecutionDevices] = useState<OrcaExecutionDeviceOption[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const taskInputRef = useRef<HTMLTextAreaElement | null>(null);
  const roleInputRef = useRef<HTMLInputElement | null>(null);

  useModalFocusScope(
    modalRef,
    () => {
      if (!submitting) onClose();
    },
    isEdit ? roleInputRef : taskInputRef,
  );

  // Query execution devices supported by the Lead's runner (never offered for SSH Leads).
  useEffect(() => {
    if (isEdit || isSshLead) {
      setExecutionDevices([]);
      return;
    }
    let cancelled = false;
    void api
      .listOrcaExecutionDevices(leadThread.executorId)
      .then((devices) => {
        if (cancelled) return;
        setExecutionDevices(devices.filter((d) => d.supported && d.deviceId !== leadThread.executorId));
      })
      .catch(() => {
        if (!cancelled) setExecutionDevices([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isEdit, isSshLead, leadThread.executorId]);

  const targetExecutorId = isEdit ? leadThread.executorId : executionDeviceId || leadThread.executorId;
  const { catalog, runnerMeta } = useRunnerModelCatalog({
    executorId: targetExecutorId,
    enabled: !isEdit && Boolean(targetExecutorId),
    pickerOpen: !isEdit,
  });

  const providersById = useMemo(() => {
    const map = new Map<string, Partial<Provider> & { id: string; localOnlyForSsh?: boolean }>();
    const list = runnerMeta?.providers;
    if (!Array.isArray(list)) return map;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Partial<Provider> & { id?: unknown; localOnlyForSsh?: unknown };
      if (typeof rec.id !== 'string' || !rec.id) continue;
      map.set(rec.id, {
        ...rec,
        id: rec.id,
        localOnlyForSsh: rec.localOnlyForSsh === true,
      });
    }
    return map;
  }, [runnerMeta?.providers]);

  // Only list routes hosted on `targetExecutorId` (omit cross-computer `agentDeviceId` entries
  // that this compact selector doesn't negotiate separately), supporting both built-in & ACP.
  const modelChoices = useMemo(() => {
    const out: Array<{
      key: string;
      agent: WorkerModalAgent;
      modelId: string;
      providerId: string | null;
      label: string;
    }> = [];
    const seen = new Set<string>();
    for (const item of catalog.allItems) {
      if (item.agentDeviceId) continue;
      let workerAgent: WorkerModalAgent | null = null;
      let wireModelId = item.modelId;
      if (item.kind === 'plugin') {
        // Plugin engines are only supported on non-SSH Leads running on the Lead host directly.
        if (isSshLead || targetExecutorId !== leadThread.executorId) continue;
        workerAgent = 'acp';
        const matchedHarness =
          item.harnesses.find((h) => h.id === item.defaultHarness) ?? item.harnesses[0];
        wireModelId = matchedHarness?.wireModelId || item.modelId;
      } else {
        const harness = item.defaultHarness;
        if (harness === 'claude-code' || harness === 'codex' || harness === 'pi') {
          workerAgent = harness;
          const matchedHarness =
            item.harnesses.find((h) => h.id === harness) ?? item.harnesses[0];
          wireModelId = matchedHarness?.wireModelId || item.modelId;
        }
      }
      if (!workerAgent || !wireModelId) continue;
      if (isSshLead && workerAgent !== 'acp') {
        // SSH workers cannot route through the local proxy: exclude subscription-direct wire
        // models and providers marked/classified as local-only for SSH.
        if (isSubscriptionDirectModel(wireModelId)) continue;
        if (item.providerId) {
          const provider = providersById.get(item.providerId);
          if (
            provider &&
            (provider.localOnlyForSsh === true ||
              (provider.auth &&
                isLocalOnlyProviderForAgent(
                  provider as Pick<Provider, 'id' | 'auth' | 'routing'>,
                  workerAgent,
                )))
          ) {
            continue;
          }
        }
      }
      const key = `${workerAgent}|${wireModelId}|${item.providerId ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        agent: workerAgent,
        modelId: wireModelId,
        providerId: item.providerId || null,
        label: `${item.displayName || item.modelId}${item.providerName ? ` · ${item.providerName}` : ''}`,
      });
    }
    return out;
  }, [catalog.allItems, isSshLead, providersById, targetExecutorId, leadThread.executorId]);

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
        await onUpdateWorker(mode.leadThreadId, mode.worker.workerId, patch);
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
    const remoteExecId =
      !isSshLead && executionDeviceId && executionDeviceId !== leadThread.executorId
        ? executionDeviceId
        : undefined;
    // Preserve ACP identity for ACP Leads when inheriting default model on the Lead host.
    const inheritedAcp =
      !chosenModel &&
      !remoteExecId &&
      leadThread.agentKind === 'acp' &&
      Boolean(leadThread.providerId);
    if (!chosenModel && remoteExecId && agent === 'acp') {
      setErrorMsg(t('orca.modal.modelLabel'));
      return;
    }
    const effectiveAgent: WorkerModalAgent = chosenModel
      ? chosenModel.agent
      : inheritedAcp
        ? 'acp'
        : agent;
    const effectiveProviderId = chosenModel
      ? chosenModel.providerId ?? undefined
      : inheritedAcp
        ? leadThread.providerId ?? undefined
        : undefined;
    // When choosing an explicit model hosted on the task computer, pass `agentDeviceId: null`
    // so a Lead whose Agent runs on another computer does not override the chosen local model.
    const explicitAgentDeviceId = chosenModel ? null : undefined;
    const trimmedTask = task.trim() || undefined;
    const explicitPermission =
      permissionChoice === 'default' ? undefined : permissionChoice;

    setSubmitting(true);
    try {
      if (isStart) {
        await onStartCollab(mode.leadThreadId, {
          workerAgent: effectiveAgent,
          role: validatedRole.value,
          label: derivedLabel,
          ...(trimmedTask ? { delegateTask: trimmedTask } : {}),
          ...(chosenModel ? { model: chosenModel.modelId } : {}),
          ...(effectiveProviderId ? { providerId: effectiveProviderId } : {}),
          ...(explicitAgentDeviceId !== undefined ? { agentDeviceId: explicitAgentDeviceId } : {}),
          ...(explicitPermission ? { workerPermissionMode: explicitPermission } : {}),
          ...(remoteExecId ? { executionDeviceId: remoteExecId } : {}),
        });
      } else {
        await onCreateWorker(mode.leadThreadId, {
          role: validatedRole.value,
          label: derivedLabel,
          agent: effectiveAgent,
          ...(trimmedTask ? { initialTask: trimmedTask } : {}),
          ...(chosenModel ? { model: chosenModel.modelId } : {}),
          ...(effectiveProviderId ? { providerId: effectiveProviderId } : {}),
          ...(explicitAgentDeviceId !== undefined ? { agentDeviceId: explicitAgentDeviceId } : {}),
          ...(explicitPermission ? { workerPermissionMode: explicitPermission } : {}),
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

  const cyclePermission = () => {
    setPermissionChoice((prev) =>
      prev === 'default' ? 'auto' : prev === 'auto' ? 'bypassPermissions' : 'default',
    );
  };

  const permissionText =
    permissionChoice === 'bypassPermissions'
      ? t('orca.modal.permissionFull')
      : permissionChoice === 'auto'
        ? t('orca.modal.permissionAuto')
        : t('orca.modal.permissionDefault');

  return (
    <div
      className="nara-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="nara-action-modal nara-orca-modal"
        role="dialog"
        aria-modal="true"
        aria-label={titleText}
      >
        <div className="nara-action-modal-head">
          <h2 className="nara-action-modal-title">
            <Users size={15} strokeWidth={1.85} />
            <span>{titleText}</span>
          </h2>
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
                    className={`nara-orca-perm-btn ${permissionChoice === 'bypassPermissions' ? 'full' : ''}`}
                    onClick={cyclePermission}
                    disabled={submitting}
                    title={t('orca.modal.permissionLabel')}
                  >
                    {permissionChoice === 'bypassPermissions' ? (
                      <ShieldCheck size={13} />
                    ) : (
                      <Shield size={13} />
                    )}
                    <span>{permissionText}</span>
                  </button>

                  <select
                    className="nara-orca-select"
                    aria-label={t('orca.modal.modelLabel')}
                    value={selectedModelKey}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSelectedModelKey(val);
                      const picked = modelChoices.find((m) => m.key === val);
                      setAgent(picked ? picked.agent : defaultAgentForLead(leadThread));
                    }}
                    disabled={submitting}
                  >
                    <option value="">
                      {executionDeviceId !== leadThread.executorId && agent === 'acp'
                        ? t('orca.modal.modelLabel')
                        : t('orca.modal.modelDefault', { agent: agentDisplayName(agent) })}
                    </option>
                    {modelChoices.map((choice) => (
                      <option key={choice.key} value={choice.key}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {!isSshLead && executionDevices.length > 0 && (
                <label className="nara-orca-field">
                  <span className="nara-orca-field-label">{t('orca.modal.deviceLabel')}</span>
                  <select
                    className="nara-orca-select full"
                    value={executionDeviceId}
                    onChange={(e) => {
                      setExecutionDeviceId(e.target.value);
                      setSelectedModelKey('');
                      setAgent(defaultAgentForLead(leadThread));
                    }}
                    disabled={submitting}
                  >
                    <option value={leadThread.executorId}>
                      {t('orca.modal.deviceCurrent', { name: leadThread.executorName })}
                    </option>
                    {executionDevices.map((device) => (
                      <option key={device.deviceId} value={device.deviceId}>
                        {device.name}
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
              disabled={
                submitting ||
                !effectiveRole ||
                (!isEdit &&
                  executionDeviceId !== leadThread.executorId &&
                  agent === 'acp' &&
                  !selectedModelKey)
              }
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

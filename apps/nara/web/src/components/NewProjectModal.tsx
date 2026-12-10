import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderClosed, X } from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { canCreateProjects, makeProjectId, projectPlatform } from '../projects';
import type { RunnerDevice, RunnerProjectCatalog } from '../types';
import { DevicePicker } from './ComposerPickers';
import { isImeComposing } from '../ime';
import { FolderPathField, useFolderPathBrowser } from './FolderPathField';
import { ProjectError } from './ProjectError';
import { useModalFocusScope } from './useModalFocusScope';

export { splitTypedPath } from './FolderPathField';

/**
 * Adds a folder on one of the user's devices as a project, in two steps: find the folder by
 * typing its path or clicking through that device's own folders, then name the project.
 */
export function NewProjectModal({
  runners,
  catalogs,
  initialDeviceId,
  onClose,
  onCreated,
}: {
  runners: readonly RunnerDevice[];
  catalogs: ReadonlyMap<string, RunnerProjectCatalog>;
  initialDeviceId?: string | null;
  onClose: () => void;
  /** `projectId` is null when the new project cannot be addressed; the overview still lists it. */
  onCreated: (projectId: string | null, deviceId: string) => void;
}) {
  const { t } = useI18n();
  const devices = useMemo(
    () =>
      runners.filter(
        (runner) =>
          runner.online && runner.remoteControlEnabled && canCreateProjects(catalogs.get(runner.deviceId)),
      ),
    [runners, catalogs],
  );
  const [deviceId, setDeviceId] = useState(
    () => devices.find((runner) => runner.deviceId === initialDeviceId)?.deviceId ?? devices[0]?.deviceId ?? '',
  );
  const [devicePickerOpen, setDevicePickerOpen] = useState(false);
  const [step, setStep] = useState<'folder' | 'name'>('folder');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<'folder' | 'project' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const pathRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  useModalFocusScope(
    modalRef,
    () => {
      if (busy) return;
      if (devicePickerOpen) setDevicePickerOpen(false);
      else if (step === 'name') setStep('folder');
      else onClose();
    },
    pathRef,
  );

  // A device that went away takes its folders with it; browsing moves to one still here.
  useEffect(() => {
    if (busy || devices.some((runner) => runner.deviceId === deviceId)) return;
    setDeviceId(devices[0]?.deviceId ?? '');
  }, [devices, deviceId, busy]);

  // Each device starts over from its own home folder.
  useEffect(() => {
    setStep('folder');
    setError(null);
  }, [deviceId]);

  const device = devices.find((runner) => runner.deviceId === deviceId);
  const platform = projectPlatform(device, catalogs.get(deviceId));

  useEffect(() => {
    if (step === 'name') nameRef.current?.focus();
    else pathRef.current?.focus();
  }, [step, deviceId]);

  const browser = useFolderPathBrowser({
    deviceId,
    platform,
    inputRef: pathRef,
    disabled: busy !== null,
    onCreatingChange: (creating) => setBusy(creating ? 'folder' : null),
    onError: setError,
  });
  const picked = browser.choice;
  const chosen = picked?.path ?? null;

  const createProject = async () => {
    if (!chosen || busy) return;
    setBusy('project');
    setError(null);
    try {
      const trimmed = name.trim();
      const { dir: added } = await api.saveRunnerProject(deviceId, {
        dir: chosen,
        create: true,
        ...(trimmed ? { name: trimmed } : {}),
      });
      onCreated(makeProjectId(deviceId, added, projectPlatform(device, catalogs.get(deviceId))), deviceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  };

  return (
    <div className="nara-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="nara-new-project-title">
      <div className="nara-action-modal nara-new-project-modal" ref={modalRef} tabIndex={-1}>
        <div className="nara-action-modal-head">
          <h3 id="nara-new-project-title" className="nara-action-modal-title">
            {t('projects.new')}
          </h3>
          <button
            type="button"
            className="nara-icon-btn"
            disabled={busy !== null}
            onClick={onClose}
            aria-label={t('newThread.close')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="nara-action-modal-body">
          {devices.length === 0 ? (
            <div className="nara-action-modal-empty">{t('threads.noOnlineDevices')}</div>
          ) : step === 'folder' ? (
            <FolderPathField
              browser={browser}
              idPrefix="nara-new-project"
              leading={
                <DevicePicker
                  runners={devices}
                  value={deviceId}
                  open={devicePickerOpen}
                  // A folder being made belongs to the device it was started on.
                  onOpenChange={(next) => setDevicePickerOpen(next && busy === null)}
                  onSelect={(next) => {
                    if (busy === null) setDeviceId(next);
                  }}
                />
              }
              onConfirm={() => setStep('name')}
            />
          ) : (
            <>
              <div className="nara-new-project-chosen">
                <span className="nara-meta-chip nara-meta-project" title={chosen ?? undefined}>
                  <FolderClosed size={12} style={{ flexShrink: 0 }} />
                  <span className="nara-new-project-chosen-path">
                    <bdi>{picked?.display ?? ''}</bdi>
                  </span>
                </span>
                {device && (
                  <span className="nara-meta-chip bordered nara-meta-device">
                    <span className="nara-dot online" />
                    <span>{device.name}</span>
                  </span>
                )}
              </div>
              <label className="nara-new-project-label" htmlFor="nara-new-project-name">
                {t('projects.namePlaceholder')}
              </label>
              <input
                ref={nameRef}
                id="nara-new-project-name"
                className="nara-input nara-new-project-name"
                value={name}
                maxLength={80}
                disabled={busy !== null}
                placeholder={picked?.basename}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e) || e.key !== 'Enter') return;
                  e.preventDefault();
                  void createProject();
                }}
              />
            </>
          )}

          {error && <ProjectError message={error} />}
        </div>

        <div className="nara-action-modal-footer">
          {step === 'folder' ? (
            <>
              <button type="button" className="nara-btn-ghost" disabled={busy !== null} onClick={onClose}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="nara-btn-primary"
                disabled={!chosen || busy !== null}
                onClick={() => setStep('name')}
              >
                {t('projects.next')}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="nara-btn-ghost"
                disabled={busy !== null}
                onClick={() => setStep('folder')}
              >
                {t('projects.back')}
              </button>
              <button
                type="button"
                className="nara-btn-primary"
                disabled={!chosen || busy !== null}
                onClick={() => void createProject()}
              >
                {busy === 'project' && <span className="nara-working-light" aria-hidden="true" />}
                {t('projects.add', { folder: name.trim() || picked?.basename || '~' })}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

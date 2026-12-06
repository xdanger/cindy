import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, FolderClosed, FolderPlus, HardDrive, X } from 'lucide-react';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { api } from '../api';
import { useI18n } from '../i18n';
import { canCreateProjects, makeProjectId, projectPlatform } from '../projects';
import type { RunnerDevice, RunnerDirectoryListing, RunnerProjectCatalog } from '../types';
import { DevicePicker, formatWorkdirDisplay, isImeComposing } from './ComposerPickers';
import { ProjectError } from './ProjectError';
import { useModalFocusScope } from './ThreadActionModals';

/** Joins a child name onto a device path with that path's own separator. */
function childPath(parent: string, name: string): string {
  const sep = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  return parent.endsWith(sep) ? `${parent}${name}` : `${parent}${sep}${name}`;
}

/** A new folder is made inside the folder shown, so its name is one path component. */
function isFolderName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\\/]/.test(name);
}

/** How long a Windows device gets to finish finding its drives before the list is read once more. */
const DRIVES_RETRY_MS = 1_500;

/**
 * Adds a folder on one of the user's devices as a project. The folder is picked by walking that
 * device's own folders, so only a directory that exists there can be chosen.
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
  const [listing, setListing] = useState<RunnerDirectoryListing | null>(null);
  const [loadingPath, setLoadingPath] = useState<string | null>('~');
  const [name, setName] = useState('');
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [busy, setBusy] = useState<'folder' | 'project' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const newFolderRef = useRef<HTMLInputElement | null>(null);
  const requestRef = useRef(0);
  useModalFocusScope(modalRef, () => {
    if (busy) return;
    if (devicePickerOpen) setDevicePickerOpen(false);
    else if (newFolder !== null) setNewFolder(null);
    else onClose();
  });

  // A device that went away takes its folders with it; browsing moves to one still here.
  useEffect(() => {
    if (busy || devices.some((runner) => runner.deviceId === deviceId)) return;
    setDeviceId(devices[0]?.deviceId ?? '');
  }, [devices, deviceId, busy]);

  const open = (path: string, onDevice = deviceId) => {
    if (!onDevice) return;
    const request = (requestRef.current += 1);
    setLoadingPath(path);
    setError(null);
    setNewFolder(null);
    api.listRunnerDirectory(onDevice, path).then(
      (next) => {
        if (requestRef.current !== request) return;
        setListing(next);
        setLoadingPath(null);
        if (!next.drivesPending) return;
        // Its drives were still being found: fill them in quietly, once, if nothing else was opened.
        window.setTimeout(() => {
          if (requestRef.current !== request) return;
          api.listRunnerDirectory(onDevice, next.path).then(
            (again) => {
              if (requestRef.current === request) setListing(again);
            },
            () => undefined,
          );
        }, DRIVES_RETRY_MS);
      },
      (err: unknown) => {
        if (requestRef.current !== request) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoadingPath(null);
      },
    );
  };

  useEffect(() => {
    setListing(null);
    open('~', deviceId);
    return () => {
      requestRef.current += 1;
    };
    // Each device starts over from its own home folder.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId]);

  useEffect(() => {
    if (newFolder !== null) newFolderRef.current?.focus();
  }, [newFolder !== null]);

  const createFolder = async () => {
    const folder = (newFolder ?? '').trim();
    if (!listing || !isFolderName(folder) || busy) return;
    setBusy('folder');
    setError(null);
    try {
      const created = await api.createRunnerDirectory(deviceId, childPath(listing.path, folder));
      setBusy(null);
      open(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  };

  const createProject = async () => {
    if (!listing || !addable || busy) return;
    setBusy('project');
    setError(null);
    try {
      const trimmed = name.trim();
      const { dir } = await api.saveRunnerProject(deviceId, {
        dir: listing.path,
        create: true,
        ...(trimmed ? { name: trimmed } : {}),
      });
      const runner = runners.find((candidate) => candidate.deviceId === deviceId);
      onCreated(makeProjectId(deviceId, dir, projectPlatform(runner, catalogs.get(deviceId))), deviceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  };

  const here = listing ? formatWorkdirDisplay(listing.path) : null;
  // A buddy's own folder is the device's bookkeeping; it never shows as a project.
  const addable = listing !== null && !isTeammateProjectPath(listing.path);
  const loading = loadingPath !== null;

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
          ) : (
            <>
              <div className="nara-new-project-bar">
                <DevicePicker
                  runners={devices}
                  value={deviceId}
                  open={devicePickerOpen}
                  // A folder being made or added belongs to the device it was started on.
                  onOpenChange={(next) => setDevicePickerOpen(next && busy === null)}
                  onSelect={(next) => {
                    if (busy === null) setDeviceId(next);
                  }}
                />
                <span className="nara-new-project-here" title={listing?.path}>
                  <FolderClosed size={14} aria-hidden="true" />
                  <span className="nara-new-project-here-path">
                    <bdi>{here?.shortPath || '~'}</bdi>
                  </span>
                  {loading && <span className="nara-working-light" aria-hidden="true" />}
                </span>
                <button
                  type="button"
                  className="nara-icon-btn"
                  disabled={!listing?.parent || loading || busy !== null}
                  onClick={() => listing?.parent && open(listing.parent)}
                  title={t('projects.browse.up')}
                  aria-label={t('projects.browse.up')}
                >
                  <ArrowUp size={15} />
                </button>
                <button
                  type="button"
                  className={`nara-icon-btn ${newFolder !== null ? 'active' : ''}`}
                  disabled={!listing || loading || busy !== null}
                  onClick={() => setNewFolder((value) => (value === null ? '' : null))}
                  title={t('projects.browse.newFolder')}
                  aria-label={t('projects.browse.newFolder')}
                >
                  <FolderPlus size={15} />
                </button>
              </div>

              <div className="nara-new-project-folders" role="listbox" aria-label={t('projects.browse.folders')}>
                {newFolder !== null && (
                  <form
                    className="nara-popover-row nara-new-project-folder-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void createFolder();
                    }}
                  >
                    <span className="nara-popover-row-icon">
                      {busy === 'folder' ? (
                        <span className="nara-working-light" aria-hidden="true" />
                      ) : (
                        <FolderPlus size={15} aria-hidden="true" />
                      )}
                    </span>
                    <input
                      ref={newFolderRef}
                      className="nara-input"
                      value={newFolder}
                      disabled={busy !== null}
                      aria-invalid={newFolder.trim() !== '' && !isFolderName(newFolder.trim())}
                      placeholder={t('projects.browse.newFolder')}
                      aria-label={t('projects.browse.newFolder')}
                      onChange={(e) => setNewFolder(e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e) || e.key !== 'Escape') return;
                        e.preventDefault();
                        e.stopPropagation();
                        setNewFolder(null);
                      }}
                    />
                  </form>
                )}
                {listing?.drives?.map((drive) => (
                  <button
                    key={drive.path}
                    type="button"
                    role="option"
                    aria-selected={drive.current}
                    className={`nara-popover-row${drive.current ? ' is-selected' : ''}`}
                    disabled={busy !== null}
                    onClick={() => open(drive.path)}
                  >
                    <span className="nara-popover-row-icon">
                      <HardDrive size={15} aria-hidden="true" />
                    </span>
                    <span className="nara-popover-row-body">
                      <span className="nara-popover-row-title">{drive.name}</span>
                    </span>
                  </button>
                ))}
                {listing?.entries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="nara-popover-row"
                    disabled={busy !== null}
                    onClick={() => open(entry.path)}
                  >
                    <span className="nara-popover-row-icon">
                      <FolderClosed size={15} aria-hidden="true" />
                    </span>
                    <span className="nara-popover-row-body">
                      <span className="nara-popover-row-title">{entry.name}</span>
                    </span>
                  </button>
                ))}
                {listing && listing.entries.length === 0 && newFolder === null && (
                  <div className="nara-popover-empty">{t('projects.browse.empty')}</div>
                )}
              </div>

              <input
                className="nara-input nara-new-project-name"
                value={name}
                maxLength={80}
                disabled={busy !== null}
                placeholder={here?.basename || t('projects.namePlaceholder')}
                aria-label={t('projects.namePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </>
          )}

          {error && <ProjectError message={error} />}
        </div>

        <div className="nara-action-modal-footer">
          <button type="button" className="nara-btn-ghost" disabled={busy !== null} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="nara-btn-primary"
            disabled={!addable || loading || busy !== null}
            onClick={() => void createProject()}
          >
            {busy === 'project' && <span className="nara-working-light" aria-hidden="true" />}
            {t('projects.add', { folder: here?.basename || '~' })}
          </button>
        </div>
      </div>
    </div>
  );
}

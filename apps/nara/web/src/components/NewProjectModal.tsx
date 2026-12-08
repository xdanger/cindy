import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowUp, FolderClosed, FolderPlus, HardDrive, X } from 'lucide-react';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { api } from '../api';
import { useI18n } from '../i18n';
import { canCreateProjects, makeProjectId, projectPlatform } from '../projects';
import type { RunnerDevice, RunnerDirectoryListing, RunnerProjectCatalog } from '../types';
import { DevicePicker, formatWorkdirDisplay, isImeComposing } from './ComposerPickers';
import { ProjectError } from './ProjectError';
import { useModalFocusScope } from './ThreadActionModals';

/** The separator a device path is written with. */
function separatorOf(path: string): '/' | '\\' {
  return path.includes('\\') && !path.includes('/') ? '\\' : '/';
}

function withSeparator(path: string): string {
  const sep = separatorOf(path);
  return path.endsWith(sep) ? path : `${path}${sep}`;
}

/**
 * A new folder is made inside the folder shown, so its name is one path component. Only Windows
 * reads `\` as a separator; elsewhere it is a character a name may hold.
 */
function isFolderName(name: string, windows: boolean): boolean {
  return name !== '' && name !== '.' && name !== '..' && !(windows ? /[\\/]/ : /\//).test(name);
}

/**
 * Reads a typed path as the folder to look in and the start of a name inside it: `~/Work/ci` looks
 * in `~/Work` for folders starting with `ci`. A bare name is looked for in the home folder.
 * `windows` says whether the device also separates folders with `\`.
 */
export function splitTypedPath(text: string, windows: boolean): { dir: string; filter: string } {
  const cut = windows ? Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) : text.lastIndexOf('/');
  if (cut < 0) return { dir: '~', filter: text === '~' ? '' : text };
  const head = text.slice(0, cut);
  const sep = text[cut]!;
  // The root, or a drive, is itself written with a trailing separator.
  const dir = head === '' || /^[A-Za-z]:$/.test(head) ? `${head}${sep}` : head;
  return { dir, filter: text.slice(cut + 1) };
}

/** How long typing rests before the device is asked for a folder's contents. */
const LIST_DELAY_MS = 120;
/** How long a Windows device gets to finish finding its drives before the list is read once more. */
const DRIVES_RETRY_MS = 1_500;

type Row =
  | { kind: 'folder'; id: string; name: string; path: string }
  | { kind: 'drive'; id: string; name: string; path: string; current: boolean }
  | { kind: 'create'; id: string; name: string };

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
  const [text, setText] = useState('~/');
  /** The device's home folder, as it resolved `~`; paths under it are shown and typed as `~/…`. */
  const [home, setHome] = useState<string | null>(null);
  const homeRef = useRef<string | null>(null);
  const [listing, setListing] = useState<{ dir: string; data: RunnerDirectoryListing } | null>(null);
  const [failed, setFailed] = useState<{ dir: string; message: string } | null>(null);
  /** The row the arrow keys moved to; any edit to the path lets go of it. */
  const [picked, setPicked] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<'folder' | 'project' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const pathRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const requestRef = useRef(0);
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
    setText('~/');
    setPicked(null);
    setHome(null);
    homeRef.current = null;
    setListing(null);
    setFailed(null);
    setError(null);
  }, [deviceId]);

  const device = devices.find((runner) => runner.deviceId === deviceId);
  const platform = projectPlatform(device, catalogs.get(deviceId));
  // The device's platform decides how a path is read: what separates folders, and whether case tells names apart.
  const windows = platform === 'win32' || (home !== null && separatorOf(home) === '\\');
  const caseSensitive = platform === 'linux';
  const { dir, filter } = splitTypedPath(text, windows);
  const display = (path: string) => {
    if (!home || !(path === home || path.startsWith(withSeparator(home)))) return path;
    const rest = path.slice(withSeparator(home).length);
    return rest ? `~${separatorOf(home)}${rest}` : '~';
  };

  useEffect(() => {
    if (!deviceId) return;
    const request = (requestRef.current += 1);
    // `~` is spelled out once the device has said where it is, so every device reads it alike.
    const known = homeRef.current;
    const asked =
      known && (windows ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/).test(dir)
        ? dir === '~'
          ? known
          : `${withSeparator(known)}${dir.slice(2)}`
        : dir;
    const read = (quiet: boolean) =>
      api.listRunnerDirectory(deviceId, asked).then(
        (data) => {
          if (requestRef.current !== request) return;
          setListing({ dir, data });
          setFailed(null);
          if (dir === '~' && !homeRef.current) {
            homeRef.current = data.path;
            setHome(data.path);
            // A device that writes paths with `\` gets its home written that way too.
            setText((typed) => (typed === '~/' ? `~${separatorOf(data.path)}` : typed));
          }
          // Its drives were still being found: fill them in quietly, once, if nothing else was opened.
          if (data.drivesPending && !quiet) {
            window.setTimeout(() => requestRef.current === request && void read(true), DRIVES_RETRY_MS);
          }
        },
        (err: unknown) => {
          if (requestRef.current !== request || quiet) return;
          // What the folder held before says nothing once the device cannot read it.
          setListing((shown) => (shown?.dir === dir ? null : shown));
          setFailed({ dir, message: err instanceof Error ? err.message : String(err) });
        },
      );
    const timer = window.setTimeout(() => void read(false), listing ? LIST_DELAY_MS : 0);
    return () => {
      window.clearTimeout(timer);
      requestRef.current += 1;
    };
    // The listing itself only decides whether the first read waits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId, dir]);

  const current = listing?.dir === dir ? listing.data : null;
  const unread = !current && failed?.dir === dir ? failed.message : null;
  // The device words a path that is not there, or is not a folder, with the system's own code.
  const notFound = unread !== null && /\bENOENT\b|\bENOTDIR\b/.test(unread);
  const loading = Boolean(deviceId) && !current && unread === null;

  const rows = useMemo<Row[]>(() => {
    if (!current) return [];
    const needle = filter.toLowerCase();
    const named = current.entries.filter((entry) => entry.name.toLowerCase().includes(needle));
    // The name typed in full comes first (as typed, where case tells names apart), then names
    // that start with it; hidden folders wait behind the rest.
    const rank = (entryName: string) => {
      if (filter && entryName === filter) return -2;
      if (filter && !caseSensitive && entryName.toLowerCase() === needle) return -1;
      return (entryName.toLowerCase().startsWith(needle) ? 0 : 2) + (entryName.startsWith('.') && !needle.startsWith('.') ? 1 : 0);
    };
    const folders = named
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => rank(a.entry.name) - rank(b.entry.name) || a.index - b.index)
      .map(({ entry }): Row => ({ kind: 'folder', id: `folder:${entry.path}`, name: entry.name, path: entry.path }));
    const drives = filter
      ? []
      : (current.drives ?? []).map(
          (drive): Row => ({ kind: 'drive', id: `drive:${drive.path}`, name: drive.name, path: drive.path, current: drive.current }),
        );
    const wanted = filter.trim();
    const exists = current.entries.some((entry) =>
      caseSensitive ? entry.name === wanted : entry.name.toLowerCase() === wanted.toLowerCase(),
    );
    const create: Row[] =
      isFolderName(wanted, windows) && !exists ? [{ kind: 'create', id: 'create', name: wanted }] : [];
    return [...drives, ...folders, ...create];
  }, [current, filter, caseSensitive, windows]);

  // Typing a name lights its first match, so Enter goes into it; making a folder is always chosen.
  const firstMatch = filter !== '' && rows[0]?.kind === 'folder' ? 0 : -1;
  const pickedIndex = picked === null ? -1 : rows.findIndex((row) => row.id === picked);
  const active = pickedIndex >= 0 ? pickedIndex : firstMatch;
  const activeRow = active >= 0 ? rows[active] : undefined;
  const rowDomId = (index: number) => `nara-new-project-row-${index}`;

  useEffect(() => {
    if (active >= 0) document.getElementById(rowDomId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [active, text]);

  useEffect(() => {
    if (step === 'name') nameRef.current?.focus();
    else pathRef.current?.focus();
  }, [step, deviceId]);

  /** The folder the path names outright, once the device has confirmed it; a buddy's own never is. */
  const chosen =
    current && text.trim() !== '' && !filter && !isTeammateProjectPath(current.path) ? current.path : null;
  const here = chosen ? formatWorkdirDisplay(chosen) : null;

  const editPath = (next: string) => {
    setError(null);
    setPicked(null);
    setText(next);
  };

  const openFolder = (path: string) => {
    editPath(withSeparator(display(path)));
    pathRef.current?.focus();
  };

  const createFolder = async (folder: string) => {
    if (!current || busy) return;
    setBusy('folder');
    setError(null);
    try {
      const parent = current.path;
      openFolder(await api.createRunnerDirectory(deviceId, `${withSeparator(parent)}${folder}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const activate = (row: Row) => {
    if (busy) return;
    if (row.kind === 'create') void createFolder(row.name);
    else openFolder(row.path);
  };

  const onPathKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event) || busy) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (rows.length === 0) return;
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = active < 0 ? (delta > 0 ? 0 : rows.length - 1) : (active + delta + rows.length) % rows.length;
      setPicked(rows[next]!.id);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeRow) activate(activeRow);
      else if (chosen) setStep('name');
    } else if (event.key === 'Tab' && !event.shiftKey && activeRow?.kind === 'folder') {
      event.preventDefault();
      activate(activeRow);
    }
  };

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

  const parent = current?.parent ?? null;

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
            <>
              <div className="nara-new-project-bar">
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
                <div className="nara-new-project-path">
                  <input
                    ref={pathRef}
                    className="nara-input"
                    value={text}
                    // Read-only rather than disabled, so the keyboard is still here when it is done.
                    readOnly={busy !== null}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    autoComplete="off"
                    role="combobox"
                    aria-label={t('projects.browse.path')}
                    aria-autocomplete="list"
                    aria-expanded={rows.length > 0}
                    aria-controls="nara-new-project-folders"
                    aria-activedescendant={active >= 0 ? rowDomId(active) : undefined}
                    onChange={(e) => editPath(e.target.value)}
                    onKeyDown={onPathKeyDown}
                  />
                  {(loading || busy === 'folder') && <span className="nara-working-light" aria-hidden="true" />}
                </div>
                <button
                  type="button"
                  className="nara-icon-btn"
                  disabled={!parent || busy !== null}
                  onClick={() => parent && openFolder(parent)}
                  title={t('projects.browse.up')}
                  aria-label={t('projects.browse.up')}
                >
                  <ArrowUp size={15} />
                </button>
              </div>

              <div
                id="nara-new-project-folders"
                className="nara-new-project-folders"
                role="listbox"
                aria-label={t('projects.browse.folders')}
              >
                {rows.map((row, index) => (
                  <button
                    key={row.id}
                    id={rowDomId(index)}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={index === active}
                    className={`nara-popover-row${index === active ? ' is-selected' : ''}`}
                    disabled={busy !== null}
                    // The path keeps the keyboard: a click picks a row without taking focus away.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => activate(row)}
                  >
                    <span className="nara-popover-row-icon">
                      {row.kind === 'drive' ? (
                        <HardDrive size={15} aria-hidden="true" />
                      ) : row.kind === 'create' ? (
                        <FolderPlus size={15} aria-hidden="true" />
                      ) : (
                        <FolderClosed size={15} aria-hidden="true" />
                      )}
                    </span>
                    <span className="nara-popover-row-body">
                      <span className="nara-popover-row-title">
                        {row.kind === 'create' ? t('projects.browse.newFolder', { name: row.name }) : row.name}
                      </span>
                    </span>
                  </button>
                ))}
                {notFound ? (
                  <div className="nara-popover-empty">{t('projects.browse.notFound')}</div>
                ) : unread !== null ? (
                  <ProjectError message={unread} />
                ) : (
                  current && rows.length === 0 && <div className="nara-popover-empty">{t('projects.browse.empty')}</div>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="nara-new-project-chosen">
                <span className="nara-meta-chip nara-meta-project" title={chosen ?? undefined}>
                  <FolderClosed size={12} style={{ flexShrink: 0 }} />
                  <span className="nara-new-project-chosen-path">
                    <bdi>{chosen ? display(chosen) : ''}</bdi>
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
                placeholder={here?.basename}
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
                {t('projects.add', { folder: name.trim() || here?.basename || '~' })}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

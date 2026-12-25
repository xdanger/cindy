import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { ArrowUp, FolderClosed, FolderPlus, HardDrive } from 'lucide-react';
import { matchesSearchText, normalizeSearchText } from '@cindy/maker-shared/search-text';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { api } from '../api';
import { useI18n } from '../i18n';
import type { RunnerDirectoryListing } from '../types';
import { formatWorkdirDisplay } from './ComposerPickers';
import { isImeComposing } from '../ime';
import { ProjectError } from './ProjectError';

function separatorOf(path: string): '/' | '\\' {
  return path.includes('\\') && !path.includes('/') ? '\\' : '/';
}

function withSeparator(path: string): string {
  const sep = separatorOf(path);
  return path.endsWith(sep) ? path : `${path}${sep}`;
}

function isFolderName(name: string, windows: boolean): boolean {
  return name !== '' && name !== '.' && name !== '..' && !(windows ? /[\\/]/ : /\//).test(name);
}

export function splitTypedPath(text: string, windows: boolean): { dir: string; filter: string } {
  const cut = windows ? Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) : text.lastIndexOf('/');
  if (cut < 0) return { dir: '~', filter: text === '~' ? '' : text };
  const head = text.slice(0, cut);
  const sep = text[cut]!;
  const dir = head === '' || /^[A-Za-z]:$/.test(head) ? `${head}${sep}` : head;
  return { dir, filter: text.slice(cut + 1) };
}

const LIST_DELAY_MS = 120;
const DRIVES_RETRY_MS = 1_500;

type Row =
  | { kind: 'folder'; id: string; name: string; path: string }
  | { kind: 'drive'; id: string; name: string; path: string; current: boolean }
  | { kind: 'create'; id: string; name: string };

export interface FolderPathChoice {
  path: string;
  display: string;
  basename: string;
}

export function useFolderPathBrowser({
  deviceId,
  platform,
  inputRef,
  disabled,
  allowCreate = true,
  onCreatingChange,
  onError,
}: {
  deviceId: string;
  platform: string | null | undefined;
  inputRef: RefObject<HTMLInputElement | null>;
  disabled: boolean;
  allowCreate?: boolean;
  onCreatingChange?: (creating: boolean) => void;
  onError: (message: string | null) => void;
}) {
  const [text, setText] = useState('~/');
  const [home, setHome] = useState<string | null>(null);
  const homeRef = useRef<string | null>(null);
  const [listing, setListing] = useState<{ dir: string; data: RunnerDirectoryListing } | null>(null);
  const [failed, setFailed] = useState<{ dir: string; message: string } | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const requestRef = useRef(0);
  const locked = disabled || creating;

  useEffect(() => {
    setText('~/');
    setPicked(null);
    setHome(null);
    homeRef.current = null;
    setListing(null);
    setFailed(null);
  }, [deviceId]);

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
            setText((typed) => (typed === '~/' ? `~${separatorOf(data.path)}` : typed));
          }
          if (data.drivesPending && !quiet) {
            window.setTimeout(() => requestRef.current === request && void read(true), DRIVES_RETRY_MS);
          }
        },
        (err: unknown) => {
          if (requestRef.current !== request || quiet) return;
          setListing((shown) => (shown?.dir === dir ? null : shown));
          setFailed({ dir, message: err instanceof Error ? err.message : String(err) });
        },
      );
    const timer = window.setTimeout(() => void read(false), listing ? LIST_DELAY_MS : 0);
    return () => {
      window.clearTimeout(timer);
      requestRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId, dir]);

  const current = listing?.dir === dir ? listing.data : null;
  const unread = !current && failed?.dir === dir ? failed.message : null;
  const notFound = unread !== null && /\bENOENT\b|\bENOTDIR\b/.test(unread);
  const loading = Boolean(deviceId) && !current && unread === null;

  const rows = useMemo<Row[]>(() => {
    if (!current) return [];
    const rawNeedle = filter.toLowerCase();
    const needle = normalizeSearchText(rawNeedle);
    const named = needle
      ? current.entries.filter(
          (entry) =>
            matchesSearchText(entry.name, needle) ||
            (rawNeedle !== needle && entry.name.toLowerCase().includes(rawNeedle)),
        )
      : current.entries;
    const sameName = (a: string, b: string) =>
      caseSensitive ? a.normalize('NFC') === b.normalize('NFC') : normalizeSearchText(a) === normalizeSearchText(b);
    const rank = (entryName: string) => {
      if (filter && entryName === filter) return -2;
      if (filter && sameName(entryName, filter)) return -1;
      const starts =
        normalizeSearchText(entryName).startsWith(needle) ||
        entryName.toLowerCase().startsWith(rawNeedle);
      return (starts ? 0 : 2) + (entryName.startsWith('.') && !needle.startsWith('.') ? 1 : 0);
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
    const exists = current.entries.some((entry) => sameName(entry.name, wanted));
    const create: Row[] =
      allowCreate && isFolderName(wanted, windows) && !exists ? [{ kind: 'create', id: 'create', name: wanted }] : [];
    return [...drives, ...folders, ...create];
  }, [current, filter, caseSensitive, windows, allowCreate]);

  const firstMatch = filter !== '' && rows[0]?.kind === 'folder' ? 0 : -1;
  const pickedIndex = picked === null ? -1 : rows.findIndex((row) => row.id === picked);
  const active = pickedIndex >= 0 ? pickedIndex : firstMatch;
  const activeRow = active >= 0 ? rows[active] : undefined;
  const chosen =
    current && text.trim() !== '' && !filter && !isTeammateProjectPath(current.path) ? current.path : null;
  const choice: FolderPathChoice | null = chosen
    ? { path: chosen, display: display(chosen), basename: formatWorkdirDisplay(chosen).basename }
    : null;

  const editPath = (next: string) => {
    onError(null);
    setPicked(null);
    setText(next);
  };

  const openFolder = (path: string) => {
    editPath(withSeparator(display(path)));
    inputRef.current?.focus();
  };

  const createFolder = async (folder: string) => {
    if (!current || locked) return;
    setCreating(true);
    onCreatingChange?.(true);
    onError(null);
    try {
      const parent = current.path;
      openFolder(await api.createRunnerDirectory(deviceId, `${withSeparator(parent)}${folder}`));
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
      onCreatingChange?.(false);
    }
  };

  const activate = (row: Row) => {
    if (locked) return;
    if (row.kind === 'create') void createFolder(row.name);
    else openFolder(row.path);
  };

  const onPathKeyDown = (event: KeyboardEvent<HTMLInputElement>, onConfirm: () => void) => {
    if (isImeComposing(event) || locked) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (rows.length === 0) return;
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = active < 0 ? (delta > 0 ? 0 : rows.length - 1) : (active + delta + rows.length) % rows.length;
      setPicked(rows[next]!.id);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeRow) activate(activeRow);
      else if (chosen) onConfirm();
    } else if (event.key === 'Tab' && !event.shiftKey && activeRow?.kind === 'folder') {
      event.preventDefault();
      activate(activeRow);
    }
  };

  return {
    text,
    rows,
    active,
    current,
    unread,
    notFound,
    loading,
    creating,
    locked,
    choice,
    parent: current?.parent ?? null,
    inputRef,
    editPath,
    openFolder,
    activate,
    onPathKeyDown,
  };
}

export type FolderPathBrowser = ReturnType<typeof useFolderPathBrowser>;

export function FolderPathField({
  browser,
  idPrefix,
  leading,
  onConfirm,
}: {
  browser: FolderPathBrowser;
  idPrefix: string;
  leading?: ReactNode;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const { text, rows, active, current, unread, notFound, loading, creating, locked, parent, inputRef } = browser;
  const listId = `${idPrefix}-folders`;
  const rowDomId = (index: number) => `${idPrefix}-row-${index}`;

  useEffect(() => {
    if (active >= 0) document.getElementById(rowDomId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [active, text]);

  return (
    <>
      <div className="nara-new-project-bar">
        {leading}
        <div className="nara-new-project-path">
          <input
            ref={inputRef}
            className="nara-input"
            value={text}
            readOnly={locked}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            role="combobox"
            aria-label={t('projects.browse.path')}
            aria-autocomplete="list"
            aria-expanded={rows.length > 0}
            aria-controls={listId}
            aria-activedescendant={active >= 0 ? rowDomId(active) : undefined}
            onChange={(e) => browser.editPath(e.target.value)}
            onKeyDown={(event) => browser.onPathKeyDown(event, onConfirm)}
          />
          {(loading || creating) && <span className="nara-working-light" aria-hidden="true" />}
        </div>
        <button
          type="button"
          className="nara-icon-btn"
          disabled={!parent || locked}
          onClick={() => parent && browser.openFolder(parent)}
          title={t('projects.browse.up')}
          aria-label={t('projects.browse.up')}
        >
          <ArrowUp size={15} />
        </button>
      </div>

      <div id={listId} className="nara-new-project-folders" role="listbox" aria-label={t('projects.browse.folders')}>
        {rows.map((row, index) => (
          <button
            key={row.id}
            id={rowDomId(index)}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={index === active}
            className={`nara-popover-row${index === active ? ' is-selected' : ''}`}
            disabled={locked}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => browser.activate(row)}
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
  );
}

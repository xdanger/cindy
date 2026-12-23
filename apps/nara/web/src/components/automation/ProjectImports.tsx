import { automationActionErrorText } from './automationErrors';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  BellOff,
  BellRing,
  ChevronRight,
  FolderClosed,
  GitBranch,
  RefreshCw,
  Terminal,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../../api';
import type { PendingAutomation, PendingAutomationImport } from '../../automationHost';
import { useI18n, type MessageKey } from '../../i18n';
import { formatScheduleCadence } from '../../schedules';
import type { RunnerDevice } from '../../types';
import { Reveal } from '../Reveal';
import { Spinner } from '../Spinner';
import { importVersionKey, useHiddenImports } from './hiddenImports';
import { readImportSettings, type ImportChip } from './importSettings';
import { isRunnerReady } from './useAutomationDevice';

interface DeviceImport {
  deviceId: string;
  request: PendingAutomationImport;
}

function usePendingImports(deviceIds: readonly string[]) {
  const [imports, setImports] = useState<DeviceImport[]>([]);
  const key = deviceIds.join('\n');
  const load = useCallback(async () => {
    const devices = key ? key.split('\n') : [];
    const lists = await Promise.all(
      devices.map((deviceId) =>
        api.listPendingAutomationImports(deviceId).then(
          (requests) => requests.map((request) => ({ deviceId, request })),
          () => [],
        ),
      ),
    );
    return lists.flat();
  }, [key]);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void load().then((next) => {
        if (active) setImports(next);
      });
    };
    refresh();
    const unsubscribe = api.subscribeEvents((event) => {
      if (event.type === 'schedules-changed') refresh();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [load]);
  return imports;
}

const CHIPS: Readonly<Record<ImportChip, readonly [LucideIcon, MessageKey]>> = {
  worktree: [GitBranch, 'automationEditor.worktree'],
  quiet: [BellOff, 'automationEditor.quiet'],
  notify: [BellRing, 'automationEditor.notify'],
  keepOne: [RefreshCw, 'automationEditor.mode.persistent'],
};

function PendingDetails({ item }: { item: PendingAutomation }) {
  const { t, locale } = useI18n();
  const cadence = formatScheduleCadence(
    { ...item, hasWebhook: false },
    t as (key: string, params?: Record<string, string | number>) => string,
    locale,
  );
  const settings = readImportSettings(item);
  return (
    <article className="nara-import-item">
      <h3>
        {item.name}
        <span>{cadence}</span>
      </h3>
      {item.command && (
        <div className="nara-import-command">
          <span>
            <Terminal size={13} aria-hidden="true" />
            {t('automationImport.command')}
            {settings.timeoutMs !== null && (
              <em>{t('automationImport.timeout', { seconds: settings.timeoutMs / 1_000 })}</em>
            )}
          </span>
          <code>{item.command}</code>
        </div>
      )}
      <p>{item.prompt}</p>
      {settings.chips.length + settings.labels.length > 0 && (
        <div className="nara-import-chips">
          {settings.labels.map((label) => (
            <span key={label}>{label}</span>
          ))}
          {settings.chips.map((chip) => {
            const [Icon, key] = CHIPS[chip];
            return (
              <span key={chip}>
                <Icon size={12} aria-hidden="true" />
                {t(key)}
              </span>
            );
          })}
        </div>
      )}
      {settings.raw.length > 0 && (
        <dl aria-label={t('automationImport.settings')}>
          {settings.raw.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  );
}

function ImportCard({
  deviceId,
  request,
  deviceName,
  onHide,
}: DeviceImport & { deviceName: string; onHide: (configHash: string) => void }) {
  const { t } = useI18n();
  const [current, setCurrent] = useState(request);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [approved, setApproved] = useState(false);
  const detailsId = useId();
  const [offered, setOffered] = useState(request.configHash);
  if (request.configHash !== offered && !busy) {
    setOffered(request.configHash);
    if (request.configHash !== current.configHash) {
      setCurrent(request);
      setApproved(false);
      if (open) setNotice(t('automationImport.changed'));
    }
  }
  const approve = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const outcome = await api.approveAutomationImport(deviceId, {
        workingDir: current.workingDir,
        approvedHash: current.configHash,
      });
      if (outcome.status === 'changed') {
        setCurrent(outcome.request);
        setNotice(t('automationImport.changed'));
      } else if (outcome.status === 'skipped') {
        setNotice(t('automationImport.skipped'));
      } else {
        setApproved(true);
        setOpen(false);
      }
    } catch (error) {
      setNotice(automationActionErrorText(error, t));
    } finally {
      setBusy(false);
    }
  };
  if (approved) return null;
  const project = current.workingDir.split(/[\\/]/).filter(Boolean).at(-1) ?? current.workingDir;
  const hasCommand = current.schedules.some((item) => item.command);
  return (
    <div className="nara-import nara-m-rise">
      <button
        type="button"
        className="nara-import-head"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen(!open)}
      >
        <FolderClosed size={16} strokeWidth={1.7} aria-hidden="true" />
        <span className="nara-import-title" title={`${deviceName} · ${current.workingDir}`}>
          {project}
          <span>{t('automationImport.pending')}</span>
        </span>
        <span className="nara-import-count" title={t('automationImport.adds')}>
          +{current.schedules.length}
        </span>
        {current.removedNames.length > 0 && (
          <span className="nara-import-count is-removed" title={t('automationImport.removes')}>
            −{current.removedNames.length}
          </span>
        )}
        {hasCommand && (
          <span className="nara-import-flag" title={t('automationImport.command')}>
            <Terminal size={14} aria-label={t('automationImport.command')} />
          </span>
        )}
        <ChevronRight size={15} className="nara-import-chevron" aria-hidden="true" />
      </button>
      <Reveal open={open} id={detailsId}>
        <div className="nara-import-body">
          <div className="nara-import-path">
            {deviceName} · {current.workingDir}
          </div>
          {current.schedules.map((item) => (
            <PendingDetails key={item.id} item={item} />
          ))}
          {current.removedNames.length > 0 && (
            <div className="nara-import-removed">
              <span>{t('automationImport.removes')}</span>
              {current.removedNames.map((name) => (
                <s key={name}>{name}</s>
              ))}
            </div>
          )}
          <div className="nara-import-actions">
            {notice && <span role="alert">{notice}</span>}
            <button
              type="button"
              className="nara-btn-ghost"
              disabled={busy}
              onClick={() => onHide(current.configHash)}
            >
              {t('automationImport.later')}
            </button>
            <button
              type="button"
              className="nara-btn-primary nara-auto-editor-save"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void approve()}
            >
              <span className={busy ? 'is-hidden' : undefined}>{t('automationImport.approve')}</span>
              {busy && <Spinner size={13} />}
            </button>
          </div>
        </div>
      </Reveal>
    </div>
  );
}

export function ProjectImports({ runners }: { runners: readonly RunnerDevice[] }) {
  const devices = useMemo(() => runners.filter(isRunnerReady).map((runner) => runner.deviceId), [runners]);
  const { hidden, hide } = useHiddenImports();
  const imports = usePendingImports(devices).filter(
    ({ deviceId, request }) =>
      !hidden.has(importVersionKey(deviceId, request.workingDir, request.configHash)),
  );
  if (imports.length === 0) return null;
  return (
    <section className="nara-imports">
      {imports.map((item) => (
        <ImportCard
          key={`${item.deviceId}\n${item.request.workingDir}`}
          {...item}
          onHide={(configHash) =>
            hide(importVersionKey(item.deviceId, item.request.workingDir, configHash))
          }
          deviceName={runners.find((runner) => runner.deviceId === item.deviceId)?.name ?? item.deviceId}
        />
      ))}
    </section>
  );
}

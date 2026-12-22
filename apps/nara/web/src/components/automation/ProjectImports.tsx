import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { ChevronRight, FolderClosed, Terminal } from 'lucide-react';
import { api } from '../../api';
import type { PendingAutomation, PendingAutomationImport } from '../../automationHost';
import { useI18n } from '../../i18n';
import { formatScheduleCadence } from '../../schedules';
import type { RunnerDevice } from '../../types';
import { Reveal } from '../Reveal';
import { Spinner } from '../Spinner';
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

function PendingDetails({ item }: { item: PendingAutomation }) {
  const { t } = useI18n();
  const cadence = formatScheduleCadence(
    { ...item, hasWebhook: false },
    t as (key: string, params?: Record<string, string | number>) => string,
  );
  const settings: [string, string][] = [
    ...(item.manual ? [] : ([['cronExpr', item.cronExpr]] as [string, string][])),
    ...(item.timezone ? ([['timezone', item.timezone]] as [string, string][]) : []),
    ...(item.intervalMs === null ? [] : ([['intervalMs', String(item.intervalMs)]] as [string, string][])),
    ...(item.agentKind ? ([['agentKind', item.agentKind]] as [string, string][]) : []),
    ...(item.model ? ([['model', item.model]] as [string, string][]) : []),
    ...item.other,
  ];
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
          </span>
          <code>{item.command}</code>
        </div>
      )}
      <p>{item.prompt}</p>
      {settings.length > 0 && (
        <dl aria-label={t('automationImport.settings')}>
          {settings.map(([name, value]) => (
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

function ImportCard({ deviceId, request, deviceName }: DeviceImport & { deviceName: string }) {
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
      setNotice(error instanceof Error ? error.message : String(error));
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
  const imports = usePendingImports(devices);
  if (imports.length === 0) return null;
  return (
    <section className="nara-imports">
      {imports.map((item) => (
        <ImportCard
          key={`${item.deviceId}\n${item.request.workingDir}`}
          {...item}
          deviceName={runners.find((runner) => runner.deviceId === item.deviceId)?.name ?? item.deviceId}
        />
      ))}
    </section>
  );
}

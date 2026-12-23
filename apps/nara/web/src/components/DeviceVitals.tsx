import { ArrowUp, Cpu, HardDrive, MemoryStick, Moon } from 'lucide-react';
import type { CSSProperties } from 'react';
import { formatVitalBytes, vitalMeters, type DeviceVitals, type VitalMeter } from '../deviceVitals';
import { useI18n } from '../i18n';

const METER_ICON = { cpu: Cpu, memory: MemoryStick, disk: HardDrive } as const;
const IDLE_FROM_SECONDS = 5 * 60;

function useMeterLabel() {
  const { t } = useI18n();
  return (meter: VitalMeter) => {
    const label = t(`deviceVitals.${meter.kind}`, { percent: meter.percent });
    return meter.free === null
      ? label
      : `${label} · ${t('deviceVitals.free', { size: formatVitalBytes(meter.free) })}`;
  };
}

const meterStyle = (meter: VitalMeter) => ({ '--v': meter.percent / 100 }) as CSSProperties;

export function DeviceVitalsGlyph({ vitals }: { vitals: DeviceVitals | undefined }) {
  const describe = useMeterLabel();
  if (!vitals?.status) return null;
  const meters = vitalMeters(vitals.status);
  if (meters.length === 0) return null;
  const label = meters.map(describe).join('\n');
  return (
    <span className="nara-vitals-glyph nara-m-pop" role="img" aria-label={label} title={label}>
      {meters.map((meter) => (
        <i key={meter.kind} className={meter.high ? 'is-high' : undefined} style={meterStyle(meter)} />
      ))}
    </span>
  );
}

export function DeviceVitalsMeters({ vitals }: { vitals: DeviceVitals | undefined }) {
  const describe = useMeterLabel();
  const meters = vitals?.status ? vitalMeters(vitals.status) : [];
  return (
    <div className="nara-vitals">
      {meters.map((meter) => {
        const Icon = METER_ICON[meter.kind];
        const label = describe(meter);
        return (
          <span
            key={meter.kind}
            className={`nara-vital nara-m-pop${meter.high ? ' is-high' : ''}`}
            role="img"
            aria-label={label}
            title={label}
          >
            <Icon size={12} aria-hidden="true" />
            <span className="nara-vital-track" style={meterStyle(meter)} />
          </span>
        );
      })}
    </div>
  );
}

export function DeviceActivity({ vitals }: { vitals: DeviceVitals | undefined }) {
  const { t, tp } = useI18n();
  const status = vitals?.status;
  if (!status) return null;
  if (status.runningTasks) {
    const label = tp(status.runningTasks, 'deviceVitals.runningOne', 'deviceVitals.running', {
      count: status.runningTasks,
    });
    return (
      <span className="nara-vital-note" title={label} aria-label={label}>
        {status.runningTasks}
      </span>
    );
  }
  if (status.idleSeconds === null || status.idleSeconds < IDLE_FROM_SECONDS) return null;
  const minutes = Math.floor(status.idleSeconds / 60);
  const span =
    minutes < 60
      ? t('time.compact.minute', { count: minutes })
      : t('time.compact.hour', { count: Math.floor(minutes / 60) });
  const label = t('deviceVitals.idle', { time: span });
  return (
    <span className="nara-vital-note" title={label} aria-label={label}>
      <Moon size={11} aria-hidden="true" />
      <span className="nara-vital-note-text">{span}</span>
    </span>
  );
}

export function DeviceUpdateNote({
  vitals,
  appVersion,
}: {
  vitals: DeviceVitals | undefined;
  appVersion: string | null | undefined;
}) {
  const { t } = useI18n();
  const update = vitals?.update;
  const current = update?.currentVersion ?? appVersion;
  if (!current) return null;
  const pending =
    update && (update.state === 'available' || update.state === 'downloading' || update.state === 'ready')
      ? update
      : null;
  const target = pending?.targetVersion;
  const label = pending
    ? t(
        pending.state === 'ready'
          ? 'deviceVitals.updateReady'
          : pending.state === 'downloading'
            ? 'deviceVitals.updateDownloading'
            : 'deviceVitals.updateAvailable',
        { version: target ?? '' },
      ).trim()
    : t('deviceVitals.version', { version: current });
  return (
    <span className={`nara-device-version nara-device-build${pending ? ' has-update' : ''}`} title={label} aria-label={label}>
      <span>v{current}</span>
      {pending && <ArrowUp size={11} aria-hidden="true" />}
    </span>
  );
}

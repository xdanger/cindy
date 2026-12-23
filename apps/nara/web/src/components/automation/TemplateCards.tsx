import { useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { Binoculars, BookOpenCheck, FileText, FlaskConical, GitPullRequest, NotebookPen, Radar } from 'lucide-react';
import type { RemoteScheduleTemplate } from '@cindy/maker-shared/schedule-types';
import { registerAccountCacheReset } from '../../accountCacheReset';
import { api } from '../../api';
import { localizeTemplate } from '../../automationTemplates';
import { useI18n } from '../../i18n';
import { formatScheduleCadence } from '../../schedules';

const ICONS: Record<string, typeof FileText> = {
  'nightly-test-heal': FlaskConical,
  'pr-gatekeeper': GitPullRequest,
  'domain-radar': Radar,
  'competitor-watch': Binoculars,
  'weekly-work-draft': NotebookPen,
  'knowledge-freshness': BookOpenCheck,
};

export interface AutomationTemplateRef {
  templateId: string;
  deviceId: string;
}

const MAX_TEMPLATE_DEVICES = 32;
const known = new Map<string, RemoteScheduleTemplate[]>();
const resetListeners = new Set<() => void>();
let cacheEpoch = 0;

function subscribeTemplateCacheReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

function getTemplateCacheEpoch(): number {
  return cacheEpoch;
}

function rememberTemplates(deviceId: string, templates: RemoteScheduleTemplate[]): void {
  known.delete(deviceId);
  known.set(deviceId, templates);
  while (known.size > MAX_TEMPLATE_DEVICES) {
    const oldest = known.keys().next().value;
    if (oldest === undefined) break;
    known.delete(oldest);
  }
}

export function clearScheduleTemplateCache(): void {
  cacheEpoch += 1;
  known.clear();
  for (const listener of [...resetListeners]) listener();
}

registerAccountCacheReset(clearScheduleTemplateCache);

export function TemplateCards({ deviceId, onSelect }: { deviceId: string; onSelect: (template: AutomationTemplateRef) => void }) {
  const { t, locale } = useI18n();
  const cacheVersion = useSyncExternalStore(subscribeTemplateCacheReset, getTemplateCacheEpoch);
  const stateKey = `${cacheVersion}\0${deviceId}`;
  const [state, setState] = useState<{ key: string; items: RemoteScheduleTemplate[] }>(() => ({
    key: stateKey,
    items: known.get(deviceId) ?? [],
  }));
  useEffect(() => {
    let active = true;
    const epoch = cacheVersion;
    setState({ key: stateKey, items: known.get(deviceId) ?? [] });
    void api
      .listScheduleTemplates(deviceId)
      .then((next) => {
        if (epoch !== cacheEpoch) return;
        rememberTemplates(deviceId, next);
        if (active) setState({ key: stateKey, items: next });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [deviceId, cacheVersion, stateKey]);
  const templates = state.key === stateKey ? state.items : (known.get(deviceId) ?? []);
  const localized = useMemo(() => templates.map((template) => localizeTemplate(template, t)), [templates, t]);
  if (localized.length === 0) return null;
  return (
    <section className="nara-auto-templates" aria-label={t('automationEditor.templates')}>
      <h2 className="nara-auto-templates-title">{t('automationEditor.templates')}</h2>
      <div className="nara-auto-templates-grid">
        {localized.map((template, index) => {
          const Icon = ICONS[template.id] ?? FileText;
          return (
            <button
              key={template.id}
              type="button"
              className="nara-auto-template nara-m-rise"
              style={{ '--nara-i': index } as CSSProperties}
              title={template.description}
              onClick={() => onSelect({ templateId: template.id, deviceId })}
            >
              <Icon size={17} strokeWidth={1.6} aria-hidden="true" />
              <span className="nara-auto-template-name">{template.name}</span>
              <span className="nara-auto-template-sub">
                {formatScheduleCadence(
                  {
                    manual: template.recurring === false,
                    recurring: true,
                    intervalMs: null,
                    cronExpr: template.cronExpr ?? '',
                    hasWebhook: false,
                  },
                  t as (key: string, params?: Record<string, string | number>) => string,
                  locale,
                )}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

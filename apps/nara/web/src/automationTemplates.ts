import type { RemoteScheduleTemplate } from '@cindy/maker-shared/schedule-types';
import { applyTemplateToMobileScheduleDraft, type MobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import type { MessageKey } from './i18n';
import { browserTimezone } from './scheduleEditing';

type Translate = (key: MessageKey) => string;

const TRANSLATED: ReadonlyMap<string, readonly string[]> = new Map([
  ['nightly-test-heal', []],
  ['pr-gatekeeper', []],
  ['domain-radar', ['topic']],
  ['competitor-watch', ['competitors']],
  ['weekly-work-draft', []],
  ['knowledge-freshness', []],
]);

const PLACEHOLDER = /\{\{([A-Za-z0-9_-]+)\}\}/g;

export function localizeTemplate(template: RemoteScheduleTemplate, t: Translate): RemoteScheduleTemplate {
  const translatedParameters = TRANSLATED.get(template.id);
  if (template.source !== 'builtin' || !translatedParameters) return template;
  const copy = (path: string) => t(`automationTemplate.${template.id}.${path}` as MessageKey);
  return {
    ...template,
    name: copy('name'),
    description: copy('description'),
    prompt: copy('prompt'),
    parameters: template.parameters?.map((parameter) =>
      translatedParameters.includes(parameter.key)
        ? {
            ...parameter,
            label: copy(`param.${parameter.key}.label`),
            placeholder: copy(`param.${parameter.key}.placeholder`),
          }
        : parameter,
    ),
  };
}

export function draftFromTemplate(
  draft: MobileScheduleDraft,
  template: RemoteScheduleTemplate,
): MobileScheduleDraft {
  const keep = Object.fromEntries(
    (template.parameters ?? []).map(({ key }) => [key, `{{${key}}}`]),
  );
  const { agentKind: _agent, model: _model, providerId: _provider, effort: _effort, fastMode: _fast, ...rest } =
    template;
  const applied = applyTemplateToMobileScheduleDraft(draft, rest, keep);
  return {
    ...applied,
    timezone: browserTimezone(),
    effort: draft.effort,
    fastMode: draft.fastMode,
    ...(applied.useWorktree && !applied.workingDir ? { useWorktree: false, workspaceKind: draft.workspaceKind } : {}),
  };
}

export function openParameters(prompt: string, template: RemoteScheduleTemplate | null) {
  const present = new Set([...prompt.matchAll(PLACEHOLDER)].map((match) => match[1]));
  return (template?.parameters ?? []).filter((parameter) => present.has(parameter.key));
}

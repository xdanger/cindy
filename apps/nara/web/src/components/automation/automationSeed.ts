import {
  updateDraftBoundSessionId,
  type MobileScheduleDraft,
} from '@cindy/maker-shared/schedule-form';
import type { RemoteScheduleTemplate } from '@cindy/maker-shared/schedule-types';
import { api } from '../../api';
import { draftFromTemplate, localizeTemplate } from '../../automationTemplates';
import type { I18nContextValue } from '../../i18n';
import {
  draftFromRecord,
  duplicateDraft,
  newScheduleDraft,
  runsOnce,
  scheduleEditBlock,
  scheduleExtras,
  type ScheduleEditBlock,
  type ScheduleExtra,
  type ScheduleRecord,
} from '../../scheduleEditing';
import { parseThreadKey } from '../../threadKey';
import type { UnifiedThread } from '../../types';

export interface AutomationSource {
  scheduleId?: string;
  templateId?: string;
  deviceId?: string;
  copyId?: string;
  threadId?: string;
}

export interface AutomationSeed {
  deviceId: string;
  draft: MobileScheduleDraft;
  record: ScheduleRecord | null;
  template: RemoteScheduleTemplate | null;
  notCopied: ScheduleExtra[];
  modelChosen: boolean;
  once: boolean | null;
}

export type AutomationSeedResult =
  | { status: 'ready'; seed: AutomationSeed }
  | { status: 'blocked'; reason: ScheduleEditBlock }
  | { status: 'missing' };

const COPIED_AWAY: readonly ScheduleExtra[] = ['webhook', 'pr', 'plugin', 'precheck', 'delivery', 'deadline'];

export async function readAutomationSeed(
  source: AutomationSource,
  context: {
    deviceId: string;
    workingDir: string;
    threads: readonly UnifiedThread[];
    t: I18nContextValue['t'];
  },
): Promise<AutomationSeedResult> {
  const blank: AutomationSeed = {
    deviceId: context.deviceId,
    draft: newScheduleDraft(context.workingDir || null),
    record: null,
    template: null,
    notCopied: [],
    modelChosen: false,
    once: null,
  };
  const existing = source.scheduleId ?? source.copyId;
  if (existing) {
    const key = parseThreadKey(existing);
    const record = key ? await api.readScheduleRecord(key.executorId, key.sessionId) : null;
    if (!key || !record) return { status: 'missing' };
    const reason = scheduleEditBlock(record);
    if (source.scheduleId) {
      if (reason) return { status: 'blocked', reason };
      return {
        status: 'ready',
        seed: { ...blank, deviceId: key.executorId, draft: draftFromRecord(record), record, modelChosen: true },
      };
    }
    if (reason === 'script' || reason === 'other') return { status: 'blocked', reason };
    return {
      status: 'ready',
      seed: {
        ...blank,
        deviceId: key.executorId,
        draft: duplicateDraft(record, `${record.name} 2`),
        notCopied: scheduleExtras(record).filter((extra) => COPIED_AWAY.includes(extra)),
        modelChosen: Boolean(record.model),
        once: runsOnce(record) || null,
      },
    };
  }
  if (source.templateId) {
    const templates = await api.listScheduleTemplates(context.deviceId);
    const found = templates.find((item) => item.id === source.templateId);
    if (!found) return { status: 'missing' };
    const template = localizeTemplate(found, context.t);
    return { status: 'ready', seed: { ...blank, draft: draftFromTemplate(blank.draft, template), template } };
  }
  const thread = context.threads.find((item) => item.id === source.threadId);
  const bound = source.threadId && thread?.source !== 'review' ? parseThreadKey(source.threadId) : null;
  if (bound) {
    const draft = newScheduleDraft(thread?.projectDir ?? thread?.workingDir ?? null);
    return {
      status: 'ready',
      seed: {
        ...blank,
        deviceId: bound.executorId,
        draft: updateDraftBoundSessionId(
          draft,
          bound.sessionId,
          (thread?.agentKind ?? undefined) as Parameters<typeof updateDraftBoundSessionId>[2],
        ),
      },
    };
  }
  return { status: 'ready', seed: blank };
}

export function nameFromPrompt(prompt: string): string {
  const line = prompt
    .split('\n')
    .map((item) => item.replace(/^[\s#>*-]+/, '').trim())
    .find(Boolean);
  return line ? [...line].slice(0, 60).join('') : '';
}

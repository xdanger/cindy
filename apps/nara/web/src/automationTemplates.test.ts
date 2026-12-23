import { describe, expect, it } from 'vitest';
import type { RemoteScheduleTemplate } from '@cindy/maker-shared/schedule-types';
import { draftFromTemplate, localizeTemplate, openParameters } from './automationTemplates';
import { translate } from './i18n/core';
import { browserTimezone, newScheduleDraft } from './scheduleEditing';

const radar: RemoteScheduleTemplate = {
  id: 'domain-radar',
  name: '领域雷达',
  description: '',
  category: 'info-radar',
  source: 'builtin',
  prompt: '「{{topic}}」',
  cronExpr: '0 9 * * 1-5',
  timezone: 'Asia/Shanghai',
  agentKind: 'codex',
  parameters: [{ key: 'topic', label: '关注主题', type: 'string', required: true }],
};
const t = (key: Parameters<typeof translate>[1]) => translate('en', key);

describe('automationTemplates', () => {
  it('translates built-in templates by id and leaves the others as the host wrote them', () => {
    expect(localizeTemplate(radar, t)).toMatchObject({
      name: 'Domain radar',
      parameters: [{ key: 'topic', label: 'Topic to follow', required: true }],
    });
    expect(localizeTemplate({ ...radar, id: 'later-addition' }, t).name).toBe('领域雷达');
    expect(localizeTemplate({ ...radar, source: 'user' }, t).name).toBe('领域雷达');
  });

  it('keeps the model of the draft and the local time zone, and leaves parameters open', () => {
    const base = { ...newScheduleDraft('/repo'), agentKind: 'claude-code' as const, model: 'opus', effort: 'high' };
    const template = localizeTemplate(radar, t);
    const draft = draftFromTemplate(base, template);
    expect(draft).toMatchObject({
      name: 'Domain radar',
      agentKind: 'claude-code',
      model: 'opus',
      effort: 'high',
      cronExpr: '0 9 * * 1-5',
      timezone: browserTimezone(),
      workingDir: '/repo',
    });
    expect(openParameters(draft.prompt, template).map((item) => item.key)).toEqual(['topic']);
    expect(openParameters('no placeholders', template)).toEqual([]);
  });

  it('does not ask for a worktree without a project folder', () => {
    const draft = draftFromTemplate(newScheduleDraft(null), { ...radar, useWorktree: true });
    expect(draft).toMatchObject({ useWorktree: false, workspaceKind: 'dialogue' });
  });
});

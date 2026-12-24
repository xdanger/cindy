import { createContext } from 'react';
import type { ActivityStep } from './activityTypes';
import type { TranscriptToolMedia } from './transcript/types';

export interface StepMediaGroup {
  media: TranscriptToolMedia[];
  scope: string;
}

export interface StepMediaSource {
  media: readonly TranscriptToolMedia[];
  scope: string;
}

export const InlineStepMediaContext = createContext<
  ((groupKey: string, urls: readonly string[]) => void) | null
>(null);

export function groupMediaBySteps(
  steps: readonly ActivityStep[],
  sources: readonly StepMediaSource[],
  hiddenUrls: ReadonlySet<string>,
): Map<string, StepMediaGroup> {
  const stepIdByToolUseId = new Map<string, string>();
  for (const step of steps) {
    if (step.toolUseId && !stepIdByToolUseId.has(step.toolUseId)) stepIdByToolUseId.set(step.toolUseId, step.id);
  }
  const groups = new Map<string, StepMediaGroup>();
  const seen = new Set<string>();
  for (const { media, scope } of sources) {
    for (const item of media) {
      const stepId = item.toolUseId ? stepIdByToolUseId.get(item.toolUseId) : undefined;
      if (!stepId || seen.has(item.url) || hiddenUrls.has(item.url)) continue;
      seen.add(item.url);
      const group = groups.get(stepId);
      if (group) group.media.push(item);
      else groups.set(stepId, { media: [item], scope });
    }
  }
  return groups;
}

export function withoutInlineStepMedia(
  media: readonly TranscriptToolMedia[],
  inlineUrls: readonly string[] | undefined,
): readonly TranscriptToolMedia[] {
  if (!inlineUrls?.length) return media;
  return media.filter((item) => !item.toolUseId || !inlineUrls.includes(item.url));
}

import type { MessageKey } from './i18n';
import { asRecord } from './record';

export const CONTEXT_LOCALIZER_KEY_MAP: Readonly<Record<string, MessageKey>> = {
  'session.presentation.controls.context.title': 'systemCard.context.title',
  'session.presentation.controls.context.unavailable': 'systemCard.context.unavailable',
  'session.presentation.controls.context.estimate.title': 'systemCard.context.estimate.title',
  'session.presentation.controls.context.estimate.note': 'systemCard.context.estimate.note',
  'session.presentation.controls.context.estimate.delivery': 'systemCard.context.estimate.delivery',
  'session.presentation.controls.context.estimate.host': 'systemCard.context.estimate.host',
  'session.presentation.controls.context.estimate.plugins': 'systemCard.context.estimate.plugins',
  'session.presentation.controls.context.estimate.memoryRules': 'systemCard.context.estimate.memoryRules',
  'session.presentation.controls.context.estimate.memoryIndex': 'systemCard.context.estimate.memoryIndex',
  'session.presentation.controls.context.estimate.profile': 'systemCard.context.estimate.profile',
  'session.presentation.controls.context.estimate.user': 'systemCard.context.estimate.user',
  'session.presentation.controls.context.estimate.directories': 'systemCard.context.estimate.directories',
  'session.presentation.controls.context.estimate.native': 'systemCard.context.estimate.native',
  'session.presentation.controls.context.estimate.skills': 'systemCard.context.estimate.skills',
  'session.presentation.controls.context.estimate.project': 'systemCard.context.estimate.project',
  'session.presentation.controls.context.estimate.tools': 'systemCard.context.estimate.tools',
  'session.presentation.controls.context.estimate.messages': 'systemCard.context.estimate.messages',
  'session.presentation.controls.context.estimate.other': 'systemCard.context.estimate.other',
};

export const CONTEXT_CATEGORY_KEY_MAP: Readonly<Record<string, MessageKey>> = {
  'System prompt': 'systemCard.context.category.systemPrompt',
  'System tools': 'systemCard.context.category.systemTools',
  '[ANT-ONLY] System tools': 'systemCard.context.category.systemTools',
  'MCP tools': 'systemCard.context.category.mcpTools',
  'MCP tools (deferred)': 'systemCard.context.category.mcpToolsDeferred',
  'System tools (deferred)': 'systemCard.context.category.systemToolsDeferred',
  'Custom agents': 'systemCard.context.category.customAgents',
  'Memory files': 'systemCard.context.category.memoryFiles',
  Skills: 'systemCard.context.category.skills',
  Messages: 'systemCard.context.category.messages',
  'Autocompact buffer': 'systemCard.context.category.autocompactBuffer',
  'Compact buffer': 'systemCard.context.category.compactBuffer',
  'Free space': 'systemCard.context.category.freeSpace',
};

export interface ParsedContextCategory {
  name: string;
  tokens: number;
  color?: string;
  isDeferred: boolean;
}

function isCssColor(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(#[0-9a-fA-F]{3,8}|rgb\(|rgba\(|hsl\(|hsla\(|var\(--)/.test(value.trim())
  );
}

export function contextBarColor(name: string, color?: string): string {
  if (name === 'Free space') return 'var(--nara-border-strong)';
  if (isCssColor(color)) return color;
  if (name.includes('buffer') || name.includes('deferred')) return 'var(--nara-fg-muted)';
  if (name.includes('System prompt')) return 'var(--nara-blue)';
  if (name.includes('tools')) return 'var(--nara-amber)';
  if (name.includes('Messages')) return 'var(--nara-green)';
  if (name.includes('Memory')) return 'var(--nara-tag-purple)';
  return 'var(--nara-fg-secondary)';
}

export function parseContextCategories(rawCategories: unknown): ParsedContextCategory[] {
  if (!Array.isArray(rawCategories)) return [];
  const categories: ParsedContextCategory[] = [];
  for (const raw of rawCategories) {
    const entry = asRecord(raw);
    const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
    if (!entry || !name) continue;
    const tokens =
      typeof entry.tokens === 'number' && Number.isFinite(entry.tokens) ? entry.tokens : 0;
    categories.push({
      name,
      tokens,
      color: typeof entry.color === 'string' ? entry.color : undefined,
      isDeferred: entry.isDeferred === true,
    });
  }
  return categories;
}

export function createContextLocalizer(
  t: (key: MessageKey) => string,
): { translate: (key: string, fallback: string) => string } {
  return {
    translate: (key, fallback) => {
      const mapped = CONTEXT_LOCALIZER_KEY_MAP[key];
      return mapped ? t(mapped) : fallback;
    },
  };
}

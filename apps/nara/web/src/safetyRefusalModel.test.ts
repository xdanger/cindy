import { describe, expect, it } from 'vitest';
import { canonicalSafetyModelId } from './safetyRefusalModel';

describe('canonicalSafetyModelId', () => {
  it('returns null for blank or billing-only values', () => {
    expect(canonicalSafetyModelId(null)).toBeNull();
    expect(canonicalSafetyModelId(undefined)).toBeNull();
    expect(canonicalSafetyModelId('')).toBeNull();
    expect(canonicalSafetyModelId('   ')).toBeNull();
    expect(canonicalSafetyModelId('#billing=api')).toBeNull();
    expect(canonicalSafetyModelId('#billing=subscription')).toBeNull();
  });

  it('normalizes equivalent provider, account, gateway, regional, and context variants to the same canonical id', () => {
    const gpt54Variants = [
      'gpt-5.4',
      'GPT-5.4',
      'openai/gpt-5.4',
      'codex/gpt-5.4',
      'openai-codex/gpt-5.4',
      'chatgpt/gpt-5.4',
      'chatgpt/codex/gpt-5.4[1m]',
      'byok-team/chatgpt/openai-codex/gpt-5.4[200k]#billing=subscription',
      'openai/gpt-5.4#billing=api',
    ];
    for (const variant of gpt54Variants) {
      expect(canonicalSafetyModelId(variant), variant).toBe('gpt-5.4');
    }

    expect(canonicalSafetyModelId('chatgpt/codex/gpt-5.5[1m]')).toBe('gpt-5.5');
    expect(canonicalSafetyModelId('claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(canonicalSafetyModelId('anthropic/claude-opus-4.6[1m]')).toBe('claude-opus-4-6');
    expect(canonicalSafetyModelId('CLAUDE-OPUS-4.6[1M]#billing=api')).toBe('claude-opus-4-6');
    expect(canonicalSafetyModelId('us.anthropic.claude-sonnet-4.5-20250929-v1p0')).toBe(
      'claude-sonnet-4-5-20250929-v1.0',
    );
    expect(canonicalSafetyModelId('global.anthropic.claude-haiku-4.5-v2p1')).toBe(
      'claude-haiku-4-5-v2.1',
    );
    expect(canonicalSafetyModelId('xai/grok-4')).toBe('grok-4');
    expect(canonicalSafetyModelId('x-ai/grok-4')).toBe('grok-4');
    expect(canonicalSafetyModelId('byok-org/x-ai/grok-4')).toBe('grok-4');
    expect(canonicalSafetyModelId('workers-ai/@cf/meta/llama-3.3')).toBe('llama-3.3');
    expect(canonicalSafetyModelId('accounts/fireworks/models/deepseek-ai/deepseek-v3')).toBe(
      'deepseek-v3',
    );
  });

  it('normalizes regional and dotted vendor prefixes across Bedrock and cross-region catalog ids', () => {
    expect(canonicalSafetyModelId('apac.anthropic.claude-sonnet-4-20250514-v1:0')).toBe(
      canonicalSafetyModelId('us.anthropic.claude-sonnet-4-20250514-v1:0'),
    );
    expect(canonicalSafetyModelId('ca.amazon.nova-lite-v1:0')).toBe(
      canonicalSafetyModelId('apac.amazon.nova-lite-v1:0'),
    );
    expect(canonicalSafetyModelId('in.openai.gpt-5.6-luna')).toBe(
      canonicalSafetyModelId('openai/gpt-5.6-luna'),
    );
    expect(canonicalSafetyModelId('us-gov.openai.gpt-oss-120b-1:0')).toBe(
      canonicalSafetyModelId('openai.gpt-oss-120b-1:0'),
    );
    expect(canonicalSafetyModelId('global.zai.glm-5')).toBe(canonicalSafetyModelId('zai/glm-5'));
    expect(canonicalSafetyModelId('global.moonshotai.kimi-k2')).toBe(
      canonicalSafetyModelId('moonshotai/kimi-k2'),
    );
    expect(canonicalSafetyModelId('global.xai.grok-4')).toBe(canonicalSafetyModelId('xai/grok-4'));
  });

  it('keeps distinct models on the same gateway distinct', () => {
    expect(canonicalSafetyModelId('codex/gpt-5.4')).not.toBe(
      canonicalSafetyModelId('codex/gpt-5.3-codex'),
    );
    expect(canonicalSafetyModelId('anthropic/claude-opus-4-6')).not.toBe(
      canonicalSafetyModelId('anthropic/claude-sonnet-4-6'),
    );
    expect(canonicalSafetyModelId('openai/gpt-5.4')).not.toBe(
      canonicalSafetyModelId('openai/gpt-5.5'),
    );
  });
});

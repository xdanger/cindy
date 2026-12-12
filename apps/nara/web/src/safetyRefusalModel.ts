import type {
  AgentKind,
  CatalogModel,
  ProviderView,
  ProviderWireProtocol,
} from '@cindy/model-providers';
import { stripCodexGatewayWirePrefix } from '@cindy/model-providers/classification';
import { normalizeAgentDeviceId, type ModelPickerSources } from './modelPickerPure';

const SAFETY_VENDOR_ID_PREFIX =
  /^(?:chatgpt|codex|openai-codex|x-ai|x-ai-grok|xai|anthropic-claude|anthropic|openai|google|deepseek-ai|deepseek|z-ai|zhipu|zai-org|zai|moonshotai|moonshot|minimax|qwen|alibaba|bytedance-seed|bytedance|tencent|xiaomimimo|xiaomi|meta-llama|meta|nvidia|mistralai|mistral|cohere|amazon|stepfun|baichuan|01-ai|perplexity|microsoft|ibm|poolside|iflytek)\//i;

const BUILTIN_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
const DEEPSEEK_FLASH_ALIAS_IDS = new Set(['deepseek-flash', 'deepseek-v4-flash']);
const VERIFIED_DEEPSEEK_FLASH_ENDPOINTS: readonly {
  baseUrl: string;
  wireProtocol: ProviderWireProtocol;
  requestPath?: string;
}[] = [
  { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-chat' },
  { baseUrl: 'https://api.deepseek.com', wireProtocol: 'openai-responses' },
  { baseUrl: 'https://api.deepseek.com/anthropic', wireProtocol: 'anthropic-messages' },
];

export interface SafetyRefusalModelRoute {
  providerId?: string | null;
  agentDeviceId?: string | null;
  localDeviceId?: string | null;
  agentKind?: string | null;
}

export function canonicalSafetyModelId(raw: string | null | undefined): string | null {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/#billing=(?:api|subscription)$/i, '')
    .replace(/^byok-[^/]+\//i, '')
    .toLowerCase();
  if (!cleaned) return null;
  const withoutDirect = cleaned.replace(/^(?:chatgpt|xai)\/(?=.+)/i, '');
  let id = stripCodexGatewayWirePrefix(withoutDirect).replace(/\[\d+[km]\]$/i, '');
  id = id
    .replace(/^x-ai\//i, 'xai/')
    .replace(/^(?:global|us-gov|us|eu|jp|au|apac|ap|ca|in)\./i, '')
    .replace(
      /^(?:anthropic|meta|amazon|cohere|mistral|deepseek|ai21|twelvelabs|writer|openai|google|qwen|minimax|moonshotai|moonshot|nvidia|xai|zai)\./i,
      '',
    )
    .replace(/^(?:@cf\/|workers-ai\/(?:@cf\/)?|accounts\/fireworks\/(?:models|routers)\/)/i, '')
    .replace(SAFETY_VENDOR_ID_PREFIX, '')
    .replace(/(claude-(?:opus|sonnet|haiku|fable|mythos)-\d+)\.(\d+)/i, '$1-$2')
    .replace(/v(\d+)p(\d+)/i, 'v$1.$2');
  return id || cleaned;
}

function normalizeBuiltinAgent(agentKind: string | null | undefined): AgentKind | null {
  const trimmed = agentKind?.trim().toLowerCase();
  if (trimmed === 'cc' || trimmed === 'claude-code') return 'claude-code';
  if (trimmed === 'codex') return 'codex';
  if (trimmed === 'pi') return 'pi';
  return null;
}

function defaultWireProtocol(agent: AgentKind): ProviderWireProtocol {
  if (agent === 'claude-code') return 'anthropic-messages';
  if (agent === 'pi') return 'openai-chat';
  return 'openai-responses';
}

function wireProtocolForApi(api: string | null | undefined): ProviderWireProtocol | undefined {
  switch (api) {
    case 'openai-responses':
    case 'azure-openai-responses':
      return 'openai-responses';
    case 'openai-chat':
    case 'openai-completions':
      return 'openai-chat';
    case 'anthropic':
    case 'anthropic-messages':
      return 'anthropic-messages';
    case 'google':
    case 'google-generative-ai':
    case 'google-vertex':
      return 'google-generative-ai';
    default:
      return undefined;
  }
}

function normalizedHttpsUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      return undefined;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return undefined;
  }
}

function findProviderForRoute(
  sources: ModelPickerSources | null | undefined,
  route: SafetyRefusalModelRoute | null | undefined,
): ProviderView | null {
  const providerId = route?.providerId?.trim();
  if (!sources || !providerId) return null;
  const remoteDeviceId = normalizeAgentDeviceId(route?.agentDeviceId, route?.localDeviceId);
  if (remoteDeviceId === null) {
    return sources.base.find((provider) => provider.id === providerId) ?? null;
  }
  const remote = sources.others.find((entry) => entry.deviceId === remoteDeviceId);
  return remote?.providers.find((provider) => provider.id === providerId) ?? null;
}

function findMatchingCatalogModel(
  models: readonly CatalogModel[] | undefined,
  trimmedRaw: string,
  baseCanonical: string,
): CatalogModel | undefined {
  if (!models || models.length === 0) return undefined;
  const exact = models.find((model) => model.id.trim() === trimmedRaw);
  if (exact) return exact;
  const lowerRaw = trimmedRaw.toLowerCase();
  const caseInsensitive = models.find((model) => model.id.trim().toLowerCase() === lowerRaw);
  if (caseInsensitive) return caseInsensitive;
  return models.find((model) => canonicalSafetyModelId(model.id) === baseCanonical);
}

function routeMatchesDeepSeekFlashAlias(
  provider: ProviderView,
  agent: AgentKind,
  matchedModel: CatalogModel | undefined,
): boolean {
  if (
    Array.isArray(provider.agents) &&
    provider.agents.length > 0 &&
    !provider.agents.includes(agent)
  ) {
    return false;
  }
  const runtime = provider.routing?.[agent];
  if (!runtime || runtime.disabled || runtime.modelIdRewrite) return false;
  const baseUrl = normalizedHttpsUrl(matchedModel?.route?.baseUrl ?? runtime.upstream);
  const protocol =
    matchedModel?.route?.wireProtocol ?? runtime.wireProtocol ?? defaultWireProtocol(agent);
  const declaredApis =
    agent === 'pi' ? [matchedModel?.api, matchedModel?.piApi] : [matchedModel?.api];
  if (
    !baseUrl ||
    !protocol ||
    declaredApis.some((api) => api !== undefined && wireProtocolForApi(api) !== protocol)
  ) {
    return false;
  }
  const requestPath = matchedModel?.route?.requestPath ?? runtime.requestPath;
  return VERIFIED_DEEPSEEK_FLASH_ENDPOINTS.some(
    (endpoint) =>
      normalizedHttpsUrl(endpoint.baseUrl) === baseUrl &&
      endpoint.wireProtocol === protocol &&
      endpoint.requestPath === requestPath,
  );
}

export function hasSafetyRefusalCatalogProvider(
  route: SafetyRefusalModelRoute | null | undefined,
  sources: ModelPickerSources | null | undefined,
): boolean {
  return findProviderForRoute(sources, route) !== null;
}

export function canonicalSafetyModelIdForRoute(
  raw: string | null | undefined,
  route: SafetyRefusalModelRoute | null | undefined,
  sources: ModelPickerSources | null | undefined,
): string | null {
  const baseCanonical = canonicalSafetyModelId(raw);
  if (!baseCanonical) return null;
  const provider = findProviderForRoute(sources, route);
  if (!provider) return baseCanonical;

  const rawAgentKind = route?.agentKind?.trim();
  const explicitAgent = normalizeBuiltinAgent(rawAgentKind);
  if (rawAgentKind && !explicitAgent) {
    return baseCanonical;
  }
  const candidateAgents = explicitAgent ? [explicitAgent] : BUILTIN_AGENTS;
  const trimmedRaw = (raw ?? '').trim();

  const matchedByAgent = new Map<AgentKind, CatalogModel | undefined>();
  for (const agent of candidateAgents) {
    if (provider.routing?.[agent]?.disabled) continue;
    const matched = findMatchingCatalogModel(provider.models?.[agent], trimmedRaw, baseCanonical);
    matchedByAgent.set(agent, matched);
    if (matched?.selectionAliasKey) {
      return canonicalSafetyModelId(matched.selectionAliasKey) ?? baseCanonical;
    }
  }

  if (DEEPSEEK_FLASH_ALIAS_IDS.has(baseCanonical)) {
    for (const agent of candidateAgents) {
      if (routeMatchesDeepSeekFlashAlias(provider, agent, matchedByAgent.get(agent))) {
        return 'deepseek-flash';
      }
    }
  }

  return baseCanonical;
}

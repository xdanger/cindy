import { stripCodexGatewayWirePrefix } from '@cindy/model-providers/classification';

const SAFETY_VENDOR_ID_PREFIX =
  /^(?:chatgpt|codex|openai-codex|x-ai|x-ai-grok|xai|anthropic-claude|anthropic|openai|google|deepseek-ai|deepseek|z-ai|zhipu|zai-org|zai|moonshotai|moonshot|minimax|qwen|alibaba|bytedance-seed|bytedance|tencent|xiaomimimo|xiaomi|meta-llama|meta|nvidia|mistralai|mistral|cohere|amazon|stepfun|baichuan|01-ai|perplexity|microsoft|ibm|poolside|iflytek)\//i;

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

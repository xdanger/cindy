import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const naraDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STRING_OR_COMMENT_RE = /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const STRING_OR_TRAILING_COMMA_RE = /("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g;

export function parseJsonc(source) {
  return JSON.parse(source.replace(STRING_OR_COMMENT_RE, '$1').replace(STRING_OR_TRAILING_COMMA_RE, '$1'));
}

export function resolveWranglerConfigPath() {
  return path.resolve(naraDir, process.env.NARA_WRANGLER_CONFIG?.trim() || 'wrangler.jsonc');
}

export function readWranglerConfig(configPath) {
  return parseJsonc(fs.readFileSync(configPath, 'utf8'));
}

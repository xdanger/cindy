import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { naraDir, resolveWranglerConfigPath } from './wranglerConfig.mjs';

const args = process.argv.slice(2);
const unsupported = args.find((arg) => /^(?:--(?:env|var|config)(?:=|$)|-[ec]$)/.test(arg));
if (unsupported) {
  console.error(`${unsupported} would only reach the Worker, not the web bundle. Use NARA_WRANGLER_CONFIG instead.`);
  process.exit(1);
}

const { status } = spawnSync(
  'npx',
  ['--yes', ...args, '--config', path.relative(naraDir, resolveWranglerConfigPath())],
  { cwd: naraDir, stdio: 'inherit', shell: process.platform === 'win32' },
);
process.exit(status ?? 1);

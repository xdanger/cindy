import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const coreWasm = path.join(repoRoot, 'packages', 'agent-net-core', 'dist', 'core.wasm');
const workerBundle = path.join(repoRoot, 'packages', 'agent-net', 'dist', 'node-worker.mjs');

if (!fs.existsSync(coreWasm)) {
  console.log('[nara] Building @cindy/agent-net-core WASM bundle…');
  execFileSync(process.execPath, ['build.mjs'], {
    cwd: path.join(repoRoot, 'packages', 'agent-net-core'),
    stdio: 'inherit',
  });
}

if (!fs.existsSync(workerBundle)) {
  console.log('[nara] Building @cindy/agent-net worker bundle…');
  execFileSync(process.execPath, ['build.mjs'], {
    cwd: path.join(repoRoot, 'packages', 'agent-net'),
    stdio: 'inherit',
  });
}

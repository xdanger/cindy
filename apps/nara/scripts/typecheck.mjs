import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const naraDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgPath = createRequire(import.meta.url).resolve('typescript-7/package.json');
const tscPath = path.resolve(path.dirname(pkgPath), JSON.parse(fs.readFileSync(pkgPath, 'utf8')).bin.tsc);

for (const project of ['web/tsconfig.json', 'worker/tsconfig.json']) {
  const { status } = spawnSync(process.execPath, [tscPath, '--noEmit', '-p', project], {
    cwd: naraDir,
    stdio: 'inherit',
  });
  if (status !== 0) process.exit(status ?? 1);
}

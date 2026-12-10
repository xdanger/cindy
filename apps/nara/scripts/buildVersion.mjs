import { execSync } from 'node:child_process';

export function resolveNaraBuildVersion(mode, cwd) {
  const override = process.env.NARA_BUILD_VERSION?.trim();
  if (override) return override;
  if (mode === 'development') return 'dev';
  const stamp = String(Date.now());
  try {
    const sha = execSync('git rev-parse --short=10 HEAD', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (sha) return `${sha}-${stamp}`;
  } catch {
    return stamp;
  }
  return stamp;
}

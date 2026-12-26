import path from 'node:path';
import { readWranglerConfig } from '../scripts/wranglerConfig.mjs';
import { resolveDeployment, type Deployment } from '../worker/deployment';

export function readDeploymentFromWranglerConfig(
  configPath: string,
  options: { allowMissing: boolean },
): Deployment | null {
  const result = resolveDeployment(readWranglerConfig(configPath).vars ?? {});
  if (result.ok) return result.deployment;
  if (result.missing && options.allowMissing) return null;
  throw new Error(
    `${path.basename(configPath)}: ${result.error} ` +
      'Select another config with NARA_WRANGLER_CONFIG, or pass --local to build for localhost only.',
  );
}

export function renderHeadersFile(source: string, deployment: Deployment | null): string {
  const template = source.replace(/\r\n/g, '\n');
  if (deployment) {
    return template
      .replaceAll('{{PUBLIC_ORIGIN}}', deployment.publicOrigin)
      .replaceAll('{{SANDBOX_ORIGIN}}', deployment.sandboxOrigin);
  }
  return template
    .split('\n\n')
    .filter((block) => !block.startsWith('{{PUBLIC_ORIGIN}}'))
    .join('\n\n')
    .replaceAll(' {{SANDBOX_ORIGIN}}', '');
}

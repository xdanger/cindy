export interface Deployment {
  publicOrigin: string;
  publicHost: string;
  sandboxOrigin: string;
  sandboxHost: string;
}

export interface DeploymentVars {
  PUBLIC_ORIGIN?: string;
  SANDBOX_ORIGIN?: string;
}

export type DeploymentResult =
  | { ok: true; deployment: Deployment }
  | { ok: false; missing: boolean; error: string };

const CONCRETE_HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const SETUP_HINT = 'Set both under "vars" in the Wrangler config used for this deployment.';

function parseHttpsOrigin(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    const isBareOrigin =
      parsed.protocol === 'https:' &&
      CONCRETE_HOSTNAME_RE.test(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname === '/' &&
      !parsed.search &&
      !parsed.hash;
    return isBareOrigin ? parsed : null;
  } catch {
    return null;
  }
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function resolveDeployment(vars: DeploymentVars): DeploymentResult {
  const rawPublic = readText(vars.PUBLIC_ORIGIN);
  const rawSandbox = readText(vars.SANDBOX_ORIGIN);
  if (!rawPublic || !rawSandbox) {
    const names = [!rawPublic && 'PUBLIC_ORIGIN', !rawSandbox && 'SANDBOX_ORIGIN'].filter(Boolean);
    return {
      ok: false,
      missing: !rawPublic && !rawSandbox,
      error: `Missing ${names.join(' and ')}. ${SETUP_HINT}`,
    };
  }
  const publicUrl = parseHttpsOrigin(rawPublic);
  const sandboxUrl = parseHttpsOrigin(rawSandbox);
  if (!publicUrl || !sandboxUrl) {
    const name = publicUrl ? 'SANDBOX_ORIGIN' : 'PUBLIC_ORIGIN';
    return {
      ok: false,
      missing: false,
      error: `${name} must be a bare HTTPS origin such as https://app.example.com. ${SETUP_HINT}`,
    };
  }
  if (publicUrl.hostname === sandboxUrl.hostname) {
    return {
      ok: false,
      missing: false,
      error: `PUBLIC_ORIGIN and SANDBOX_ORIGIN must use different hostnames to keep the sandbox isolated. ${SETUP_HINT}`,
    };
  }
  return {
    ok: true,
    deployment: {
      publicOrigin: publicUrl.origin,
      publicHost: publicUrl.hostname,
      sandboxOrigin: sandboxUrl.origin,
      sandboxHost: sandboxUrl.hostname,
    },
  };
}

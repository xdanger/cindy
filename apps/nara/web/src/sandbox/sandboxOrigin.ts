interface SandboxDeployment {
  publicHost: string;
  sandboxOrigin: string;
}

const BUILD_DEPLOYMENT: SandboxDeployment | null =
  typeof __NARA_DEPLOYMENT__ === 'undefined' ? null : __NARA_DEPLOYMENT__;

export interface SandboxLocationLike {
  protocol: string;
  hostname: string;
  port: string;
  origin?: string;
}

function parseExplicitOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveSandboxOrigin(
  currentLocation?: SandboxLocationLike | null,
  deployment: SandboxDeployment | null = BUILD_DEPLOYMENT,
): string | null {
  const loc =
    currentLocation ??
    (typeof window !== 'undefined' && window.location ? window.location : null);
  const currentOrigin =
    loc?.origin && loc.origin !== 'null'
      ? loc.origin
      : loc?.protocol && loc?.hostname
        ? `${loc.protocol}//${loc.hostname}${loc.port ? `:${loc.port}` : ''}`
        : null;

  const explicit = parseExplicitOrigin(
    (globalThis as { __NARA_SANDBOX_ORIGIN__?: unknown }).__NARA_SANDBOX_ORIGIN__,
  );
  if (explicit) {
    return explicit !== currentOrigin ? explicit : null;
  }

  if (!loc) return null;
  const host = loc.hostname.toLowerCase();
  const protocol = loc.protocol === 'https:' ? 'https:' : 'http:';
  const portSuffix = loc.port ? `:${loc.port}` : '';

  if (deployment && host === deployment.publicHost) {
    return deployment.sandboxOrigin;
  }
  if (host === 'localhost') {
    return `${protocol}//127.0.0.1${portSuffix}`;
  }
  if (host === '127.0.0.1') {
    return `${protocol}//localhost${portSuffix}`;
  }
  return null;
}

export function buildSandboxHostUrl(
  sandboxOrigin: string,
  bridgeKey: string,
  parentOrigin: string,
): string {
  const fragment = new URLSearchParams({ bridgeKey, parentOrigin }).toString();
  return `${sandboxOrigin}/sandbox/host.html#${fragment}`;
}

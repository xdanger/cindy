import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseJsonc, readWranglerConfig } from '../scripts/wranglerConfig.mjs';
import { readDeploymentFromWranglerConfig, renderHeadersFile } from '../web/deploymentConfig.ts';
import { resolveDeployment } from './deployment.ts';
import { handleProxyRequest } from './index.ts';

const naraDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF_HOST_VARS = {
  PUBLIC_ORIGIN: 'https://app.example.com',
  SANDBOX_ORIGIN: 'https://sandbox.example.com',
};
const htmlAssets = () => ({
  fetch: vi.fn(
    async () =>
      new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  ),
});

describe('deployment origins', () => {
  it('accepts two bare HTTPS origins on different hosts', () => {
    expect(resolveDeployment({ ...SELF_HOST_VARS, PUBLIC_ORIGIN: ' https://APP.example.com/ ' })).toEqual({
      ok: true,
      deployment: {
        publicOrigin: 'https://app.example.com',
        publicHost: 'app.example.com',
        sandboxOrigin: 'https://sandbox.example.com',
        sandboxHost: 'sandbox.example.com',
      },
    });
  });

  it.each([
    [{}, true, 'Missing PUBLIC_ORIGIN and SANDBOX_ORIGIN'],
    [{ PUBLIC_ORIGIN: SELF_HOST_VARS.PUBLIC_ORIGIN }, false, 'Missing SANDBOX_ORIGIN'],
    [{ ...SELF_HOST_VARS, SANDBOX_ORIGIN: false as unknown as string }, false, 'Missing SANDBOX_ORIGIN'],
    [{ ...SELF_HOST_VARS, PUBLIC_ORIGIN: 'http://app.example.com' }, false, 'PUBLIC_ORIGIN must be'],
    [{ ...SELF_HOST_VARS, SANDBOX_ORIGIN: 'https://sandbox.example.com/path' }, false, 'SANDBOX_ORIGIN must be'],
    [{ ...SELF_HOST_VARS, SANDBOX_ORIGIN: 'https://*.example.com; script-src *' }, false, 'SANDBOX_ORIGIN must be'],
    [{ ...SELF_HOST_VARS, SANDBOX_ORIGIN: 'https://*.example.com' }, false, 'SANDBOX_ORIGIN must be'],
    [{ ...SELF_HOST_VARS, SANDBOX_ORIGIN: 'https://app.example.com:8443' }, false, 'different hostnames'],
  ])('rejects %j', (vars, missing, error) => {
    const result = resolveDeployment(vars);
    expect(result).toMatchObject({ ok: false, missing });
    expect(result.ok ? '' : result.error).toContain(error);
  });
});

describe('self-hosted deployment', () => {
  it('serves pages and the sandbox on its own hosts and never mentions the official ones', async () => {
    const env = { ...SELF_HOST_VARS, ASSETS: htmlAssets() };
    const page = await handleProxyRequest(new Request('https://app.example.com/'), env);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("frame-src 'self' blob: https://sandbox.example.com ");
    expect(page.headers.get('content-security-policy')).not.toContain('runcindy');

    const host = await handleProxyRequest(new Request('https://sandbox.example.com/sandbox/host.html'), env);
    expect(host.headers.get('content-security-policy')).toContain('frame-ancestors https://app.example.com');
    const script = await handleProxyRequest(new Request('https://sandbox.example.com/sandbox/host.js'), env);
    expect(await script.text()).not.toContain('runcindy');

    const foreign = await handleProxyRequest(new Request('https://sandbox.runcindy.com/sandbox/host.html'), env);
    expect(foreign.status).toBe(404);
  });

  it('explains what is missing instead of serving pages or reporting healthy', async () => {
    const env = { ASSETS: htmlAssets() };
    const page = await handleProxyRequest(new Request('https://app.example.com/threads/a/b'), env);
    expect(page.status).toBe(503);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(await page.text()).toContain('Missing PUBLIC_ORIGIN and SANDBOX_ORIGIN');
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();

    const health = await handleProxyRequest(new Request('https://app.example.com/proxy/health'), env);
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({ ok: false });
    const plaintext = await handleProxyRequest(new Request('http://app.example.com/proxy/health'), env);
    expect(plaintext.status).toBe(503);
  });

  it('still works on localhost without any configuration', async () => {
    const env = { ASSETS: htmlAssets() };
    const page = await handleProxyRequest(new Request('http://127.0.0.1:8787/'), env);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).not.toContain('runcindy');
    for (const host of ['localhost', '192.168.1.20', '[::1]']) {
      const health = await handleProxyRequest(new Request(`http://${host}:8787/proxy/health`), env);
      expect(health.status, host).toBe(200);
    }
  });
});

describe('build-time configuration', () => {
  let dir = '';
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = '';
  });
  const writeConfig = (source: string): string => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nara-config-'));
    const file = path.join(dir, 'wrangler.jsonc');
    fs.writeFileSync(file, source);
    return file;
  };

  it('reads JSONC without mangling URLs inside strings', () => {
    expect(parseJsonc('{ // note\n "a": "https://x.y/*z*/", /* b */ "c": [1, 2,], }')).toEqual({
      a: 'https://x.y/*z*/',
      c: [1, 2],
    });
  });

  it('stops a deployable build without origins and allows a localhost one', () => {
    const file = writeConfig('{ "name": "cindy-web" /* no vars yet */ }');
    expect(() => readDeploymentFromWranglerConfig(file, { allowMissing: false })).toThrow('PUBLIC_ORIGIN');
    expect(readDeploymentFromWranglerConfig(file, { allowMissing: true })).toBeNull();
  });

  it('rejects a half-finished config even for localhost', () => {
    const file = writeConfig('{ "vars": { "PUBLIC_ORIGIN": "https://app.example.com" } }');
    expect(() => readDeploymentFromWranglerConfig(file, { allowMissing: true })).toThrow('Missing SANDBOX_ORIGIN');
  });

  it('leaves no placeholder or official host in the generated headers', () => {
    const template = fs.readFileSync(path.join(naraDir, 'web/public/_headers'), 'utf8');
    const result = resolveDeployment(SELF_HOST_VARS);
    for (const deployment of [result.ok ? result.deployment : null, null]) {
      const rendered = renderHeadersFile(template, deployment);
      expect(rendered).not.toMatch(/\{\{|runcindy/);
      expect(rendered).toContain("frame-src 'self' blob: https://");
    }
    for (const source of [template, template.replaceAll('\n', '\r\n')]) {
      expect(renderHeadersFile(source, null)).not.toContain('Strict-Transport-Security');
    }
  });

  it('declares the same bindings and migrations for self-hosted and official deployments', () => {
    const load = (name: string) => {
      const config = readWranglerConfig(path.join(naraDir, name)) as unknown as {
        compatibility_date: string;
        r2_buckets: Array<{ binding: string }>;
        durable_objects: unknown;
        migrations: unknown;
        ratelimits: Array<{ name: string }>;
      };
      return {
        compatibilityDate: config.compatibility_date,
        buckets: config.r2_buckets.map(({ binding }) => binding),
        durableObjects: config.durable_objects,
        migrations: config.migrations,
        rateLimits: config.ratelimits.map(({ name: limiter }) => limiter),
      };
    };
    expect(load('wrangler.jsonc')).toEqual(load('wrangler.runcindy.jsonc'));
  });
});

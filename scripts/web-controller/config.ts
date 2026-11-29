import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AuthRegion } from '@cindy/auth-client';
import { createCredentialStore, type CredentialStore } from '../../apps/host/src/credentials/store.mjs';
import { createMacSecurityKeychainStore, defaultLoginKeychainPath } from './keychain-store.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

export interface ControllerEndpoints {
  authApiBaseUrl: string;
  deviceLinkApiBaseUrl: string;
  agentNetApiBaseUrl: string;
  authDesktopCallbackUrl: string;
}

export interface WebControllerConfig {
  region: AuthRegion;
  port: number;
  hosts: string[];
  tailscaleIp: string | null;
  dataDir: string;
  deviceId: string;
  deviceName: string;
  appVersion: string;
  endpoints: ControllerEndpoints;
  agentNetWorkerPath: string;
  agentNetCorePath: string;
}

/** Detects Tailscale CGNAT IPv4 (100.64.0.0/10) from local network interfaces without spawning a CLI. */
export function detectTailscaleIpv4(): string | null {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const parts = entry.address.split('.').map(Number);
      if (parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127) {
        return entry.address;
      }
    }
  }
  return null;
}

function defaultDataDir(): string {
  const override = process.env.CINDY_WEB_CONTROLLER_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'CindyWebController');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'CindyWebController');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'CindyWebController');
}

function readEndpoints(region: AuthRegion): ControllerEndpoints {
  const filename = region === 'cn' ? 'endpoint.json' : 'endpoint.global.json';
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', filename), 'utf8')) as Record<string, unknown>;
  const requireUrl = (key: string): string => {
    const value = raw[key];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`Missing endpoint "${key}" in config/${filename}`);
    }
    return value.replace(/\/+$/, '');
  };
  return {
    authApiBaseUrl: requireUrl('authApiBaseUrl'),
    deviceLinkApiBaseUrl: requireUrl('deviceLinkApiBaseUrl'),
    agentNetApiBaseUrl: requireUrl('agentNetApiBaseUrl'),
    authDesktopCallbackUrl: requireUrl('authDesktopCallbackUrl'),
  };
}

function readDesktopVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps', 'desktop', 'package.json'), 'utf8')) as {
      version?: string;
    };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Persists an independent UUID deviceId for this Web Controller inside its
 * isolated dataDir, never sharing the running release Desktop's hardware ID.
 */
function getOrCreateControllerDeviceId(dataDir: string, filename = 'controller-device.json'): string {
  const override = process.env.CINDY_WEB_CONTROLLER_DEVICE_ID?.trim();
  if (override) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(override)) {
      throw new Error('Invalid CINDY_WEB_CONTROLLER_DEVICE_ID');
    }
    return override;
  }
  const file = path.join(dataDir, filename);
  const readExisting = (): string => {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown; deviceId?: unknown };
    if (parsed?.version !== 1 || typeof parsed.deviceId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(parsed.deviceId)) {
      throw new Error(`Invalid controller device identity file: ${file}`);
    }
    return parsed.deviceId;
  };
  try {
    return readExisting();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const deviceId = randomUUID();
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 1, deviceId }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return readExisting();
    throw error;
  }
  return deviceId;
}

export function loadConfig(options: { ephemeralDeviceId?: boolean } = {}): WebControllerConfig {
  const rawRegion = (process.env.CINDY_WEB_CONTROLLER_REGION ?? 'cn').trim().toLowerCase();
  const region: AuthRegion = rawRegion === 'global' ? 'global' : 'cn';
  const port = Number.parseInt(process.env.CINDY_WEB_CONTROLLER_PORT ?? '3477', 10);
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${process.env.CINDY_WEB_CONTROLLER_PORT}`);
  }
  const dataDir = defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const deviceId = options.ephemeralDeviceId
    ? randomUUID()
    : getOrCreateControllerDeviceId(
        dataDir,
        process.platform === 'darwin' ? 'controller-device-v2.json' : 'controller-device.json',
      );
  const hostName = os.hostname().replace(/\.local$/i, '').trim() || 'Local';
  const deviceName = process.env.CINDY_WEB_CONTROLLER_NAME?.trim() || `Web Controller (${hostName})`;

  const explicitHost = process.env.CINDY_WEB_CONTROLLER_HOST?.trim();
  const allowInsecureNonLoopback = process.env.CINDY_WEB_CONTROLLER_ALLOW_INSECURE_NON_LOOPBACK === '1';
  const tailscaleIp = detectTailscaleIpv4();
  const isLoopbackHost = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '::1';
  const hosts = explicitHost
    ? explicitHost.split(',').map((h) => h.trim()).filter(Boolean)
    : ['127.0.0.1'];
  if (!allowInsecureNonLoopback && hosts.some((h) => !isLoopbackHost(h))) {
    throw new Error(
      'Refusing to bind web-controller beyond loopback without client authentication. ' +
        'Bind to 127.0.0.1 or explicitly set CINDY_WEB_CONTROLLER_ALLOW_INSECURE_NON_LOOPBACK=1 on a trusted private network.',
    );
  }

  return {
    region,
    port,
    hosts,
    tailscaleIp,
    dataDir,
    deviceId,
    deviceName,
    appVersion: readDesktopVersion(),
    endpoints: readEndpoints(region),
    agentNetWorkerPath: path.join(REPO_ROOT, 'packages', 'agent-net', 'dist', 'node-worker.mjs'),
    agentNetCorePath: path.join(REPO_ROOT, 'packages', 'agent-net-core', 'dist', 'core.wasm'),
  };
}

let cachedStore: Promise<CredentialStore> | null = null;
let credentialStorageMode: 'unknown' | 'keychain' | 'memory' = 'unknown';

export function getCredentialStorageMode(): 'unknown' | 'keychain' | 'memory' {
  return credentialStorageMode;
}

/**
 * Volatile in-memory fallback used when the OS keychain is locked or headless
 * (e.g. accessing a locked Mac remotely over Tailscale). Never writes secrets
 * to disk; signing in again is only needed if the process restarts.
 */
function createMemoryCredentialStore(): CredentialStore {
  const entries = new Map<string, string>();
  return {
    encrypt: (value) => value,
    decrypt: (value) => value,
    read: (key) => entries.get(key) ?? null,
    write: (key, value) => {
      entries.set(key, value);
    },
    remove: (key) => {
      entries.delete(key);
    },
  };
}

/**
 * Wraps the OS keychain store with an in-memory write-through mirror so that if
 * macOS re-locks the login keychain mid-run (e.g. sleep / 300s idle timeout),
 * token refreshes and Agent-Net renewals continue seamlessly in memory without
 * interrupting active remote sessions or writing plaintext to disk.
 */
function createResilientKeychainStore(backing: CredentialStore): CredentialStore {
  const mirror = new Map<string, string>();
  return {
    encrypt: (value) => backing.encrypt(value),
    decrypt: (value) => backing.decrypt(value),
    read: (key) => {
      if (mirror.has(key)) return mirror.get(key)!;
      try {
        const value = backing.read(key);
        if (value !== null) mirror.set(key, value);
        return value;
      } catch {
        console.warn('[web-controller] 读取钥匙串失败（可能已锁屏锁定），回退内存态。');
        return mirror.get(key) ?? null;
      }
    },
    write: (key, value) => {
      mirror.set(key, value);
      try {
        backing.write(key, value);
      } catch {
        console.warn('[web-controller] 写入钥匙串失败（可能已锁屏锁定），本次凭证更新仅保留在内存中，不中断远控连接。');
      }
    },
    remove: (key) => {
      mirror.delete(key);
      try {
        backing.remove(key);
      } catch {
        // best-effort when keychain is locked
      }
    },
  };
}

export function getControllerCredentialStore(dataDir: string): Promise<CredentialStore> {
  if (!cachedStore) {
    cachedStore = (async () => {
      if (process.env.CINDY_WEB_CONTROLLER_MEMORY_ONLY === '1') {
        credentialStorageMode = 'memory';
        return createMemoryCredentialStore();
      }
      try {
        // On macOS, use `/usr/bin/security` + AES-256-GCM directly so SSH / headless
        // sessions work without spawning Electron or requiring WindowServer / Aqua GUI.
        const store =
          process.platform === 'darwin'
            ? createMacSecurityKeychainStore({ dataDir })
            : await createCredentialStore({
                userDataDir: dataDir,
                keyringApplication: process.env.CINDY_WEB_CONTROLLER_KEYRING_APPLICATION?.trim() || undefined,
              });
        // Probe once so a locked keychain degrades cleanly before login.
        const probe = store.encrypt('cindy-web-controller-probe');
        if (store.decrypt(probe) !== 'cindy-web-controller-probe') {
          throw new Error('CREDENTIAL_STORE_UNAVAILABLE');
        }
        credentialStorageMode = 'keychain';
        console.log(
          process.platform === 'darwin'
            ? '[web-controller] 系统钥匙串可用（无 GUI / SSH 兼容模式），主密钥已托管在 macOS Keychain，本地凭证采用 AES-256-GCM 持久化。'
            : '[web-controller] 系统钥匙串可用，凭证将加密持久化（运行中若钥匙串自动上锁则无缝回退内存）。',
        );
        return createResilientKeychainStore(store);
      } catch (error) {
        credentialStorageMode = 'memory';
        const isLocked = (error as { code?: unknown } | null)?.code === 'KEYCHAIN_LOCKED';
        console.warn(
          isLocked
            ? `[web-controller] macOS 登录钥匙串当前处于锁定状态；在 SSH 中运行 \`security unlock-keychain "${defaultLoginKeychainPath()}"\` 后重启即可启用持久化。本次已自动切换为仅内存会话模式（凭证不落盘）。`
            : '[web-controller] 系统钥匙串当前不可用，已切换为仅内存会话模式（使用临时设备 ID 以支持 Agent-Net，凭证不落盘）。',
        );
        return createMemoryCredentialStore();
      }
    })();
  }
  return cachedStore;
}

/**
 * Probes credential storage before finalizing deviceId:
 * - Keychain available -> persistent deviceId in controller-device.json
 * - Memory fallback -> fresh ephemeral deviceId so Agent-Net enrollment never
 *   collides with a previous memory-only keypair (DEVICE_REENROLLMENT_REQUIRES_APPROVAL).
 */
export async function initConfig(): Promise<WebControllerConfig> {
  const dataDir = defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  await getControllerCredentialStore(dataDir);
  return loadConfig({ ephemeralDeviceId: credentialStorageMode === 'memory' });
}

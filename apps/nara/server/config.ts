import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AuthRegion } from '@cindy/auth-client';
import { createCredentialStore, type CredentialStore } from '../../host/src/credentials/store.mjs';
import { createMacSecurityKeychainStore, defaultLoginKeychainPath } from './keychain-store.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

export interface NaraEndpoints {
  authApiBaseUrl: string;
  deviceLinkApiBaseUrl: string;
  agentNetApiBaseUrl: string;
  authDesktopCallbackUrl: string;
}

export interface NaraConfig {
  region: AuthRegion;
  port: number;
  hosts: string[];
  localIpv4s: string[];
  tailscaleIp: string | null;
  dataDir: string;
  deviceId: string;
  deviceName: string;
  appVersion: string;
  endpoints: NaraEndpoints;
  agentNetWorkerPath: string;
  agentNetCorePath: string;
}

/** Lists all non-internal IPv4 addresses on this machine (LAN, Tailscale, etc.). */
export function listLocalIpv4s(): string[] {
  const result: string[] = [];
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (!result.includes(entry.address)) result.push(entry.address);
    }
  }
  return result;
}

/** Detects Tailscale CGNAT IPv4 (100.64.0.0/10) from local network interfaces without spawning a CLI. */
export function detectTailscaleIpv4(): string | null {
  for (const address of listLocalIpv4s()) {
    const parts = address.split('.').map(Number);
    if (parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127) {
      return address;
    }
  }
  return null;
}

function defaultDataDir(): string {
  const override = (process.env.NARA_DATA_DIR ?? process.env.CINDY_WEB_CONTROLLER_DATA_DIR)?.trim();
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

function readEndpoints(region: AuthRegion): NaraEndpoints {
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
 * Persists an independent UUID deviceId for Nara inside its isolated dataDir,
 * never sharing the running release Desktop's hardware ID.
 */
function getOrCreateDeviceId(dataDir: string, filename = 'controller-device.json'): string {
  const override = (process.env.NARA_DEVICE_ID ?? process.env.CINDY_WEB_CONTROLLER_DEVICE_ID)?.trim();
  if (override) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(override)) {
      throw new Error('Invalid NARA_DEVICE_ID');
    }
    return override;
  }
  const file = path.join(dataDir, filename);
  const readExisting = (): string => {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown; deviceId?: unknown };
    if (parsed?.version !== 1 || typeof parsed.deviceId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(parsed.deviceId)) {
      throw new Error(`Invalid device identity file: ${file}`);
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

export function loadConfig(options: { ephemeralDeviceId?: boolean } = {}): NaraConfig {
  const rawRegion = (process.env.NARA_REGION ?? process.env.CINDY_WEB_CONTROLLER_REGION ?? 'cn').trim().toLowerCase();
  const region: AuthRegion = rawRegion === 'global' ? 'global' : 'cn';
  const rawPort = process.env.NARA_PORT ?? process.env.CINDY_WEB_CONTROLLER_PORT ?? '3477';
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${rawPort}`);
  }
  const dataDir = defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const deviceId = options.ephemeralDeviceId
    ? randomUUID()
    : getOrCreateDeviceId(
        dataDir,
        process.platform === 'darwin' ? 'controller-device-v2.json' : 'controller-device.json',
      );
  const hostName = os.hostname().replace(/\.local$/i, '').trim() || 'Local';
  const deviceName =
    (process.env.NARA_DEVICE_NAME ?? process.env.CINDY_WEB_CONTROLLER_NAME)?.trim() || `Nara (${hostName})`;

  const explicitHost = (process.env.NARA_HOST ?? process.env.CINDY_WEB_CONTROLLER_HOST)?.trim();
  const allowInsecureNonLoopback =
    process.env.NARA_ALLOW_INSECURE_NON_LOOPBACK === '1' ||
    process.env.CINDY_WEB_CONTROLLER_ALLOW_INSECURE_NON_LOOPBACK === '1';
  const localIpv4s = listLocalIpv4s();
  const tailscaleIp = detectTailscaleIpv4();
  const isLoopbackHost = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '::1';
  const hosts = explicitHost
    ? explicitHost.split(',').map((h) => h.trim()).filter(Boolean)
    : ['127.0.0.1'];
  if (!allowInsecureNonLoopback && hosts.some((h) => !isLoopbackHost(h))) {
    throw new Error(
      'Refusing to bind local Nara server beyond loopback without per-client authentication. ' +
        'Use 127.0.0.1 (default) or explicitly set NARA_ALLOW_INSECURE_NON_LOOPBACK=1 on a trusted private network.',
    );
  }

  return {
    region,
    port,
    hosts,
    localIpv4s,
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
        console.warn('[nara] 读取钥匙串失败（可能已锁屏锁定），回退内存态。');
        return mirror.get(key) ?? null;
      }
    },
    write: (key, value) => {
      mirror.set(key, value);
      try {
        backing.write(key, value);
      } catch {
        console.warn('[nara] 写入钥匙串失败（可能已锁屏锁定），本次凭证更新仅保留在内存中。');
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

export function getCredentialStore(dataDir: string): Promise<CredentialStore> {
  if (!cachedStore) {
    cachedStore = (async () => {
      if (process.env.NARA_MEMORY_ONLY === '1' || process.env.CINDY_WEB_CONTROLLER_MEMORY_ONLY === '1') {
        credentialStorageMode = 'memory';
        return createMemoryCredentialStore();
      }
      try {
        const store =
          process.platform === 'darwin'
            ? createMacSecurityKeychainStore({ dataDir })
            : await createCredentialStore({
                userDataDir: dataDir,
                keyringApplication:
                  (process.env.NARA_KEYRING_APPLICATION ?? process.env.CINDY_WEB_CONTROLLER_KEYRING_APPLICATION)?.trim() ||
                  undefined,
              });
        const probe = store.encrypt('nara-credential-probe');
        if (store.decrypt(probe) !== 'nara-credential-probe') {
          throw new Error('CREDENTIAL_STORE_UNAVAILABLE');
        }
        credentialStorageMode = 'keychain';
        console.log(
          process.platform === 'darwin'
            ? '[nara] 系统钥匙串可用（无 GUI / SSH 兼容模式），主密钥托管在 macOS Keychain，本地凭证采用 AES-256-GCM 持久化。'
            : '[nara] 系统钥匙串可用，凭证将加密持久化。',
        );
        return createResilientKeychainStore(store);
      } catch (error) {
        credentialStorageMode = 'memory';
        const isLocked = (error as { code?: unknown } | null)?.code === 'KEYCHAIN_LOCKED';
        console.warn(
          isLocked
            ? `[nara] macOS 登录钥匙串已锁定；在 SSH 中运行 \`security unlock-keychain "${defaultLoginKeychainPath()}"\` 后重启可启用持久化。本次已切换为仅内存会话模式。`
            : '[nara] 系统钥匙串当前不可用，已切换为仅内存会话模式（使用临时设备 ID，凭证不落盘）。',
        );
        return createMemoryCredentialStore();
      }
    })();
  }
  return cachedStore;
}

export async function initConfig(): Promise<NaraConfig> {
  const dataDir = defaultDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  await getCredentialStore(dataDir);
  return loadConfig({ ephemeralDeviceId: credentialStorageMode === 'memory' });
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { CredentialStore } from '../../apps/host/src/credentials/store.mjs';

const KEYCHAIN_SERVICE = 'CindyWebController Master Key';
const KEYCHAIN_ACCOUNT = 'master-key';
const CIPHERTEXT_PREFIX = 'cwc-gcm-v1:';

export interface MacKeychainStoreOptions {
  dataDir: string;
  keychainPath?: string;
  service?: string;
  account?: string;
}

export function defaultLoginKeychainPath(): string {
  const override = process.env.CINDY_WEB_CONTROLLER_KEYCHAIN_PATH?.trim();
  if (override) return override;
  return path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db');
}

function escapeSecurityArg(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function readMasterKeyHex(keychainPath: string, service: string, account: string): {
  status: 'ok';
  hex: string;
} | {
  status: 'not_found';
} | {
  status: 'locked';
  detail: string;
} | {
  status: 'error';
  detail: string;
} {
  const result = spawnSync(
    '/usr/bin/security',
    ['find-generic-password', '-s', service, '-a', account, '-w', keychainPath],
    { encoding: 'utf8', timeout: 10_000 },
  );
  if (result.error) {
    return { status: 'error', detail: result.error.message };
  }
  if (result.status === 0) {
    const hex = result.stdout.trim();
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      return { status: 'ok', hex };
    }
    return { status: 'error', detail: 'Stored master key has unexpected format' };
  }
  const stderr = (result.stderr ?? '').trim();
  // macOS security exit code 44 = errSecItemNotFound
  if (result.status === 44 || /could not be found/i.test(stderr)) {
    return { status: 'not_found' };
  }
  // Exit code 36 / errSecInteractionNotAllowed = keychain locked in SSH/Background session
  if (result.status === 36 || /interaction is not allowed|keychain.*locked/i.test(stderr)) {
    return { status: 'locked', detail: stderr || 'Keychain is locked' };
  }
  return { status: 'error', detail: stderr || `security exited with code ${String(result.status)}` };
}

function writeMasterKeyHex(keychainPath: string, service: string, account: string, hex: string): void {
  // Pass via `security -i` stdin so the secret never appears in process argv (`ps`).
  const line = [
    'add-generic-password',
    '-U',
    '-a', escapeSecurityArg(account),
    '-s', escapeSecurityArg(service),
    '-T', '/usr/bin/security',
    '-w', hex,
    escapeSecurityArg(keychainPath),
  ].join(' ');
  const result = spawnSync('/usr/bin/security', ['-i'], {
    input: `${line}\n`,
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error) {
    throw new Error(`KEYCHAIN_WRITE_FAILED: ${result.error.message}`);
  }
  const stderr = (result.stderr ?? '').trim();
  if (result.status !== 0 || /SecKeychain|error:|not allowed/i.test(stderr)) {
    const locked = /interaction is not allowed|locked/i.test(stderr);
    throw Object.assign(
      new Error(locked ? 'KEYCHAIN_LOCKED' : `KEYCHAIN_WRITE_FAILED: ${stderr || `exit ${result.status}`}`),
      { code: locked ? 'KEYCHAIN_LOCKED' : 'CREDENTIAL_STORE_UNAVAILABLE' },
    );
  }
}

function encryptWithKey(plaintext: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CIPHERTEXT_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptWithKey(payload: string, key: Buffer): string {
  if (!payload.startsWith(CIPHERTEXT_PREFIX)) {
    throw new Error('UNSUPPORTED_CIPHERTEXT_FORMAT');
  }
  const parts = payload.slice(CIPHERTEXT_PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('MALFORMED_CIPHERTEXT');
  const iv = Buffer.from(parts[0]!, 'base64');
  const tag = Buffer.from(parts[1]!, 'base64');
  const data = Buffer.from(parts[2]!, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/**
 * Headless macOS Keychain credential store backed by `/usr/bin/security` + Node AES-256-GCM.
 * Works identically in SSH (Background session), LaunchAgents, and local Terminal without
 * spawning Electron or requiring WindowServer / Aqua GUI access.
 */
export function createMacSecurityKeychainStore(options: MacKeychainStoreOptions): CredentialStore {
  const keychainPath = options.keychainPath ?? defaultLoginKeychainPath();
  const service = options.service ?? KEYCHAIN_SERVICE;
  const account = options.account ?? KEYCHAIN_ACCOUNT;

  let masterKeyHex: string;
  const existing = readMasterKeyHex(keychainPath, service, account);
  if (existing.status === 'ok') {
    masterKeyHex = existing.hex;
  } else if (existing.status === 'not_found') {
    masterKeyHex = crypto.randomBytes(32).toString('hex');
    writeMasterKeyHex(keychainPath, service, account, masterKeyHex);
    // Verify we can read it back immediately (confirms ACL + unlocked state)
    const verify = readMasterKeyHex(keychainPath, service, account);
    if (verify.status !== 'ok' || verify.hex !== masterKeyHex) {
      throw Object.assign(new Error('KEYCHAIN_VERIFY_FAILED'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
    }
  } else if (existing.status === 'locked') {
    throw Object.assign(new Error(`KEYCHAIN_LOCKED: ${existing.detail}`), { code: 'KEYCHAIN_LOCKED' });
  } else {
    throw Object.assign(new Error(`KEYCHAIN_UNAVAILABLE: ${existing.detail}`), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
  }

  const masterKey = Buffer.from(masterKeyHex, 'hex');
  const dir = path.join(options.dataDir, 'safe-storage-v2');

  function recordPath(recordKey: string): string {
    if (typeof recordKey !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(recordKey)) {
      throw new Error('Invalid credential record key');
    }
    return path.join(dir, `${recordKey}.enc`);
  }

  return {
    encrypt: (value: string) => encryptWithKey(value, masterKey),
    decrypt: (value: string) => decryptWithKey(value, masterKey),
    read(recordKey: string): string | null {
      const file = recordPath(recordKey);
      try {
        return decryptWithKey(fs.readFileSync(file, 'utf8').trim(), masterKey);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw error;
      }
    },
    write(recordKey: string, value: string): void {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = recordPath(recordKey);
      const tmp = `${file}.tmp-${crypto.randomUUID()}`;
      try {
        fs.writeFileSync(tmp, encryptWithKey(value, masterKey), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, file);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },
    remove(recordKey: string): void {
      try {
        fs.unlinkSync(recordPath(recordKey));
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
    },
  };
}

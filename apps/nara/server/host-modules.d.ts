export interface CredentialStore {
  encrypt(value: string): string;
  decrypt(value: string): string;
  read(key: string): string | null;
  write(key: string, value: string): void;
  remove(key: string): void;
}

declare module '../../host/src/credentials/store.mjs' {
  export interface CredentialStore {
    encrypt(value: string): string;
    decrypt(value: string): string;
    read(key: string): string | null;
    write(key: string, value: string): void;
    remove(key: string): void;
  }
  export function createCredentialStore(options: {
    userDataDir: string;
    keyringApplication?: string;
  }): Promise<CredentialStore>;
}

declare module '../../host/src/auth/device-identity.mjs' {
  export function readSessionDeviceId(raw: string): string | null;
  export function serializeHostSession(region: string, refreshToken: string, deviceId: string): string;
}

declare module '../../host/src/outbound.mjs' {
  export const hostOutbound: {
    outboundFetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  };
  export function createHostWebSocketAgent(url: string): Promise<import('node:http').Agent | undefined>;
}

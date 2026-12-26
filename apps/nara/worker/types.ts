import type { DeploymentVars } from './deployment';

export type ProxyRegion = 'cn' | 'global';
export type ProxyService = 'auth' | 'device-link' | 'agent-net';
export type WsTicketService = 'device-link' | 'agent-net' | 'draft-sync';

export const UPSTREAM_ORIGINS: Readonly<Record<ProxyRegion, Readonly<Record<ProxyService, string>>>> = {
  cn: {
    auth: 'https://auth.cindy.com.cn',
    'device-link': 'https://device-link.cindy.com.cn',
    'agent-net': 'https://agent-net.cindy.com.cn',
  },
  global: {
    auth: 'https://auth.cindy.app',
    'device-link': 'https://device-link.cindy.app',
    'agent-net': 'https://agent-net.cindy.app',
  },
};

export interface EdgeRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface WorkerExecutionContext {
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface DiagnosticsR2Bucket {
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<unknown>;
}

export interface DraftsR2Object {
  body: ReadableStream | null;
  size: number;
  etag?: string;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  text(): Promise<string>;
}

export interface DraftsR2Conditional {
  etagMatches?: string;
  etagDoesNotMatch?: string;
}

export interface DraftsR2ListResult {
  objects: ReadonlyArray<{ key: string; size: number }>;
  truncated: boolean;
  cursor?: string;
}

export interface DraftsR2Bucket {
  get(key: string): Promise<DraftsR2Object | null>;
  head?(key: string): Promise<{ size: number; etag?: string } | null>;
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<DraftsR2ListResult>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
      onlyIf?: DraftsR2Conditional;
    },
  ): Promise<unknown | null>;
  delete(keys: string | string[]): Promise<unknown>;
}

export interface DraftSyncHubStub {
  fetch(request: Request): Promise<Response>;
}

export interface DraftSyncHubNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DraftSyncHubStub;
}

export interface WorkerEnv extends DeploymentVars {
  ASSETS?: {
    fetch(request: Request): Promise<Response>;
  };
  DIAGNOSTICS_BUCKET?: DiagnosticsR2Bucket;
  DRAFTS_BUCKET?: DraftsR2Bucket;
  DRAFT_SYNC_HUB?: DraftSyncHubNamespace;
  TURN_RATE_LIMITER?: EdgeRateLimiter;
  DIAGNOSTICS_RATE_LIMITER?: EdgeRateLimiter;
  DRAFTS_RATE_LIMITER?: EdgeRateLimiter;
  CF_TURN_TOKEN_ID?: string;
  CF_TURN_API_TOKEN?: string;
}

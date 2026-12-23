import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentNetSocket,
  PortableAgentNetClient,
  type AgentNetSessionLinks,
  type AgentNetSigner,
} from '@cindy/agent-net/portable';
import {
  AgentNetClockOffsetStore,
  resetAgentNetClockOffsets,
  type DeviceCertificate,
} from '@cindy/agent-net-protocol';
import type { RoutedDeviceLinkClient } from '@cindy/device-link';
import { extractAttachmentOssKey } from '../../attachments';
import { handleUpstreamProxyRequest } from '../../../../worker/routes/upstreamProxy';
import type { BrowserAuth } from '../browserAuth';
import { sha256Base64Url } from '../browserCrypto';
import type { BrowserControllerEvent } from '../runtimeContract';
import { createProxiedBinarySocket } from '../wsTicketSocket';
import {
  classifyAgentNetExplicitRefusal,
  openAgentNetPrimarySocket,
} from './agentNetBoot';
import { awaitBoundedToken, officialFetch } from './enrollment';
import { uploadControllerAttachment } from './mediaUpload';
import { createControllerState, type ControllerContext } from './types';

const MINIMAL_WASM_BYTES = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

function createTestContext(events: BrowserControllerEvent[] = []): ControllerContext {
  const auth = {
    deviceId: 'web-self',
    deviceName: 'Test Browser',
    getRegion: () => 'global',
    getUserId: () => 'user-a',
    getAccessToken: vi.fn(async () => 'access-token'),
    refreshAccessToken: vi.fn(async () => 'refreshed-token'),
    getPublicEndpoints: () => ({ agentNetApiBaseUrl: 'https://agent-net.example.test' }),
  } as unknown as BrowserAuth;
  const base = createControllerState(auth, 0);
  base.listeners.add((event) => events.push(event));
  const ctx = base as unknown as ControllerContext;
  ctx.proxyBase = (service) => `https://nara.example.test/proxy/global/${service}`;
  ctx.awaitBoundedToken = (work, signal) => awaitBoundedToken(work, signal);
  ctx.resetAgentNetSocketState = vi.fn();
  ctx.isPeerAgentNetFallbackAuthenticated = () => false;
  ctx.resolvePeerAgentNetCertificate = vi.fn(async () => ({
    cert: null,
    directoryUnavailable: false,
  }));
  ctx.isKnownAgentNetPeer = () => false;
  ctx.ensureAgentNetMemberSingleFlight = vi.fn();
  return ctx;
}

function stubWasmFetch(): void {
  globalThis.fetch = vi.fn(
    async () =>
      new Response(MINIMAL_WASM_BYTES, {
        status: 200,
        headers: { 'content-type': 'application/wasm' },
      }),
  ) as unknown as typeof fetch;
}

function createFakeClient(overrides: {
  connect: () => Promise<unknown>;
  directory: (signal?: AbortSignal) => Promise<unknown[]>;
}): PortableAgentNetClient {
  const clockOffsets = new AgentNetClockOffsetStore();
  return {
    base: 'https://nara.example.test/proxy/global/agent-net',
    clockOffsetMs: () => 0,
    clockOffsetStore: () => clockOffsets,
    identity: {
      deviceId: 'web-self',
      signingKey: 'sign-key',
      transportKey: 'transport-key',
    },
    certificate: {
      networkId: 'net-1',
      subject: 'user-a',
      deviceId: 'web-self',
      signingKey: 'sign-key',
      transportKey: 'transport-key',
      issuedAt: Date.now() - 1_000,
      expiresAt: Date.now() + 72 * 60 * 60_000,
      signature: 'sig',
    },
    rootPublicKey: 'root-key',
    connect: overrides.connect,
    directory: overrides.directory,
  } as unknown as PortableAgentNetClient;
}

function createOpenParams(isCurrentAttempt = () => true) {
  return {
    region: 'global',
    userId: 'user-a',
    generation: 0,
    routed: { setDuplicateIdentityCooldown: vi.fn() } as unknown as RoutedDeviceLinkClient,
    sessionLinks: { handlers: vi.fn() } as unknown as AgentNetSessionLinks,
    isCurrentAttempt,
  };
}

function createFakeOpenedSocket(relayConnected = false): AgentNetSocket {
  return {
    send: vi.fn(),
    close: vi.fn(),
    useSessions: vi.fn(),
    relayConnected: vi.fn(() => relayConnected),
  } as unknown as AgentNetSocket;
}

function createProxiedPortableClient(fetchImpl: typeof fetch): PortableAgentNetClient {
  const identity = {
    deviceId: 'web-self',
    signingKey: 'sign-key',
    transportKey: 'transport-key',
  };
  const signer: AgentNetSigner = {
    identity,
    sign: async () => 'signed-proof',
    random: async () => 'AAAAAAAAAAAAAAAAAAAAAAAA',
  };
  const certificate: DeviceCertificate = {
    v: 2,
    networkId: 'net-1',
    subject: 'user-a',
    deviceId: 'web-self',
    signingKey: 'sign-key',
    transportKey: 'transport-key',
    role: 'member',
    issuedAt: Date.now() - 1_000,
    expiresAt: Date.now() + 72 * 60 * 60_000,
    serial: 'serial-1',
    signature: 'sig',
  };
  return new PortableAgentNetClient(
    'https://nara.example.test/proxy/global/agent-net',
    signer,
    certificate,
    'root-key',
    {
      assertCurrent: () => undefined,
      sha256: (data) => sha256Base64Url(data),
      verifyCertificate: (_root, value): value is DeviceCertificate => Boolean(value),
      createWebSocket: createProxiedBinarySocket,
      fetch: fetchImpl,
    },
  );
}

function installOpaqueFailingWebSocket(): void {
  class OpaqueFailingWebSocket {
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = 0;
    bufferedAmount = 0;
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    constructor(_url: string) {
      queueMicrotask(() => {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onerror?.();
        this.onclose?.({ code: 1006 });
      });
    }
    send(): void {}
    close(): void {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = OpaqueFailingWebSocket as unknown as typeof WebSocket;
}

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  resetAgentNetClockOffsets();
});

describe('openAgentNetPrimarySocket revocation verification', () => {
  it('passes verifyUpgradeRefusal: true to AgentNetSocket.openWithBindings', async () => {
    stubWasmFetch();
    const ctx = createTestContext();
    const api = createFakeClient({
      connect: vi.fn(),
      directory: vi.fn(async () => []),
    });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));
    const fakeSocket = createFakeOpenedSocket();
    const openSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockResolvedValue(fakeSocket);

    const opened = await openAgentNetPrimarySocket(ctx, createOpenParams());

    expect(opened).toBe(fakeSocket);
    expect(openSpy).toHaveBeenCalledOnce();
    expect(openSpy.mock.calls[0][0]).toMatchObject({
      client: api,
      userId: 'user-a',
      lanDiscovery: false,
      verifyUpgradeRefusal: true,
    });
  });

  it.each([
    ['AGENT_NET_UPGRADE_401', 'AGENT_NET_UPGRADE_401', Object.assign(new Error('AGENT_NET_REQUEST_FAILED'), { status: 401, code: 'AGENT_NET_REQUEST_FAILED' })],
    ['AGENT_NET_UPGRADE_403', 'AGENT_NET_UPGRADE_403', Object.assign(new Error('AGENT_NET_REQUEST_FAILED'), { status: 403, code: 'AGENT_NET_REQUEST_FAILED' })],
    ['healthy directory after 403', 'AGENT_NET_UPGRADE_403', null],
    ['directory timeout after 401', 'AGENT_NET_UPGRADE_401', Object.assign(new Error('AGENT_NET_REQUEST_TIMEOUT'), { status: 0, code: 'AGENT_NET_REQUEST_TIMEOUT' })],
  ])('keeps agentNetRefused false when %s is not confirmed refused by directory', async (_label, upgradeError, directoryError) => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    const directory = vi.fn(async () => {
      if (directoryError) throw directoryError;
      return [];
    });
    const api = createFakeClient({
      connect: vi.fn(async () => {
        throw new Error(upgradeError);
      }),
      directory,
    });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));

    const emitSpy = vi.spyOn(AgentNetSocket.prototype, 'emit');
    const first = await openAgentNetPrimarySocket(ctx, createOpenParams());
    expect(first).toBeNull();
    expect(directory).toHaveBeenCalledTimes(1);
    expect(ctx.agentNetRefused).toBe(false);
    expect(ctx.agentNetRevokedIssue).toBeNull();
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(0);
    await vi.waitFor(() => expect(emitSpy).toHaveBeenCalledWith('close', 1006, ''));
    expect(emitSpy).not.toHaveBeenCalledWith('close', 4410, expect.anything());

    const second = await openAgentNetPrimarySocket(ctx, createOpenParams());
    expect(second).toBeNull();
    expect(directory).toHaveBeenCalledTimes(2);
    expect(ctx.agentNetRefused).toBe(false);
  });

  it.each([
    ['CERTIFICATE_INVALID', 'AGENT_NET_UPGRADE_403', Object.assign(new Error('CERTIFICATE_INVALID'), { status: 403, code: 'CERTIFICATE_INVALID' })],
    ['PROOF_INVALID', 'AGENT_NET_UPGRADE_401', Object.assign(new Error('PROOF_INVALID'), { status: 401, code: 'PROOF_INVALID' })],
    ['DEVICE_UNKNOWN', 'AGENT_NET_UPGRADE_401', Object.assign(new Error('DEVICE_UNKNOWN'), { status: 401, code: 'DEVICE_UNKNOWN' })],
  ])('latches agentNetRefused without emitting device-removed when directory confirms %s', async (_label, upgradeError, directoryError) => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    const directory = vi.fn(async () => {
      throw directoryError;
    });
    const api = createFakeClient({
      connect: vi.fn(async () => {
        throw new Error(upgradeError);
      }),
      directory,
    });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));

    const emitSpy = vi.spyOn(AgentNetSocket.prototype, 'emit');
    const opened = await openAgentNetPrimarySocket(ctx, createOpenParams());
    expect(opened).toBeNull();
    expect(directory).toHaveBeenCalledTimes(1);
    expect(ctx.agentNetRefused).toBe(true);
    expect(ctx.agentNetRevokedIssue).toBeNull();
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(0);
    await vi.waitFor(() => expect(emitSpy).toHaveBeenCalledWith('close', 1006, ''));
    expect(emitSpy).not.toHaveBeenCalledWith('close', 4410, expect.anything());
  });

  it('latches agentNetRefused and emits agent-net-revoked once when directory confirms DEVICE_REVOKED', async () => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    const directory = vi.fn(async () => {
      throw Object.assign(new Error('DEVICE_REVOKED'), { status: 403, code: 'DEVICE_REVOKED' });
    });
    const api = createFakeClient({
      connect: vi.fn(async () => {
        throw new Error('AGENT_NET_UPGRADE_403');
      }),
      directory,
    });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));

    const opened = await openAgentNetPrimarySocket(ctx, createOpenParams());

    expect(opened).toBeNull();
    expect(directory).toHaveBeenCalledOnce();
    expect(ctx.agentNetRefused).toBe(true);
    expect(ctx.agentNetRevokedIssue).toMatchObject({
      kind: 'device-removed',
      detail: 'agent-net-revoked',
    });
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
  });

  it('ignores confirmed revocation when the open attempt was superseded mid-verification', async () => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    let current = true;
    let rejectDirectory!: (error: Error) => void;
    const directory = vi.fn(
      () =>
        new Promise<unknown[]>((_resolve, reject) => {
          rejectDirectory = reject;
        }),
    );
    const api = createFakeClient({
      connect: vi.fn(async () => {
        throw new Error('AGENT_NET_UPGRADE_403');
      }),
      directory,
    });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));

    const pending = openAgentNetPrimarySocket(ctx, createOpenParams(() => current));
    await vi.waitFor(() => expect(directory).toHaveBeenCalledOnce());
    current = false;
    rejectDirectory(Object.assign(new Error('DEVICE_REVOKED'), { status: 403, code: 'DEVICE_REVOKED' }));

    await expect(pending).resolves.toBeNull();
    expect(ctx.agentNetRefused).toBe(false);
    expect(ctx.agentNetRevokedIssue).toBeNull();
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(0);
  });

  it.each([
    ['HTTP 401', Object.assign(new Error('HTTP_401: Request failed (401)'), { status: 401, code: 'HTTP_401' })],
    ['HTTP 403', Object.assign(new Error('HTTP_403: Request failed (403)'), { status: 403, code: 'HTTP_403' })],
    ['UNAUTHORIZED', Object.assign(new Error('UNAUTHORIZED: Session expired'), { status: 401, code: 'UNAUTHORIZED' })],
    ['FORBIDDEN prose', Object.assign(new Error('FORBIDDEN: DEVICE_REVOKED mentioned in text'), { status: 403, code: 'FORBIDDEN' })],
    ['raw AGENT_NET_UPGRADE_401', new Error('AGENT_NET_UPGRADE_401')],
    ['raw AGENT_NET_UPGRADE_403', new Error('AGENT_NET_UPGRADE_403')],
    ['AGENT_NET_UPGRADE_UNCONFIRMED', new Error('AGENT_NET_UPGRADE_UNCONFIRMED')],
  ])('does not latch agentNetRefused on %s during primary socket init', async (_label, failure) => {
    stubWasmFetch();
    const ctx = createTestContext();
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => {
      throw failure;
    });

    await expect(openAgentNetPrimarySocket(ctx, createOpenParams())).resolves.toBeNull();
    expect(ctx.agentNetRefused).toBe(false);
    expect(ctx.agentNetRevokedIssue).toBeNull();
  });

  it('latches agentNetRefused and revokes issue on explicit DEVICE_REVOKED during primary socket init', async () => {
    stubWasmFetch();
    const ctx = createTestContext();
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => {
      throw Object.assign(new Error('DEVICE_REVOKED: revoked'), {
        status: 403,
        code: 'DEVICE_REVOKED',
      });
    });

    await expect(openAgentNetPrimarySocket(ctx, createOpenParams())).resolves.toBeNull();
    expect(ctx.agentNetRefused).toBe(true);
    expect(ctx.agentNetRevokedIssue).toMatchObject({
      kind: 'device-removed',
      detail: 'agent-net-revoked',
    });
  });

  it('latches agentNetRefused and emits agent-net-reenrollment-required on DEVICE_REENROLLMENT_REQUIRES_APPROVAL during primary socket init', async () => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => {
      throw Object.assign(new Error('DEVICE_REENROLLMENT_REQUIRES_APPROVAL: approval required'), {
        status: 403,
        code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL',
      });
    });

    await expect(openAgentNetPrimarySocket(ctx, createOpenParams())).resolves.toBeNull();
    expect(ctx.agentNetRefused).toBe(true);
    expect(ctx.agentNetRevokedIssue).toMatchObject({
      kind: 'device-removed',
      detail: 'agent-net-reenrollment-required',
    });
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
  });

  it('latches agentNetRefused and emits agent-net-revoked on confirmed AGENT_NET_CLOSED_4410 callback', async () => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    const api = createFakeClient({
      connect: vi.fn(),
      directory: vi.fn(async () => []),
    });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));
    const openSpy = vi
      .spyOn(AgentNetSocket, 'openWithBindings')
      .mockResolvedValue(createFakeOpenedSocket());

    await openAgentNetPrimarySocket(ctx, createOpenParams());
    const fallback = openSpy.mock.calls[0][0].onIdentityRefused?.('AGENT_NET_CLOSED_4410');

    expect(fallback).toBe(true);
    expect(ctx.agentNetRefused).toBe(true);
    expect(ctx.agentNetRevokedIssue).toMatchObject({
      kind: 'device-removed',
      detail: 'agent-net-revoked',
    });
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
  });

  it.each([
    ['confirmed revocation', 403, JSON.stringify({ error: { code: 'DEVICE_REVOKED', message: 'revoked' } }), 'agent-net-revoked'],
    ['reenrollment approval required', 403, JSON.stringify({ error: { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', message: 'approval required' } }), 'agent-net-reenrollment-required'],
    ['bare HTTP 403', 403, JSON.stringify({ error: { code: 'FORBIDDEN', message: 'edge denied' } }), null],
    ['bare HTTP 401', 401, JSON.stringify({}), null],
    ['HTTP 503 outage', 503, 'unavailable', null],
  ] as const)(
    'verifies opaque createProxiedBinarySocket handshake failure via directory (%s)',
    async (_label, directoryStatus, directoryBody, expectedIssueDetail) => {
      installOpaqueFailingWebSocket();
      let directoryCalls = 0;
      const upstreamFetch = vi.fn(async () => {
        directoryCalls += 1;
        return new Response(directoryBody, {
          status: directoryStatus,
          headers: { 'content-type': directoryBody.startsWith('{') ? 'application/json' : 'text/plain' },
        });
      }) as unknown as typeof fetch;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/core.wasm')) {
          return new Response(MINIMAL_WASM_BYTES, {
            status: 200,
            headers: { 'content-type': 'application/wasm' },
          });
        }
        if (url === '/proxy/ws-ticket') {
          return new Response(JSON.stringify({ ticketId: 'ticket-1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const request = new Request(input, init);
        return handleUpstreamProxyRequest(request, new URL(request.url), upstreamFetch);
      }) as unknown as typeof fetch;
      globalThis.fetch = fetchMock;
      const events: BrowserControllerEvent[] = [];
      const ctx = createTestContext(events);
      const api = createProxiedPortableClient(fetchMock);
      ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
        api,
        identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
      }));

      const opened = await openAgentNetPrimarySocket(ctx, createOpenParams());

      expect(opened).toBeNull();
      expect(directoryCalls).toBe(1);
      expect(ctx.agentNetRefused).toBe(expectedIssueDetail !== null);
      if (expectedIssueDetail !== null) {
        expect(ctx.agentNetRevokedIssue).toMatchObject({
          kind: 'device-removed',
          detail: expectedIssueDetail,
        });
        expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
      } else {
        expect(ctx.agentNetRevokedIssue).toBeNull();
        expect(events.filter((event) => event.type === 'issue')).toHaveLength(0);
      }
    },
  );

  it('ignores opaque handshake directory revocation when the attempt is superseded mid-probe', async () => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    let current = true;
    let rejectDirectory!: (error: Error) => void;
    const directory = vi.fn(
      () =>
        new Promise<unknown[]>((_resolve, reject) => {
          rejectDirectory = reject;
        }),
    );
    const api = createFakeClient({
      connect: vi.fn(async () => {
        throw new Error('AGENT_NET_SOCKET_ERROR');
      }),
      directory,
    });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));

    const pending = openAgentNetPrimarySocket(ctx, createOpenParams(() => current));
    await vi.waitFor(() => expect(directory).toHaveBeenCalledOnce());
    current = false;
    rejectDirectory(Object.assign(new Error('DEVICE_REVOKED'), { status: 403, code: 'DEVICE_REVOKED' }));

    await expect(pending).resolves.toBeNull();
    expect(ctx.agentNetRefused).toBe(false);
    expect(ctx.agentNetRevokedIssue).toBeNull();
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(0);
  });

  it('probes directory on opaque reconnect failures for an opened socket and closes with 1006 only when revoked', async () => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    const directory = vi
      .fn<() => Promise<unknown[]>>()
      .mockRejectedValueOnce(
        Object.assign(new Error('AGENT_NET_REQUEST_FAILED'), {
          status: 403,
          code: 'AGENT_NET_REQUEST_FAILED',
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('DEVICE_REVOKED'), {
          status: 403,
          code: 'DEVICE_REVOKED',
        }),
      );
    const api = createFakeClient({ connect: vi.fn(), directory });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));
    const fakeSocket = createFakeOpenedSocket(false);
    const openSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockResolvedValue(fakeSocket);

    await openAgentNetPrimarySocket(ctx, createOpenParams());
    const opts = openSpy.mock.calls[0][0];

    opts.onRelayConnectFailed?.('AGENT_NET_SOCKET_ERROR', 1, 500);
    await vi.waitFor(() => expect(directory).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.agentNetRefused).toBe(false);
    expect(ctx.agentNetSocket).toBe(fakeSocket);
    expect(fakeSocket.close).not.toHaveBeenCalled();

    opts.onRelayConnectFailed?.('AGENT_NET_SOCKET_ERROR', 2, 1_000);
    expect(directory).toHaveBeenCalledTimes(1);

    opts.onRelayConnected?.(3);
    opts.onRelayConnectFailed?.('AGENT_NET_SOCKET_ERROR', 1, 500);
    await vi.waitFor(() => expect(ctx.agentNetRefused).toBe(true));
    expect(directory).toHaveBeenCalledTimes(2);
    expect(ctx.agentNetSocket).toBeNull();
    expect(fakeSocket.close).toHaveBeenCalledWith(1006);
    expect(ctx.agentNetRevokedIssue).toMatchObject({
      kind: 'device-removed',
      detail: 'agent-net-revoked',
    });
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
  });

  it('probes directory on opaque reconnect failures and emits agent-net-reenrollment-required when approval is required', async () => {
    stubWasmFetch();
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    const directory = vi.fn(async () => {
      throw Object.assign(new Error('DEVICE_REENROLLMENT_REQUIRES_APPROVAL'), {
        status: 403,
        code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL',
      });
    });
    const api = createFakeClient({ connect: vi.fn(), directory });
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));
    const fakeSocket = createFakeOpenedSocket(false);
    const openSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockResolvedValue(fakeSocket);

    await openAgentNetPrimarySocket(ctx, createOpenParams());
    openSpy.mock.calls[0][0].onRelayConnectFailed?.('AGENT_NET_SOCKET_ERROR', 1, 500);

    await vi.waitFor(() => expect(ctx.agentNetRefused).toBe(true));
    expect(directory).toHaveBeenCalledOnce();
    expect(ctx.agentNetSocket).toBeNull();
    expect(fakeSocket.close).toHaveBeenCalledWith(1006);
    expect(ctx.agentNetRevokedIssue).toMatchObject({
      kind: 'device-removed',
      detail: 'agent-net-reenrollment-required',
    });
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
  });

  it.each([
    ['AGENT_NET_CLOSED_4401', false],
    ['AGENT_NET_CLOSED_4403', false],
    ['AGENT_NET_CLOSED_4410', true],
  ] as const)(
    'latches agentNetRefused on pre-hello %s relay close',
    async (message, expectsRevokedIssue) => {
      stubWasmFetch();
      const events: BrowserControllerEvent[] = [];
      const ctx = createTestContext(events);
      const api = createFakeClient({
        connect: vi.fn(async () => {
          throw new Error(message);
        }),
        directory: vi.fn(async () => []),
      });
      ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
        api,
        identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
      }));

      await expect(openAgentNetPrimarySocket(ctx, createOpenParams())).resolves.toBeNull();
      expect(ctx.agentNetRefused).toBe(true);
      if (expectsRevokedIssue) {
        expect(ctx.agentNetRevokedIssue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-revoked',
        });
        expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
      } else {
        expect(ctx.agentNetRevokedIssue).toBeNull();
        expect(events.filter((event) => event.type === 'issue')).toHaveLength(0);
      }
    },
  );

  it.each([
    ['AGENT_NET_CLOSED_4401', false],
    ['AGENT_NET_CLOSED_4403', false],
    ['AGENT_NET_CLOSED_4410', true],
  ] as const)(
    'latches agentNetRefused and closes socket with 1006 on pre-hello %s during relay reconnect',
    async (reason, expectsRevokedIssue) => {
      stubWasmFetch();
      const events: BrowserControllerEvent[] = [];
      const ctx = createTestContext(events);
      const directory = vi.fn(async () => []);
      const api = createFakeClient({ connect: vi.fn(), directory });
      ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
        api,
        identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
      }));
      const fakeSocket = createFakeOpenedSocket(false);
      const openSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockResolvedValue(fakeSocket);

      await openAgentNetPrimarySocket(ctx, createOpenParams());
      openSpy.mock.calls[0][0].onRelayConnectFailed?.(reason, 1, 500);

      expect(directory).not.toHaveBeenCalled();
      expect(ctx.agentNetRefused).toBe(true);
      expect(ctx.agentNetSocket).toBeNull();
      expect(fakeSocket.close).toHaveBeenCalledWith(1006);
      if (expectsRevokedIssue) {
        expect(ctx.agentNetRevokedIssue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-revoked',
        });
        expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
      } else {
        expect(ctx.agentNetRevokedIssue).toBeNull();
        expect(events.filter((event) => event.type === 'issue')).toHaveLength(0);
      }
    },
  );
});

describe('openAgentNetPrimarySocket clock skew retry', () => {
  const SKEW_MS = 5 * 60_000;

  function setup(
    opts: {
      skewMs?: number;
      directory?: () => Response;
      onSocket?: (index: number, socket: { fail: () => void; hello: () => void }) => void;
    } = {},
  ) {
    const signedAt: number[] = [];
    const sockets: Array<{ readyState: number }> = [];
    let directoryCalls = 0;
    const directory =
      opts.directory ??
      (() => new Response(JSON.stringify({ rootPublicKey: 'root-key', devices: [] }), { status: 200 }));
    const upstreamFetch = vi.fn(async () => {
      directoryCalls += 1;
      const response = directory();
      response.headers.set('content-type', 'application/json');
      response.headers.set('date', new Date(Date.now() + (opts.skewMs ?? 0)).toUTCString());
      return response;
    }) as unknown as typeof fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/core.wasm')) {
        return new Response(MINIMAL_WASM_BYTES, {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        });
      }
      if (url === '/proxy/ws-ticket') {
        const { authorization } = JSON.parse(String(init?.body)) as { authorization: string };
        const envelope = JSON.parse(
          Buffer.from(authorization.replace('AgentNet ', ''), 'base64url').toString(),
        ) as { proof: { at: number } };
        signedAt.push(envelope.proof.at - Date.now());
        return new Response(JSON.stringify({ ticketId: 'ticket-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const request = new Request(input, init);
      return handleUpstreamProxyRequest(request, new URL(request.url), upstreamFetch);
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    class ScriptedWebSocket {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 0;
      bufferedAmount = 0;
      binaryType = 'arraybuffer';
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number }) => void) | null = null;
      constructor() {
        const index = sockets.push(this) - 1;
        const fail = () => {
          this.readyState = 3;
          this.onerror?.();
          this.onclose?.({ code: 1006 });
        };
        const hello = () => {
          this.readyState = 1;
          this.onopen?.();
          this.onmessage?.({
            data: JSON.stringify({
              type: 'hello',
              protocolVersion: 2,
              deviceId: 'web-self',
              devices: [],
              delegations: [],
            }),
          });
        };
        queueMicrotask(() => (opts.onSocket ?? ((_index, socket) => socket.fail()))(index, { fail, hello }));
      }
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = ScriptedWebSocket as unknown as typeof WebSocket;

    const ctx = createTestContext();
    const api = createProxiedPortableClient(fetchMock);
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => ({
      api,
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) } as never,
    }));
    return { ctx, api, sockets, signedAt, directoryCalls: () => directoryCalls };
  }

  function connectOnlyOpen(opened: AgentNetSocket) {
    return vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async (options) => {
      const uplink = await options.client.connect();
      vi.mocked(opened.close).mockImplementation(() => uplink.close());
      return opened;
    });
  }

  it('reopens once with corrected time when the opaque failure came from clock skew', async () => {
    const opened = createFakeOpenedSocket(true);
    const openSpy = connectOnlyOpen(opened);
    const run = setup({
      skewMs: SKEW_MS,
      onSocket: (index, socket) => (index === 0 ? socket.fail() : socket.hello()),
    });

    await expect(openAgentNetPrimarySocket(run.ctx, createOpenParams())).resolves.toBe(opened);

    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(run.signedAt).toHaveLength(2);
    expect(Math.abs(run.signedAt[0]!)).toBeLessThan(5_000);
    expect(Math.abs(run.signedAt[1]! - SKEW_MS)).toBeLessThan(5_000);
    expect(run.directoryCalls()).toBe(1);
    expect(run.ctx.agentNetSocket).toBe(opened);
    expect(run.ctx.agentNetRefused).toBe(false);
    expect(run.sockets[1]!.readyState).toBe(1);
    opened.close();
  });

  it('falls back after the corrected attempt also fails', async () => {
    const run = setup({ skewMs: SKEW_MS });

    await expect(openAgentNetPrimarySocket(run.ctx, createOpenParams())).resolves.toBeNull();

    expect(run.sockets).toHaveLength(2);
    expect(run.ctx.agentNetSocket).toBeNull();
    expect(run.ctx.agentNetRefused).toBe(false);
  });

  it('never retries twice even when the server clock keeps moving', async () => {
    let skewMs = 0;
    const run = setup({
      get skewMs() {
        skewMs += SKEW_MS;
        return skewMs;
      },
    });

    await expect(openAgentNetPrimarySocket(run.ctx, createOpenParams())).resolves.toBeNull();

    expect(run.sockets).toHaveLength(2);
  });

  it('does not retry an opaque failure without clock skew', async () => {
    const run = setup();

    await expect(openAgentNetPrimarySocket(run.ctx, createOpenParams())).resolves.toBeNull();

    expect(run.sockets).toHaveLength(1);
    expect(run.directoryCalls()).toBe(1);
  });

  it.each(['DEVICE_REVOKED', 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'])(
    'does not retry a %s refusal even when the clock was skewed',
    async (code) => {
      const run = setup({
        skewMs: SKEW_MS,
        directory: () => new Response(JSON.stringify({ error: { code, message: code } }), { status: 403 }),
      });

      await expect(openAgentNetPrimarySocket(run.ctx, createOpenParams())).resolves.toBeNull();

      expect(run.api.clockOffsetMs()).toBeGreaterThan(SKEW_MS - 5_000);
      expect(run.sockets).toHaveLength(1);
      expect(run.ctx.agentNetRefused).toBe(true);
    },
  );

  it('does not reopen when superseded during the directory probe', async () => {
    let current = true;
    const run = setup({
      skewMs: SKEW_MS,
      directory: () => {
        current = false;
        return new Response(JSON.stringify({ rootPublicKey: 'root-key', devices: [] }), { status: 200 });
      },
    });

    await expect(
      openAgentNetPrimarySocket(run.ctx, createOpenParams(() => current)),
    ).resolves.toBeNull();

    expect(run.sockets).toHaveLength(1);
  });

  it('leaves no open socket when superseded during the corrected attempt', async () => {
    let current = true;
    const opened = createFakeOpenedSocket(true);
    connectOnlyOpen(opened);
    const run = setup({
      skewMs: SKEW_MS,
      onSocket: (index, socket) => {
        if (index === 0) {
          socket.fail();
          return;
        }
        current = false;
        socket.hello();
      },
    });

    await expect(
      openAgentNetPrimarySocket(run.ctx, createOpenParams(() => current)),
    ).resolves.toBeNull();

    expect(run.sockets).toHaveLength(2);
    expect(run.sockets.every((socket) => socket.readyState === 3)).toBe(true);
    expect(opened.close).toHaveBeenCalledOnce();
    expect(run.ctx.agentNetSocket).toBeNull();
  });
});

describe('uploadControllerAttachment enrollment refusal handling', () => {
  it.each([
    ['HTTP 401', Object.assign(new Error('HTTP_401: Request failed (401)'), { status: 401, code: 'HTTP_401' })],
    ['HTTP 403', Object.assign(new Error('HTTP_403: Request failed (403)'), { status: 403, code: 'HTTP_403' })],
    ['UNAUTHORIZED', Object.assign(new Error('UNAUTHORIZED: Session expired'), { status: 401, code: 'UNAUTHORIZED' })],
    ['FORBIDDEN prose', Object.assign(new Error('FORBIDDEN: DEVICE_REENROLLMENT_REQUIRES_APPROVAL'), { status: 403, code: 'FORBIDDEN' })],
  ])('rethrows ambiguous %s without latching agentNetRefused', async (_label, failure) => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const ctx = createTestContext();
    ctx.client = {} as never;
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => {
      throw failure;
    });
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });

    await expect(uploadControllerAttachment(ctx, 'peer-1', file)).rejects.toBe(failure);
    expect(ctx.agentNetRefused).toBe(false);
    expect(ctx.agentNetRevokedIssue).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['DEVICE_REVOKED', 'agent-net-revoked'],
    ['DEVICE_REENROLLMENT_REQUIRES_APPROVAL', 'agent-net-reenrollment-required'],
  ] as const)('latches agentNetRefused and falls back to legacy upload on explicit %s', async (code, expectedDetail) => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ key: 'dl/legacy/note.txt' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ) as unknown as typeof fetch;
    const events: BrowserControllerEvent[] = [];
    const ctx = createTestContext(events);
    ctx.client = {} as never;
    ctx.ensureAgentNetMemberSingleFlight = vi.fn(async () => {
      throw Object.assign(new Error(`${code}: refused`), { status: 403, code });
    });
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });

    const uploaded = await uploadControllerAttachment(ctx, 'peer-1', file);

    expect(extractAttachmentOssKey(uploaded.path)).toBe('dl/legacy/note.txt');
    expect(ctx.agentNetRefused).toBe(true);
    expect(ctx.agentNetRevokedIssue).toMatchObject({
      kind: 'device-removed',
      detail: expectedDetail,
    });
    expect(events.filter((event) => event.type === 'issue')).toHaveLength(1);
  });
});

describe('officialFetch refusal codes via upstream proxy', () => {
  it.each([
    [403, JSON.stringify({ error: { code: 'DEVICE_REVOKED', message: 'revoked' } }), 'DEVICE_REVOKED', 'revoked'],
    [403, JSON.stringify({ code: 'DEVICE_REVOKED', message: 'revoked' }), 'DEVICE_REVOKED', 'revoked'],
    [403, JSON.stringify({ error: { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', message: 'approval' } }), 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', 'reenrollment-required'],
    [403, JSON.stringify({ code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', message: 'approval' }), 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', 'reenrollment-required'],
    [403, JSON.stringify({ error: { code: 'FORBIDDEN', message: 'blocked' } }), 'FORBIDDEN', null],
    [403, '<html>Forbidden</html>', 'HTTP_403', null],
    [401, JSON.stringify({}), 'HTTP_401', null],
  ] as const)('forwards HTTP %i body (%s) and expects %s (%s)', async (status, body, expectedCode, expectedRefusal) => {
    const upstreamFetch = vi.fn(
      async () =>
        new Response(body, {
          status,
          headers: { 'content-type': body.startsWith('{') ? 'application/json' : 'text/html' },
        }),
    ) as unknown as typeof fetch;
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return handleUpstreamProxyRequest(request, new URL(request.url), upstreamFetch);
    }) as unknown as typeof fetch;
    const ctx = createTestContext();

    let caught: unknown;
    try {
      await officialFetch(ctx, 'agent-net', '/api/agent-net/enroll', { method: 'POST', body: {} });
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ code: expectedCode, status });
    expect(classifyAgentNetExplicitRefusal(caught)).toBe(expectedRefusal);
  });
});

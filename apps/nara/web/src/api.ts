import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import { browserRuntime, type NaraRuntimeEvent } from './net/browserRuntime';
import type {
  AppStateResponse,
  PendingSsoLogin,
  RunnerDevice,
  RunnerMetaResponse,
  SsoDiscovery,
  ThreadMessagesResponse,
  ThreadsResponse,
} from './types';

export type { NaraRuntimeEvent };

export const api = {
  getState: (): Promise<AppStateResponse> => browserRuntime.bootstrap(),

  setRegion: (region: AuthRegion): Promise<AppStateResponse> => browserRuntime.setRegion(region),

  getProviders: (): Promise<ProviderConfig> => browserRuntime.getProviders(),

  startSocial: (provider: SocialProvider): Promise<PendingSsoLogin> =>
    browserRuntime.startSocial(provider),

  requestCode: (kind: 'email' | 'phone', identifier: string, captchaToken?: string): Promise<void> =>
    browserRuntime.requestCode(kind, identifier, captchaToken),

  verifyCode: (kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin> =>
    browserRuntime.verifyCode(kind, identifier, code),

  discoverSso: (org: string): Promise<SsoDiscovery> => browserRuntime.discoverSso(org),

  startSso: (org: string, connectionId?: string): Promise<PendingSsoLogin> =>
    browserRuntime.startSso(org, connectionId),

  getSsoStatus: async (loginId: string): Promise<PendingSsoLogin> => browserRuntime.getSsoStatus(loginId),

  selectSsoAccount: (loginId: string, accountId: string): Promise<PendingSsoLogin> =>
    browserRuntime.selectAccount(loginId, accountId),

  requestSsoCode: async (loginId: string): Promise<{ ok: boolean }> => {
    await browserRuntime.requestSsoCode(loginId);
    return { ok: true };
  },

  verifySsoCode: (loginId: string, code: string): Promise<PendingSsoLogin> =>
    browserRuntime.verifySsoCode(loginId, code),

  logout: async (): Promise<{ ok: boolean }> => {
    await browserRuntime.logout();
    return { ok: true };
  },

  listThreads: (
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
  ): Promise<ThreadsResponse> => browserRuntime.listThreads(status, limit, executorId),

  createThread: (payload: {
    executorId: string;
    workingDir?: string;
    agentKind?: string;
    model?: string;
    prompt?: string;
  }): Promise<{ threadId: string | null; executorId: string; sessionId: string }> =>
    browserRuntime.createThread(payload),

  getThreadMessages: (threadId: string, limit = 80): Promise<ThreadMessagesResponse> =>
    browserRuntime.getThreadMessages(threadId, limit),

  subscribeThread: async (threadId: string, previousThreadId?: string | null): Promise<{ ok: boolean }> => {
    await browserRuntime.subscribeThread(threadId, previousThreadId);
    return { ok: true };
  },

  sendMessage: async (
    threadId: string,
    text: string,
    mode: 'send' | 'steer' | 'enqueue' = 'send',
  ): Promise<{ ok: boolean }> => {
    await browserRuntime.sendMessage(threadId, text, mode);
    return { ok: true };
  },

  abortThread: async (threadId: string): Promise<{ ok: boolean }> => {
    await browserRuntime.abortThread(threadId);
    return { ok: true };
  },

  archiveThread: async (
    threadId: string,
    status: 'active' | 'archived' = 'archived',
  ): Promise<{ ok: boolean }> => {
    await browserRuntime.archiveThread(threadId, status);
    return { ok: true };
  },

  listRunners: (): Promise<{ runners: RunnerDevice[] }> => browserRuntime.listRunners(),

  getRunnerMeta: (deviceId: string): Promise<RunnerMetaResponse> => browserRuntime.getRunnerMeta(deviceId),

  resolveInteraction: async (
    executorId: string,
    requestId: string,
    decision: unknown,
  ): Promise<{ ok: boolean }> => {
    await browserRuntime.resolveInteraction(executorId, requestId, decision);
    return { ok: true };
  },

  subscribeEvents: (listener: (event: NaraRuntimeEvent) => void): (() => void) =>
    browserRuntime.onEvent(listener),
};

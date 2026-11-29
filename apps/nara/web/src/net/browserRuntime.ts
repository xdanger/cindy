/**
 * Unified browser-direct runtime wiring `BrowserAuth`, `BrowserNaraController`,
 * and `BrowserThreadAggregator` into one event-emitting facade for the React UI.
 */
import type { Topic } from '@cindy/device-link';
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import { BrowserAuth } from './browserAuth';
import { BrowserNaraController, type BrowserControllerEvent } from './browserController';
import { BrowserThreadAggregator, makeThreadKey, parseThreadKey } from './threads';
import type {
  AppStateResponse,
  AuthState,
  PendingSsoLogin,
  RunnerDevice,
  RunnerMetaResponse,
  SsoDiscovery,
  ThreadMessagesResponse,
  ThreadsResponse,
} from '../types';

export type NaraRuntimeEvent =
  | { type: 'auth'; data: AuthState }
  | BrowserControllerEvent;

class BrowserNaraRuntime {
  readonly auth = new BrowserAuth();
  readonly controller = new BrowserNaraController(this.auth);
  readonly aggregator = new BrowserThreadAggregator(this.controller);
  private listeners = new Set<(event: NaraRuntimeEvent) => void>();
  private bootstrapped: Promise<AppStateResponse> | null = null;

  constructor() {
    this.auth.onChange((state) => {
      this.emit({ type: 'auth', data: state });
      if (state.authenticated) {
        void this.controller.start();
      } else {
        this.aggregator.clear();
        void this.controller.stop();
      }
    });

    this.controller.onEvent((ev) => {
      if (ev.type === 'remote-push' && ev.data && typeof ev.data === 'object') {
        const push = ev.data as { deviceId: string; channel: string; payload: unknown };
        this.aggregator.applyRemotePush(push.deviceId, push.channel, push.payload);
      } else if (ev.type === 'presence' && ev.data && typeof ev.data === 'object') {
        const snap = ev.data as { deviceId?: string; online?: boolean; remoteControlEnabled?: boolean };
        if (snap.deviceId) {
          this.aggregator.markExecutorOnline(snap.deviceId, Boolean(snap.online && snap.remoteControlEnabled));
        }
      }
      this.emit(ev);
    });
  }

  onEvent(listener: (event: NaraRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: NaraRuntimeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // isolate listener errors
      }
    }
  }

  async bootstrap(): Promise<AppStateResponse> {
    if (!this.bootstrapped) {
      this.bootstrapped = (async () => {
        await this.auth.restoreSession();
        if (this.auth.getState().authenticated) {
          void this.controller.start();
        }
        return this.getStateSnapshot();
      })();
    }
    return this.bootstrapped;
  }

  getStateSnapshot(): AppStateResponse {
    const endpoints = this.auth.getPublicEndpoints();
    return {
      auth: this.auth.getState(),
      controller: this.controller.getStatusSnapshot(),
      credentialStorageMode: 'browser',
      endpoints: {
        region: this.auth.getRegion(),
        authApiBaseUrl: endpoints.authApiBaseUrl,
        agentNetApiBaseUrl: endpoints.agentNetApiBaseUrl,
        deviceLinkApiBaseUrl: endpoints.deviceLinkApiBaseUrl,
      },
    };
  }

  async setRegion(region: AuthRegion): Promise<AppStateResponse> {
    this.aggregator.clear();
    await this.controller.stop();
    await this.auth.setRegion(region);
    if (this.auth.getState().authenticated) {
      void this.controller.start();
    }
    return this.getStateSnapshot();
  }

  getProviders(): Promise<ProviderConfig> {
    return this.auth.getProviders();
  }

  startSocial(provider: SocialProvider): Promise<PendingSsoLogin> {
    return this.auth.startSocialLogin(provider);
  }

  discoverSso(org: string): Promise<SsoDiscovery> {
    return this.auth.discoverSso(org);
  }

  startSso(org: string, connectionId?: string): Promise<PendingSsoLogin> {
    return this.auth.startSsoLogin({ org, connectionId });
  }

  getSsoStatus(loginId: string): PendingSsoLogin {
    const pending = this.auth.getPendingLogin(loginId);
    if (!pending) throw new Error('登录会话已过期');
    return pending;
  }

  requestCode(kind: 'email' | 'phone', identifier: string, captchaToken?: string): Promise<void> {
    return this.auth.requestVerificationCode(kind, identifier, captchaToken);
  }

  verifyCode(kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin> {
    return this.auth.verifyLoginCode(kind, identifier, code);
  }

  selectAccount(loginId: string, accountId: string): Promise<PendingSsoLogin> {
    return this.auth.selectAccount(loginId, accountId);
  }

  requestSsoCode(loginId: string): Promise<void> {
    return this.auth.requestSsoVerificationCode(loginId);
  }

  verifySsoCode(loginId: string, code: string): Promise<PendingSsoLogin> {
    return this.auth.verifySsoCode(loginId, code);
  }

  async logout(): Promise<void> {
    this.aggregator.clear();
    await this.auth.logout();
  }

  listThreads(
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
  ): Promise<ThreadsResponse> {
    return this.aggregator.syncAll({ status, limitPerRunner: limit, executorId });
  }

  async createThread(payload: {
    executorId: string;
    workingDir?: string;
    agentKind?: string;
    model?: string;
    prompt?: string;
  }): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
    const executorId = payload.executorId.trim();
    if (!executorId) throw new Error('请选择要运行任务的设备');
    const workingDir = payload.workingDir?.trim() ?? '';
    const agentKind = payload.agentKind?.trim() || 'claude-code';
    const model = payload.model?.trim() || undefined;
    const firstPrompt = payload.prompt?.trim() ?? '';

    const createPayload = {
      agentKind,
      ...(model ? { model } : {}),
      ...(workingDir ? { workingDir, workspaceKind: 'project' } : { workspaceKind: 'dialogue' }),
    };
    const created = (await this.controller.invoke<Record<string, unknown>>(executorId, 'maker:create-session', [
      createPayload,
    ])) as Record<string, unknown>;
    const sessionId =
      (typeof created?.sessionId === 'string' && created.sessionId) ||
      (typeof created?.id === 'string' && created.id) ||
      '';
    if (sessionId && firstPrompt) {
      await this.controller.subscribe(executorId, ['sessions', `session:${sessionId}` as Topic]).catch(() => undefined);
      await this.controller.invoke(executorId, 'maker:send', [sessionId, firstPrompt]);
    }
    return {
      threadId: sessionId ? makeThreadKey(executorId, sessionId) : null,
      executorId,
      sessionId,
    };
  }

  async getThreadMessages(threadId: string, limit = 80): Promise<ThreadMessagesResponse> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const { executorId, sessionId } = parsed;
    const opts = { limit: Math.min(Math.max(1, limit), 100) };
    const [messages, session, pendingInteractions, inTurn] = await Promise.all([
      this.controller.invoke(executorId, 'local-db:messages:list', [sessionId, opts]),
      this.controller.invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId]).catch(() => null),
      this.controller.invoke<ThreadMessagesResponse['pendingInteractions']>(executorId, 'maker:get-pending-interactions', [sessionId]).catch(() => []),
      this.controller.invoke<boolean>(executorId, 'maker:session-in-turn', [sessionId]).catch(() => false),
    ]);
    return {
      threadId,
      executorId,
      sessionId,
      session,
      messages,
      pendingInteractions,
      inTurn,
    };
  }

  async subscribeThread(threadId: string, previousThreadId?: string | null): Promise<void> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    if (previousThreadId && previousThreadId !== threadId) {
      const prevParsed = parseThreadKey(previousThreadId);
      if (prevParsed) {
        await this.controller
          .unsubscribe(prevParsed.executorId, [`session:${prevParsed.sessionId}` as Topic])
          .catch(() => undefined);
      }
    }
    await this.controller.subscribe(parsed.executorId, ['sessions', `session:${parsed.sessionId}` as Topic]);
  }

  async sendMessage(threadId: string, text: string, mode: 'send' | 'steer' | 'enqueue' = 'send'): Promise<void> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    const trimmed = text.trim();
    if (!trimmed) throw new Error('消息内容不能为空');
    if (mode === 'steer') {
      await this.controller.invoke(parsed.executorId, 'maker:steer', [parsed.sessionId, trimmed]);
      return;
    }
    if (mode === 'enqueue') {
      await this.controller.invoke(parsed.executorId, 'maker:input:enqueue', [
        parsed.sessionId,
        { text: trimmed },
        { source: 'nara' },
      ]);
      return;
    }
    await this.controller.invoke(parsed.executorId, 'maker:send', [parsed.sessionId, trimmed]);
  }

  async abortThread(threadId: string): Promise<void> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    await this.controller.invoke(parsed.executorId, 'maker:abort-session', [parsed.sessionId]);
  }

  async archiveThread(threadId: string, status: 'active' | 'archived' = 'archived'): Promise<void> {
    const parsed = parseThreadKey(threadId);
    if (!parsed) throw new Error('Invalid thread id');
    await this.controller.invoke(parsed.executorId, 'local-db:sessions:patch', [parsed.sessionId, { status }]);
  }

  async listRunners(): Promise<{ runners: RunnerDevice[] }> {
    const runners = await this.controller.listDevices();
    return { runners };
  }

  async getRunnerMeta(deviceId: string): Promise<RunnerMetaResponse> {
    const [workdirs, agents, providers] = await Promise.all([
      this.controller.invoke<unknown[]>(deviceId, 'local-db:recent-workdirs:list', []).catch(() => []),
      this.controller.invoke<unknown[]>(deviceId, 'maker:list-available-agents', []).catch(() => []),
      this.controller.invoke<unknown[]>(deviceId, 'maker:provider:list', []).catch(() => []),
    ]);
    return { workdirs, agents, providers };
  }

  async resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void> {
    await this.controller.invoke(executorId, 'maker:resolve-interaction', [requestId, decision]);
  }
}

export const browserRuntime = new BrowserNaraRuntime();

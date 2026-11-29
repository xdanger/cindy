/**
 * Unified browser-direct runtime wiring `BrowserAuth`, `BrowserNaraController`,
 * and `BrowserThreadAggregator` into one event-emitting facade for the React UI.
 */
import type { Topic } from '@cindy/device-link';
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import { BrowserAuth } from './browserAuth';
import { randomUuid } from './browserCrypto';
import { BrowserNaraController, type BrowserControllerEvent } from './browserController';
import { TabConnectionLeader, type TabLeadershipState } from './tabLeader';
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
  | { type: 'tab-leadership'; data: TabLeadershipState }
  | BrowserControllerEvent;

export type SupportedQueuedAgentKind = 'claude-code' | 'codex' | 'pi' | 'acp';

export function normalizeQueuedAgentKind(raw: unknown): SupportedQueuedAgentKind {
  if (raw === 'claude-code' || raw === 'codex' || raw === 'pi' || raw === 'acp') {
    return raw;
  }
  return 'claude-code';
}

export interface QueuedMessagePayload {
  clientId: string;
  text: string;
  persistedContent: string;
  model: string;
  effort: string;
  permissionMode: string;
  workingDir: string;
  chatMessage: {
    clientId: string;
    role: 'user';
    content: string;
    createdAt: string;
  };
  createOpts: {
    agentKind: SupportedQueuedAgentKind;
    workingDir: string;
    model: string;
    permissionMode: string;
  };
}

export function buildQueuedMessagePayload(opts: {
  text: string;
  agentKind?: unknown;
  workingDir?: unknown;
  model?: unknown;
  clientId?: string;
  createdAt?: string;
}): QueuedMessagePayload {
  const trimmed = opts.text.trim();
  const clientId = opts.clientId && opts.clientId.trim() ? opts.clientId.trim() : randomUuid();
  const agentKind = normalizeQueuedAgentKind(opts.agentKind);
  const workingDir = typeof opts.workingDir === 'string' ? opts.workingDir : '';
  const model = typeof opts.model === 'string' ? opts.model : '';
  const createdAt = opts.createdAt ?? new Date().toISOString();
  return {
    clientId,
    text: trimmed,
    persistedContent: trimmed,
    model,
    effort: '',
    permissionMode: 'default',
    workingDir,
    chatMessage: {
      clientId,
      role: 'user',
      content: trimmed,
      createdAt,
    },
    createOpts: {
      agentKind,
      workingDir,
      model,
      permissionMode: 'default',
    },
  };
}

export class BrowserNaraRuntime {
  readonly auth = new BrowserAuth();
  readonly controller = new BrowserNaraController(this.auth);
  readonly aggregator = new BrowserThreadAggregator(this.controller);
  readonly tabLeader = new TabConnectionLeader();
  private listeners = new Set<(event: NaraRuntimeEvent) => void>();
  private initPromise: Promise<void> | null = null;

  constructor() {
    this.tabLeader.onChange((leadership) => {
      this.emit({ type: 'tab-leadership', data: leadership });
      if (!this.auth.getState().authenticated) return;
      if (leadership === 'leader') {
        void this.controller.start();
      } else {
        void this.controller.stop();
      }
    });

    this.auth.onChange((state) => {
      this.emit({ type: 'auth', data: state });
      if (state.authenticated) {
        const leadership = this.tabLeader.start();
        this.emit({ type: 'tab-leadership', data: leadership });
        if (leadership === 'leader') {
          void this.controller.start();
        }
      } else {
        this.tabLeader.dispose();
        this.aggregator.clear();
        void this.controller.stop();
      }
    });

    this.controller.onEvent((ev) => {
      if (ev.type === 'remote-push' && ev.data && typeof ev.data === 'object') {
        const push = ev.data as { deviceId: string; channel: string; payload: unknown };
        this.aggregator.applyRemotePush(push.deviceId, push.channel, push.payload);
      } else if (ev.type === 'presence' && ev.data && typeof ev.data === 'object') {
        const snap = ev.data as {
          deviceId?: string;
          online?: boolean;
          remoteControlEnabled?: boolean;
          becameConnectable?: boolean;
        };
        if (snap.deviceId) {
          this.aggregator.markExecutorOnline(snap.deviceId, Boolean(snap.online && snap.remoteControlEnabled), {
            becameConnectable: Boolean(snap.becameConnectable),
          });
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
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.auth.restoreSession();
        if (this.auth.getState().authenticated) {
          const leadership = this.tabLeader.start();
          this.emit({ type: 'tab-leadership', data: leadership });
          if (leadership === 'leader') {
            void this.controller.start();
          }
        }
      })().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
    return this.getStateSnapshot();
  }

  getTabLeadership(): TabLeadershipState {
    return this.tabLeader.getState();
  }

  claimTabLeadership(): void {
    this.tabLeader.start();
    this.tabLeader.claim();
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
    if (this.auth.getState().authenticated && this.tabLeader.getState() === 'leader') {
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
    force = false,
  ): Promise<ThreadsResponse> {
    return this.aggregator.syncAll({ status, limitPerRunner: limit, executorId, force });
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
    // Force re-subscribe for explicit thread opens so the host replays any active
    // in-flight `SESSION_SYNC_CHANNEL` streaming snapshot.
    await this.controller.subscribe(
      parsed.executorId,
      ['sessions', `session:${parsed.sessionId}` as Topic],
      { force: true },
    );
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
      const cached = this.aggregator.getCachedThread(threadId);
      let agentKind: unknown = cached?.agentKind;
      let workingDir: unknown = cached?.workingDir;
      let model: unknown = cached?.model;
      if (!cached || !agentKind) {
        const session = await this.controller
          .invoke<Record<string, unknown> | null>(parsed.executorId, 'local-db:sessions:get', [parsed.sessionId])
          .catch(() => null);
        if (session && typeof session === 'object') {
          agentKind = agentKind ?? session.agentKind;
          workingDir = workingDir ?? session.workingDir;
          model = model ?? session.model;
        }
      }
      const queued = buildQueuedMessagePayload({
        text: trimmed,
        agentKind,
        workingDir,
        model,
      });
      await this.controller.invoke(parsed.executorId, 'maker:input:enqueue', [
        parsed.sessionId,
        queued,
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
    let agentsLoadError: string | null = null;
    const [workdirs, agents, providers] = await Promise.all([
      this.controller.invoke<unknown[]>(deviceId, 'local-db:recent-workdirs:list', []).catch(() => []),
      this.controller.invoke<unknown[]>(deviceId, 'maker:list-available-agents', []).catch((err) => {
        agentsLoadError = err instanceof Error ? err.message : String(err);
        return [];
      }),
      this.controller.invoke<unknown[]>(deviceId, 'maker:provider:list', []).catch(() => []),
    ]);
    return { workdirs, agents, agentsLoadError, providers };
  }

  async resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void> {
    await this.controller.invoke(executorId, 'maker:resolve-interaction', [requestId, decision]);
  }
}

const hotGlobal = globalThis as { __naraBrowserRuntime?: BrowserNaraRuntime };
if (import.meta.hot && hotGlobal.__naraBrowserRuntime) {
  // Stop any previous HMR instance before starting a new one so two controllers
  // never fight over the same browser deviceId and trigger REPLACED reconnect storms.
  hotGlobal.__naraBrowserRuntime.tabLeader.dispose();
  void hotGlobal.__naraBrowserRuntime.controller.stop();
}

export const browserRuntime = new BrowserNaraRuntime();

if (import.meta.hot) {
  hotGlobal.__naraBrowserRuntime = browserRuntime;
  import.meta.hot.dispose(() => {
    browserRuntime.tabLeader.dispose();
    void browserRuntime.controller.stop();
  });
}

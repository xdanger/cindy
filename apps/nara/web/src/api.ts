import type {
  AppStateResponse,
  PendingSsoLogin,
  RunnerDevice,
  RunnerMetaResponse,
  SsoDiscovery,
  ThreadMessagesResponse,
  ThreadsResponse,
} from './types';

async function request<T>(url: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  getState: () => request<AppStateResponse>('/api/state'),

  discoverSso: (org: string) =>
    request<SsoDiscovery>('/api/auth/sso/discover', { method: 'POST', body: { org } }),

  startSso: (org: string, connectionId?: string) =>
    request<PendingSsoLogin>('/api/auth/sso/start', { method: 'POST', body: { org, connectionId } }),

  getSsoStatus: (loginId: string) =>
    request<PendingSsoLogin>(`/api/auth/sso/status?loginId=${encodeURIComponent(loginId)}`),

  selectSsoAccount: (loginId: string, accountId: string) =>
    request<PendingSsoLogin>('/api/auth/sso/select-account', {
      method: 'POST',
      body: { loginId, accountId },
    }),

  requestSsoCode: (loginId: string) =>
    request<{ ok: boolean }>('/api/auth/sso/request-code', { method: 'POST', body: { loginId } }),

  verifySsoCode: (loginId: string, code: string) =>
    request<PendingSsoLogin>('/api/auth/sso/verify-code', { method: 'POST', body: { loginId, code } }),

  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  listThreads: (status: 'active' | 'archived' = 'active', limit = 80) =>
    request<ThreadsResponse>(`/api/threads?status=${status}&limit=${limit}`),

  createThread: (payload: {
    executorId: string;
    workingDir?: string;
    agentKind?: string;
    model?: string;
    prompt?: string;
  }) =>
    request<{ threadId: string | null; executorId: string; sessionId: string }>('/api/threads', {
      method: 'POST',
      body: payload,
    }),

  getThreadMessages: (threadId: string, limit = 80) =>
    request<ThreadMessagesResponse>(`/api/threads/${encodeURIComponent(threadId)}/messages?limit=${limit}`),

  subscribeThread: (threadId: string, previousThreadId?: string | null) =>
    request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/subscribe`, {
      method: 'POST',
      body: { previousThreadId: previousThreadId ?? null },
    }),

  sendMessage: (threadId: string, text: string, mode: 'send' | 'steer' | 'enqueue' = 'send') =>
    request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/send`, {
      method: 'POST',
      body: { text, mode },
    }),

  abortThread: (threadId: string) =>
    request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/abort`, { method: 'POST' }),

  archiveThread: (threadId: string, status: 'active' | 'archived' = 'archived') =>
    request<{ ok: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/archive`, {
      method: 'POST',
      body: { status },
    }),

  listRunners: () => request<{ runners: RunnerDevice[] }>('/api/runners'),

  getRunnerMeta: (deviceId: string) =>
    request<RunnerMetaResponse>(`/api/runners/${encodeURIComponent(deviceId)}/meta`),

  resolveInteraction: (executorId: string, requestId: string, decision: unknown) =>
    request<{ ok: boolean }>(
      `/api/runners/${encodeURIComponent(executorId)}/interactions/${encodeURIComponent(requestId)}/resolve`,
      { method: 'POST', body: { decision } },
    ),
};

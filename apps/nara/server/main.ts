import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Topic } from '@cindy/device-link';
import { APP_ROOT, getCredentialStorageMode, initConfig, type NaraConfig } from './config.ts';
import { NaraAuth } from './auth.ts';
import { NaraController } from './controller.ts';
import { makeThreadKey, parseThreadKey, ThreadAggregator } from './threads.ts';

const WEB_DIST_DIR = path.join(APP_ROOT, 'dist', 'web');

let config!: NaraConfig;
let auth!: NaraAuth;
let controller!: NaraController;
let aggregator!: ThreadAggregator;

const sseClients = new Set<http.ServerResponse>();
const sessionMetaCache = new Map<string, Record<string, unknown>>();
const threadStopGeneration = new Map<string, number>();
const MAX_SESSION_META_CACHE = 200;

function rememberSessionMeta(threadKey: string, session: Record<string, unknown> | null): void {
  if (!session || typeof session !== 'object') return;
  if (sessionMetaCache.has(threadKey)) sessionMetaCache.delete(threadKey);
  sessionMetaCache.set(threadKey, session);
  if (sessionMetaCache.size > MAX_SESSION_META_CACHE) {
    const oldest = sessionMetaCache.keys().next().value;
    if (oldest !== undefined) sessionMetaCache.delete(oldest);
  }
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function buildServerQueuedMessage(opts: {
  text: string;
  clientId?: unknown;
  agentKind?: unknown;
  workingDir?: unknown;
  projectDir?: unknown;
  model?: unknown;
  effort?: unknown;
  permissionMode?: unknown;
  fastMode?: unknown;
  resumeSessionId?: unknown;
  providerId?: unknown;
  remoteHostId?: unknown;
}) {
  const clientId =
    typeof opts.clientId === 'string' && opts.clientId.trim()
      ? opts.clientId.trim()
      : crypto.randomUUID();
  // Match Mobile inputProjection / browserRuntime: clamp raw 'acp' away so Desktop
  // INPUT_ENQUEUE does not reject ordinary ACP plugin sessions as Orca Worker Lead input.
  const validAgentKind =
    opts.agentKind === 'codex' || opts.agentKind === 'pi' ? opts.agentKind : 'claude-code';
  const resolvedWorkingDir = typeof opts.workingDir === 'string' ? opts.workingDir : '';
  const projectDir =
    typeof opts.projectDir === 'string' && opts.projectDir.trim() ? opts.projectDir.trim() : undefined;
  const resolvedModel = typeof opts.model === 'string' ? opts.model : '';
  const effort = typeof opts.effort === 'string' ? opts.effort : '';
  const permissionMode =
    typeof opts.permissionMode === 'string' && opts.permissionMode.trim()
      ? opts.permissionMode.trim()
      : 'default';
  const fastMode =
    opts.fastMode === true || opts.fastMode === false || opts.fastMode === 'ultrafast'
      ? opts.fastMode
      : undefined;
  const resumeSessionId =
    typeof opts.resumeSessionId === 'string' && opts.resumeSessionId.trim()
      ? opts.resumeSessionId.trim()
      : undefined;
  const providerId =
    typeof opts.providerId === 'string' && opts.providerId.trim() ? opts.providerId.trim() : undefined;
  const remoteHostId =
    typeof opts.remoteHostId === 'string' && opts.remoteHostId.trim()
      ? opts.remoteHostId.trim()
      : undefined;
  return {
    durableDelivery: true as const,
    clientId,
    text: opts.text,
    persistedContent: opts.text,
    model: resolvedModel,
    effort,
    permissionMode,
    workingDir: resolvedWorkingDir,
    chatMessage: {
      clientId,
      role: 'user' as const,
      content: opts.text,
      createdAt: new Date().toISOString(),
    },
    createOpts: {
      agentKind: validAgentKind,
      workingDir: resolvedWorkingDir,
      ...(projectDir ? { projectDir } : {}),
      model: resolvedModel,
      ...(effort ? { effort } : {}),
      permissionMode,
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(providerId ? { providerId } : {}),
      ...(remoteHostId ? { remoteHostId } : {}),
    },
  };
}

function broadcastSse(event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...sseClients]) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isAllowedOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const hostHeader = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host ?? '';
    if (hostHeader && parsed.host.toLowerCase() === hostHeader.toLowerCase()) {
      return true;
    }
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      config.localIpv4s.includes(parsed.hostname) ||
      (config.tailscaleIp !== null && parsed.hostname === config.tailscaleIp)
    );
  } catch {
    return false;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function serveStaticAsset(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): boolean {
  if (!fs.existsSync(WEB_DIST_DIR)) return false;
  const normalized = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(WEB_DIST_DIR, '.' + normalized);
  if (!resolved.startsWith(WEB_DIST_DIR)) return false;

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback for client routes like /threads/... or /runners
    if (pathname.startsWith('/api/')) return false;
    filePath = path.join(WEB_DIST_DIR, 'index.html');
    if (!fs.existsSync(filePath)) return false;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const cacheControl = ext === '.html' ? 'no-store' : 'public, max-age=31536000, immutable';
  const body = fs.readFileSync(filePath);
  res.writeHead(200, { 'content-type': contentType, 'cache-control': cacheControl });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
  return true;
}

const requestHandler: http.RequestListener = async (req, res) => {
  try {
    if (!isAllowedOrigin(req)) {
      sendJson(res, 403, { error: 'Forbidden origin' });
      return;
    }

    const method = req.method ?? 'GET';
    const hostHeader = req.headers.host || `127.0.0.1:${config.port}`;
    const url = new URL(req.url ?? '/', `http://${hostHeader}`);
    const pathname = url.pathname;

    // SSE stream
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write(`event: auth\ndata: ${JSON.stringify(auth.getState())}\n\n`);
      res.write(`event: status\ndata: ${JSON.stringify(controller.getStatusSnapshot())}\n\n`);
      sseClients.add(res);
      const heartbeat = setInterval(() => {
        try {
          res.write(': keepalive\n\n');
        } catch {
          clearInterval(heartbeat);
          sseClients.delete(res);
        }
      }, 20_000);
      req.on('close', () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
      });
      return;
    }

    // State
    if (method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, {
        auth: auth.getState(),
        controller: controller.getStatusSnapshot(),
        credentialStorageMode: getCredentialStorageMode(),
        endpoints: {
          region: config.region,
          authApiBaseUrl: config.endpoints.authApiBaseUrl,
          agentNetApiBaseUrl: config.endpoints.agentNetApiBaseUrl,
          deviceLinkApiBaseUrl: config.endpoints.deviceLinkApiBaseUrl,
        },
      });
      return;
    }

    // Auth routes
    if (method === 'POST' && pathname === '/api/auth/sso/discover') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await auth.discoverSso(String(body.org ?? '')));
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/sso/start') {
      const body = await readJsonBody(req);
      const fromLoopback = isLoopbackAddress(req.socket.remoteAddress);
      const pending = await auth.startSsoLogin({
        org: String(body.org ?? ''),
        connectionId: typeof body.connectionId === 'string' ? body.connectionId : undefined,
        openBrowser: typeof body.openBrowser === 'boolean' ? body.openBrowser : fromLoopback,
      });
      sendJson(res, 200, pending);
      return;
    }
    if (method === 'GET' && pathname === '/api/auth/sso/status') {
      const loginId = url.searchParams.get('loginId') ?? '';
      const pending = auth.getPendingLogin(loginId);
      if (!pending) {
        sendJson(res, 404, { error: 'Login session not found' });
        return;
      }
      sendJson(res, 200, pending);
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/sso/select-account') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await auth.selectAccount(String(body.loginId ?? ''), String(body.accountId ?? '')));
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/sso/request-code') {
      const body = await readJsonBody(req);
      await auth.requestSsoVerificationCode(String(body.loginId ?? ''));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/sso/verify-code') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await auth.verifySsoCode(String(body.loginId ?? ''), String(body.code ?? '')));
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      aggregator.clear();
      await auth.logout();
      sendJson(res, 200, { ok: true });
      return;
    }

    // The Option B SPA uses `/proxy/*` served by the Cloudflare Worker (`worker/index.ts`).
    // Never fall through to SPA HTML or the legacy single-user auth guard on `/proxy/*`.
    if (pathname.startsWith('/proxy/')) {
      sendJson(res, 501, {
        error: 'Proxy routes are served by the Cloudflare Worker. Run `pnpm --filter @cindy/nara start` or `dev:worker`.',
      });
      return;
    }

    // Serve built SPA static assets for non-API requests
    if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/')) {
      if (serveStaticAsset(req, res, pathname)) return;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body style="font-family:system-ui;padding:32px"><h2>Nara UI not built yet</h2><p>Run <code>pnpm --filter @cindy/nara build</code> or start Vite dev server with <code>pnpm --filter @cindy/nara dev:web</code>.</p></body></html>',
      );
      return;
    }

    // Require auth for all runner & thread APIs
    if (!auth.getState().authenticated) {
      sendJson(res, 401, { error: '请先完成 SSO 登录' });
      return;
    }

    // Unified flat thread list across ALL online runners (Amp-style)
    if (method === 'GET' && pathname === '/api/threads') {
      const status = url.searchParams.get('status') === 'archived' ? 'archived' : 'active';
      const limit = Number(url.searchParams.get('limit') ?? '80');
      const result = await aggregator.syncAll({ status, limitPerRunner: Number.isFinite(limit) ? limit : 80 });
      sendJson(res, 200, result);
      return;
    }

    // Create a new thread on the chosen executor (and optionally send the initial prompt)
    if (method === 'POST' && pathname === '/api/threads') {
      const body = await readJsonBody(req);
      const executorId = typeof body.executorId === 'string' ? body.executorId.trim() : '';
      if (!executorId) {
        sendJson(res, 400, { error: 'executorId is required' });
        return;
      }
      const workingDir = typeof body.workingDir === 'string' ? body.workingDir.trim() : '';
      const agentKind = typeof body.agentKind === 'string' && body.agentKind.trim() ? body.agentKind.trim() : 'claude-code';
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
      const firstPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';

      const createPayload = {
        agentKind,
        ...(model ? { model } : {}),
        ...(workingDir ? { workingDir, workspaceKind: 'project' } : { workspaceKind: 'dialogue' }),
      };
      const created = (await controller.invoke<Record<string, unknown>>(executorId, 'maker:create-session', [
        createPayload,
      ])) as Record<string, unknown>;
      const sessionId =
        (typeof created?.sessionId === 'string' && created.sessionId) ||
        (typeof created?.id === 'string' && created.id) ||
        '';
      if (sessionId) {
        rememberSessionMeta(makeThreadKey(executorId, sessionId), {
          agentKind,
          workingDir:
            workingDir || (typeof created?.workDir === 'string' ? created.workDir.trim() : ''),
          ...(model ? { model } : {}),
          ...(typeof body.providerId === 'string' && body.providerId.trim()
            ? { providerId: body.providerId.trim() }
            : {}),
          ...(typeof body.effort === 'string' && body.effort.trim()
            ? { effort: body.effort.trim() }
            : {}),
          ...(typeof body.permissionMode === 'string' && body.permissionMode.trim()
            ? { permissionMode: body.permissionMode.trim() }
            : {}),
          ...(body.fastMode !== undefined ? { fastMode: body.fastMode } : {}),
        });
      }
      if (sessionId && firstPrompt) {
        await controller.subscribe(executorId, ['sessions', `session:${sessionId}` as Topic]).catch(() => undefined);
        const resolvedWorkingDir =
          workingDir || (typeof created?.workDir === 'string' ? created.workDir.trim() : '');
        const queued = buildServerQueuedMessage({
          text: firstPrompt,
          clientId: body.clientId,
          agentKind,
          workingDir: resolvedWorkingDir,
          model,
          providerId: typeof body.providerId === 'string' ? body.providerId.trim() : undefined,
          effort: typeof body.effort === 'string' ? body.effort.trim() : undefined,
          permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode.trim() : undefined,
          fastMode: body.fastMode,
        });
        await controller.invoke(executorId, 'maker:input:enqueue', [
          sessionId,
          queued,
          { sendAtMs: Date.now() },
        ]);
      }
      sendJson(res, 200, {
        threadId: sessionId ? makeThreadKey(executorId, sessionId) : null,
        executorId,
        sessionId,
        session: created,
      });
      return;
    }

    // Unified thread operations: /api/threads/:threadKey/:action
    const threadMatch = /^\/api\/threads\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
    if (threadMatch) {
      const threadKey = decodeURIComponent(threadMatch[1]!);
      const action = threadMatch[2] ?? '';
      const parsed = parseThreadKey(threadKey);
      if (!parsed) {
        sendJson(res, 400, { error: 'Invalid thread id' });
        return;
      }
      const { executorId, sessionId } = parsed;

      if (method === 'GET' && action === 'messages') {
        const limit = Number(url.searchParams.get('limit') ?? '80');
        const before = url.searchParams.get('before') ?? undefined;
        const opts = {
          limit: Math.min(Math.max(1, Number.isFinite(limit) ? limit : 80), 100),
          ...(before ? { before } : {}),
        };
        const [messages, session, pendingInteractions, inTurn] = await Promise.all([
          controller.invoke(executorId, 'local-db:messages:list', [sessionId, opts]),
          controller.invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId]).catch(() => null),
          controller.invoke(executorId, 'maker:get-pending-interactions', [sessionId]).catch(() => []),
          controller.invoke(executorId, 'maker:session-in-turn', [sessionId]).catch(() => false),
        ]);
        rememberSessionMeta(threadKey, session);
        sendJson(res, 200, {
          threadId: threadKey,
          executorId,
          sessionId,
          session,
          messages,
          pendingInteractions,
          inTurn,
        });
        return;
      }

      if (method === 'POST' && action === 'subscribe') {
        const body = await readJsonBody(req);
        const previousThreadId = typeof body.previousThreadId === 'string' ? body.previousThreadId : null;
        if (previousThreadId && previousThreadId !== threadKey) {
          const prevParsed = parseThreadKey(previousThreadId);
          if (prevParsed) {
            await controller
              .unsubscribe(prevParsed.executorId, [`session:${prevParsed.sessionId}` as Topic])
              .catch(() => undefined);
          }
        }
        await controller.subscribe(executorId, ['sessions', `session:${sessionId}` as Topic]);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && action === 'send') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) {
          sendJson(res, 400, { error: '消息内容不能为空' });
          return;
        }
        const mode = body.mode === 'steer' ? 'steer' : body.mode === 'enqueue' ? 'enqueue' : 'send';
        const stopGen = threadStopGeneration.get(threadKey) ?? 0;
        const assertNotStopped = () => {
          if ((threadStopGeneration.get(threadKey) ?? 0) !== stopGen) {
            throw Object.assign(new Error('Message cancelled by Stop'), { code: 'CANCELLED_BY_STOP' });
          }
        };
        const cached = aggregator.getCachedThread(threadKey);
        let session = sessionMetaCache.get(threadKey) ?? null;
        if (!session) {
          const fetched = await controller
            .invoke<Record<string, unknown> | null>(executorId, 'local-db:sessions:get', [sessionId])
            .catch(() => null);
          if (fetched && typeof fetched === 'object') {
            session = fetched;
            rememberSessionMeta(threadKey, fetched);
          }
        }
        try {
          assertNotStopped();
          const queued = buildServerQueuedMessage({
            text,
            clientId: body.clientId,
            agentKind: session?.agentKind ?? cached?.agentKind,
            workingDir: session?.workingDir ?? cached?.workingDir,
            projectDir: session?.projectDir ?? cached?.projectDir,
            model: session?.model ?? cached?.model,
            effort: session?.effort,
            permissionMode: session?.permissionMode,
            fastMode: session?.fastMode,
            resumeSessionId: session?.sdkSessionId,
            providerId: session?.providerId,
            remoteHostId: session?.remoteHostId,
          });
          if (mode === 'steer') {
            const steered = await controller.invoke<boolean | undefined>(
              executorId,
              'maker:input:steer',
              [sessionId, queued, { touchUserSend: true }],
              { beforeDispatch: assertNotStopped },
            );
            if (steered === false) {
              assertNotStopped();
              const result = await controller.invoke(
                executorId,
                'maker:input:enqueue',
                [sessionId, queued, { sendAtMs: Date.now() }],
                { beforeDispatch: assertNotStopped },
              );
              sendJson(res, 200, { ok: true, result });
              return;
            }
            sendJson(res, 200, { ok: true, result: steered });
            return;
          }
          const result = await controller.invoke(
            executorId,
            'maker:input:enqueue',
            [sessionId, queued, { sendAtMs: Date.now() }],
            { beforeDispatch: assertNotStopped },
          );
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP') {
            sendJson(res, 409, { ok: false, cancelled: true, error: 'Message cancelled by Stop' });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === 'POST' && action === 'abort') {
        threadStopGeneration.set(threadKey, (threadStopGeneration.get(threadKey) ?? 0) + 1);
        const result = await controller.invoke(executorId, 'maker:input:stop', [
          sessionId,
          { keepQueue: true, pauseQueue: true, stopRequestId: crypto.randomUUID() },
        ]);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && action === 'resume') {
        const result = await controller.invoke(executorId, 'maker:input:resume', [sessionId]);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      if (method === 'POST' && action === 'archive') {
        const body = await readJsonBody(req);
        const nextStatus = body.status === 'active' ? 'active' : 'archived';
        await controller.invoke(executorId, 'local-db:sessions:patch', [sessionId, { status: nextStatus }]);
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    // Runners (executors) endpoints
    if (method === 'GET' && (pathname === '/api/runners' || pathname === '/api/devices')) {
      const devices = await controller.listDevices();
      sendJson(res, 200, { runners: devices, devices, controller: controller.getStatusSnapshot() });
      return;
    }

    const runnerMatch = /^\/api\/(?:runners|devices)\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (runnerMatch) {
      const deviceId = decodeURIComponent(runnerMatch[1]!);
      const rest = runnerMatch[2] ?? '';

      if (method === 'POST' && rest === 'open') {
        const accepted = await controller.ensureLink(deviceId);
        await controller.subscribe(deviceId, ['sessions']);
        sendJson(res, 200, { ok: true, accepted });
        return;
      }
      if (method === 'POST' && rest === 'close') {
        await controller.closeDevice(deviceId);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'GET' && rest === 'meta') {
        let agentsLoadError: string | null = null;
        const [workdirs, agents, providers] = await Promise.all([
          controller.invoke(deviceId, 'local-db:recent-workdirs:list', []).catch(() => []),
          controller.invoke(deviceId, 'maker:list-available-agents', []).catch((err) => {
            agentsLoadError = err instanceof Error ? err.message : String(err);
            return [];
          }),
          controller.invoke(deviceId, 'maker:provider:list', []).catch(() => []),
        ]);
        sendJson(res, 200, { workdirs, agents, agentsLoadError, providers });
        return;
      }
      const interactionMatch = /^interactions\/([^/]+)\/resolve$/.exec(rest);
      if (method === 'POST' && interactionMatch) {
        const requestId = decodeURIComponent(interactionMatch[1]!);
        const body = await readJsonBody(req);
        const result = await controller.invoke(deviceId, 'maker:resolve-interaction', [requestId, body.decision]);
        sendJson(res, 200, { ok: true, result });
        return;
      }
    }

    sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
  } catch (error) {
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : 500;
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, status >= 400 && status < 600 ? status : 500, { error: message });
  }
};

const servers: http.Server[] = [];

function listenOn(host: string, port: number): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(requestHandler);
    srv.once('error', reject);
    srv.listen(port, host, () => {
      srv.removeListener('error', reject);
      resolve(srv);
    });
  });
}

async function main(): Promise<void> {
  config = await initConfig();
  auth = new NaraAuth(config);
  controller = new NaraController(config, auth);
  aggregator = new ThreadAggregator(controller);

  auth.onChange((state) => {
    broadcastSse('auth', state);
    if (state.authenticated) {
      void controller.start().catch((error) => {
        console.error('[nara] failed to start controller:', error);
      });
    } else {
      aggregator.clear();
      void controller.stop();
    }
  });

  controller.onEvent((ev) => {
    if (ev.type === 'remote-push' && ev.data && typeof ev.data === 'object') {
      const push = ev.data as { deviceId: string; channel: string; payload: unknown };
      aggregator.applyRemotePush(push.deviceId, push.channel, push.payload);
    } else if (ev.type === 'presence' && ev.data && typeof ev.data === 'object') {
      const snap = ev.data as { deviceId?: string; online?: boolean; remoteControlEnabled?: boolean };
      if (snap.deviceId) {
        aggregator.markExecutorOnline(snap.deviceId, Boolean(snap.online && snap.remoteControlEnabled));
      }
    }
    broadcastSse(ev.type, ev.data);
  });

  await auth.restoreSession();
  if (auth.getState().authenticated) {
    void controller.start().catch((error) => {
      console.error('[nara] initial controller start failed:', error);
    });
  }

  const boundUrls: string[] = [];
  for (const host of config.hosts) {
    const srv = await listenOn(host, config.port);
    servers.push(srv);
    if (host === '0.0.0.0' || host === '::') {
      boundUrls.push(`http://0.0.0.0:${config.port} (all interfaces)`);
      boundUrls.push(`http://127.0.0.1:${config.port}`);
      for (const ip of config.localIpv4s) {
        boundUrls.push(`http://${ip}:${config.port}`);
      }
    } else {
      boundUrls.push(`http://${host}:${config.port}`);
    }
  }
  console.log(
    `\n[nara] Nara server ready:\n` +
      boundUrls.map((u) => `  - ${u}`).join('\n') +
      `\n[nara] Region: ${config.region.toUpperCase()} | Device ID: ${config.deviceId}\n` +
      `[nara] Data dir: ${config.dataDir}\n`,
  );
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    for (const res of [...sseClients]) {
      try { res.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    for (const s of servers) {
      try { s.closeAllConnections?.(); } catch { /* ignore */ }
    }
    void controller.stop().finally(() => {
      Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve())))).finally(() =>
        process.exit(0),
      );
    });
  });
}

void main();

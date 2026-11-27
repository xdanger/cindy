import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Topic } from '@cindy/device-link';
import { getCredentialStorageMode, initConfig, type WebControllerConfig } from './config.ts';
import { WebControllerAuth } from './auth.ts';
import { WebRemoteController } from './controller.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, 'ui.html');

let config!: WebControllerConfig;
let auth!: WebControllerAuth;
let controller!: WebRemoteController;

const sseClients = new Set<http.ServerResponse>();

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
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        (config.tailscaleIp !== null && parsed.hostname === config.tailscaleIp)) &&
      Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)) === config.port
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

    // Serve UI
    if ((method === 'GET' || method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      res.end(html);
      return;
    }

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
      const discovery = await auth.discoverSso(String(body.org ?? ''));
      sendJson(res, 200, discovery);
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
      const view = await auth.selectAccount(String(body.loginId ?? ''), String(body.accountId ?? ''));
      sendJson(res, 200, view);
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
      const view = await auth.verifySsoCode(String(body.loginId ?? ''), String(body.code ?? ''));
      sendJson(res, 200, view);
      return;
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      await auth.logout();
      sendJson(res, 200, { ok: true });
      return;
    }

    // Require auth for all device endpoints
    if (!auth.getState().authenticated) {
      sendJson(res, 401, { error: '请先完成 CN SSO 登录' });
      return;
    }

    // Devices list
    if (method === 'GET' && pathname === '/api/devices') {
      const devices = await controller.listDevices();
      sendJson(res, 200, { devices, controller: controller.getStatusSnapshot() });
      return;
    }

    // /api/devices/:deviceId/...
    const deviceMatch = /^\/api\/devices\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (deviceMatch) {
      const deviceId = decodeURIComponent(deviceMatch[1]!);
      const rest = deviceMatch[2] ?? '';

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

      if (method === 'GET' && rest === 'sessions') {
        const limit = Number(url.searchParams.get('limit') ?? '50');
        const status = url.searchParams.get('status') ?? 'active';
        await controller.ensureLink(deviceId);
        await controller.subscribe(deviceId, ['sessions']).catch(() => undefined);
        const [sessions, active] = await Promise.all([
          controller.invoke(deviceId, 'local-db:sessions:list', [
            Math.min(Math.max(1, Number.isFinite(limit) ? limit : 50), 200),
            status,
            { includePinned: true },
          ]),
          controller.invoke(deviceId, 'maker:list-active', [{ summary: true, snapshotVersion: 2 }]).catch(() => []),
        ]);
        sendJson(res, 200, { sessions, active });
        return;
      }

      if (method === 'GET' && rest === 'meta') {
        const [workdirs, agents, providers] = await Promise.all([
          controller.invoke(deviceId, 'local-db:recent-workdirs:list', []).catch(() => []),
          controller.invoke(deviceId, 'maker:list-available-agents', []).catch(() => []),
          controller.invoke(deviceId, 'maker:provider:list', []).catch(() => []),
        ]);
        sendJson(res, 200, { workdirs, agents, providers });
        return;
      }

      if (method === 'POST' && rest === 'sessions') {
        const body = await readJsonBody(req);
        const created = await controller.invoke(deviceId, 'maker:create-session', [body]);
        sendJson(res, 200, { session: created });
        return;
      }

      if (method === 'POST' && rest === 'invoke') {
        const body = await readJsonBody(req);
        const channel = String(body.channel ?? '');
        const args = Array.isArray(body.args) ? body.args : [];
        if (!channel) {
          sendJson(res, 400, { error: 'channel is required' });
          return;
        }
        const result = await controller.invoke(deviceId, channel, args);
        sendJson(res, 200, { ok: true, result });
        return;
      }

      const sessionMatch = /^sessions\/([^/]+)\/([^/]+)$/.exec(rest);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]!);
        const action = sessionMatch[2]!;

        if (method === 'GET' && action === 'messages') {
          const limit = Number(url.searchParams.get('limit') ?? '80');
          const before = url.searchParams.get('before') ?? undefined;
          const opts = {
            limit: Math.min(Math.max(1, Number.isFinite(limit) ? limit : 80), 100),
            ...(before ? { before } : {}),
          };
          const [messages, session, pendingInteractions, inTurn] = await Promise.all([
            controller.invoke(deviceId, 'local-db:messages:list', [sessionId, opts]),
            controller.invoke(deviceId, 'local-db:sessions:get', [sessionId]).catch(() => null),
            controller.invoke(deviceId, 'maker:get-pending-interactions', [sessionId]).catch(() => []),
            controller.invoke(deviceId, 'maker:session-in-turn', [sessionId]).catch(() => false),
          ]);
          sendJson(res, 200, { session, messages, pendingInteractions, inTurn });
          return;
        }

        if (method === 'POST' && action === 'subscribe') {
          const body = await readJsonBody(req);
          const previousSessionId =
            typeof body.previousSessionId === 'string' && body.previousSessionId !== sessionId
              ? body.previousSessionId
              : null;
          if (previousSessionId) {
            await controller
              .unsubscribe(deviceId, [`session:${previousSessionId}` as Topic])
              .catch(() => undefined);
          }
          await controller.subscribe(deviceId, ['sessions', `session:${sessionId}` as Topic]);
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
          if (mode === 'steer') {
            const result = await controller.invoke(deviceId, 'maker:steer', [sessionId, text]);
            sendJson(res, 200, { ok: true, result });
            return;
          }
          if (mode === 'enqueue') {
            const result = await controller.invoke(deviceId, 'maker:input:enqueue', [
              sessionId,
              { text },
              { source: 'web-controller' },
            ]);
            sendJson(res, 200, { ok: true, result });
            return;
          }
          const result = await controller.invoke(deviceId, 'maker:send', [sessionId, text]);
          sendJson(res, 200, { ok: true, result });
          return;
        }

        if (method === 'POST' && action === 'abort') {
          await controller.invoke(deviceId, 'maker:abort-session', [sessionId]);
          sendJson(res, 200, { ok: true });
          return;
        }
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
  auth = new WebControllerAuth(config);
  controller = new WebRemoteController(config, auth);

  auth.onChange((state) => {
    broadcastSse('auth', state);
    if (state.authenticated) {
      void controller.start().catch((error) => {
        console.error('[web-controller] failed to start controller:', error);
      });
    } else {
      void controller.stop();
    }
  });

  controller.onEvent((ev) => {
    broadcastSse(ev.type, ev.data);
  });

  await auth.restoreSession();
  if (auth.getState().authenticated) {
    void controller.start().catch((error) => {
      console.error('[web-controller] initial controller start failed:', error);
    });
  }
  const boundUrls: string[] = [];
  for (const host of config.hosts) {
    const srv = await listenOn(host, config.port);
    servers.push(srv);
    boundUrls.push(`http://${host}:${config.port}`);
  }
  console.log(
    `\n[web-controller] Cindy Web Controller 已启动:\n` +
      boundUrls.map((u) => `  - ${u}`).join('\n') +
      `\n[web-controller] 区域: ${config.region.toUpperCase()} | 独立设备 ID: ${config.deviceId}\n` +
      `[web-controller] 数据目录: ${config.dataDir}\n`,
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

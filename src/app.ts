import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Config } from './config.js';
import type { Db } from './db/types.js';
import { ApiError } from './http/errors.js';
import { RateLimiter } from './http/rateLimit.js';
import { Router, type Ctx, type Reply } from './http/router.js';
import type { TokenVerifier } from './auth/adminAuth.js';
import type { UrlSigner } from './services/firmware.js';
import { deviceRoutes } from './routes/device.js';
import { adminRoutes } from './routes/admin.js';

export interface Deps {
  config: Config;
  db: Db;
  verifier: TokenVerifier;
  signer: UrlSigner | null;
  now?: () => Date;
  limiter?: RateLimiter;
  log?: (entry: Record<string, unknown>) => void;
}
export interface AppContext extends Required<Omit<Deps, 'signer'>> { signer: UrlSigner | null }

const VERSION = '1.0.0';

export function createApp(deps: Deps) {
  const app: AppContext = {
    ...deps,
    now: deps.now ?? (() => new Date()),
    limiter: deps.limiter ?? new RateLimiter(),
    log: deps.log ?? (e => console.log(JSON.stringify(e))),
  };
  const router = new Router();
  router.get('/health', async () => ({ body: { ok: true, service: 'voltguard-device-api', version: VERSION, time: app.now().toISOString() } }));
  router.get('/', async () => ({ body: { service: 'voltguard-device-api', version: VERSION, docs: '/api/device/v1/openapi.json' } }));
  deviceRoutes(router, app);
  adminRoutes(router, app);

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    const started = Date.now();
    const url = new URL(req.url || '/', 'http://localhost');
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ctx: Ctx = {
      req, res, method: (req.method || 'GET').toUpperCase(), path: url.pathname.replace(/\/+$/, '') || '/',
      query: url.searchParams, params: {}, ip: (app.config.trustProxy && xff) || req.socket.remoteAddress || 'unknown',
      requestId: String(req.headers['x-cloud-trace-context'] || '').split('/')[0] || randomUUID(), state: {},
    };
    const isAdmin = ctx.path.startsWith('/api/admin/');
    let reply: Reply;
    try {
      if (isAdmin) {
        const cors = corsHeaders(app.config, req.headers.origin);
        if (ctx.method === 'OPTIONS') { send(res, 204, null, { ...cors, 'Access-Control-Max-Age': '600' }, ctx); return; }
        ctx.state.cors = cors;
      }
      const m = router.match(ctx.method, ctx.path);
      if (m === 'method') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
      if (!m) throw new ApiError(404, 'not_found', 'Not found');
      ctx.params = m.params;
      reply = await m.handler(ctx);
    } catch (e) {
      if (e instanceof ApiError) {
        reply = { status: e.status, headers: e.headers, body: { ok: false, error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } } };
      } else {
        app.log({ severity: 'ERROR', message: 'unhandled', requestId: ctx.requestId, path: ctx.path, error: String((e as Error)?.stack || e) });
        reply = { status: 500, body: { ok: false, error: { code: 'internal', message: 'Internal server error' } } };
      }
    }
    const status = reply.status ?? 200;
    if (reply.body && typeof reply.body === 'object' && !Array.isArray(reply.body) && status >= 400) (reply.body as Record<string, unknown>).requestId = ctx.requestId;
    send(res, status, reply.body, { ...((ctx.state.cors as Record<string, string>) || {}), ...(reply.headers || {}) }, ctx);
    if (app.config.logRequests) {
      app.log({ severity: status >= 500 ? 'ERROR' : status >= 400 ? 'WARNING' : 'INFO', requestId: ctx.requestId, method: ctx.method, path: ctx.path, status, ms: Date.now() - started, serial: ctx.state.serial, uid: ctx.state.uid });
    }
  };
}

function corsHeaders(config: Config, origin: string | undefined): Record<string, string> {
  if (!origin || !config.allowedOrigins.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>, ctx: Ctx) {
  const h: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'X-Request-Id': ctx.requestId,
    ...headers,
  };
  if (body == null || status === 204 || status === 304) { res.writeHead(status, h); res.end(); return; }
  const text = JSON.stringify(body);
  h['Content-Type'] = 'application/json; charset=utf-8';
  h['Content-Length'] = String(Buffer.byteLength(text));
  res.writeHead(status, h);
  res.end(ctx.method === 'HEAD' ? undefined : text);
}

/**
 * dashboard/server.ts：Dashboard 静态服务器。
 *
 * 设计动机（参考 apps/dashboard/src/i18n/index.ts + apps/dashboard/src/lib/api 模式）：
 *   - Dashboard 是一个只读 UI（设备/部署/审计三块），所有数据来自 /api/*。
 *   - 本服务只负责：(1) 服务 /dashboard 与静态资源；(2) 提供 /dashboard/i18n/<ns>.json 供前端懒加载；
 *     (3) 启动一个轻量 reverse proxy 把 /dashboard/api/* 反代到 Hono API。
 *   - **不**接管 Hono API；启动期必须传入已构造好的 app。
 *
 * 集成方式：
 *   - 开发：tsc watch + node 启动独立端口 (default 8780)
 *   - 验收：tests/integration/dashboard.test.ts 走 `serveDashboard({ apiBase })` 起 in-process server
 *
 * 与源产品差异：
 *   - 源产品 Next.js 走 server side 注入字典；本项目走 fetch JSON，零 SSR 依赖。
 *   - 反代用 node:http 简单实现（避免引入 hono/adapter 之间的循环依赖）。
 */

import { createServer, IncomingMessage, ServerResponse, Server, Agent as HttpAgent } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

import { i18n, type Locale, type NamespaceName } from './i18n/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolvePath(__dirname, 'public');

/** 简易 MIME 表。 */
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** 反代目标：默认 127.0.0.1:8781（同机 Hono API）。可注入测试替身。 */
export interface ServeDashboardOptions {
  apiBase?: string;
  port?: number;
  hostname?: string;
  /** 自定义 fetch（测试用）。 */
  fetchImpl?: typeof fetch;
}

export interface DashboardServer {
  port: number;
  close: () => Promise<void>;
  /** 测试钩子：直接处理 Request，返回 Response（无需启端口）。 */
  handle: (req: Request) => Promise<Response>;
}

/** 默认 fetch（Node 20+ 自带）。 */
const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

/** 解析 request body 为相对路径（带 query）。 */
function reqToPath(req: IncomingMessage): string {
  return (req.url ?? '/').split('?')[0] ?? '/';
}

/** 解析 request body 为 query string。 */
function reqToQueryString(req: IncomingMessage): string {
  const url = req.url ?? '/';
  const idx = url.indexOf('?');
  return idx >= 0 ? url.slice(idx + 1) : '';
}

/** 读取 request body 为 buffer（Hono 反代需要转发 body）。 */
async function readRequestBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 把 Response 写入 ServerResponse。 */
async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'content-length') return; // 由 node 自动算
    res.setHeader(key, value);
  });
  if (response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    res.end(buf);
  } else {
    res.end();
  }
}

/** 静态资源分发。 */
async function serveStatic(pathname: string): Promise<Response | null> {
  // 仅服务 /dashboard 与 /dashboard/* 路径
  const rel = pathname === '/' || pathname === '/dashboard' ? '/index.html' : pathname.replace(/^\/dashboard/, '');
  // 防止目录穿越
  if (rel.includes('..')) return new Response('forbidden', { status: 403 });
  const filePath = resolvePath(PUBLIC_DIR, '.' + rel);
  if (!filePath.startsWith(PUBLIC_DIR)) return new Response('forbidden', { status: 403 });
  try {
    const buf = await readFile(filePath);
    const ext = '.' + (rel.split('.').pop() ?? '');
    const mime = MIME[ext] ?? 'application/octet-stream';
    return new Response(buf, {
      status: 200,
      headers: { 'Content-Type': mime, 'Cache-Control': 'no-store' },
    });
  } catch {
    return null;
  }
}

/** i18n 字典端点。 */
function handleI18n(locale: Locale, ns: NamespaceName | 'all'): Response {
  if (locale === i18n.defaultLocale) {
    if (ns === 'all') {
      return Response.json(i18n.loadBase(), { status: 200 });
    }
    const data = i18n.loadNamespace(ns);
    if (data === undefined) {
      return Response.json({ error: 'unknown namespace' }, { status: 404 });
    }
    return Response.json(data, { status: 200 });
  }
  // 非 BASE locale：异步懒加载
  return new Response(
    JSON.stringify({ error: 'locale not loaded yet', locale }),
    { status: 503, headers: { 'Content-Type': 'application/json' } },
  );
}

/** Dashboard 入口（不依赖网络）：把 Request 转成 Response，可直接走 vitest。 */
export function createDashboardHandler(opts: ServeDashboardOptions = {}) {
  const apiBase = (opts.apiBase ?? 'http://127.0.0.1:8781').replace(/\/$/, '');
  const fetchImpl = opts.fetchImpl ?? defaultFetch;

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const pathname = url.pathname;

    // /dashboard/i18n/<locale>/<ns> 或 /dashboard/i18n/<locale>/all
    const i18nMatch = pathname.match(/^\/dashboard\/i18n\/([^/]+)\/(.+)$/);
    if (i18nMatch) {
      const locale = decodeURIComponent(i18nMatch[1]!) as Locale;
      const ns = decodeURIComponent(i18nMatch[2]!) as NamespaceName | 'all';
      if (!(i18n.locales as ReadonlyArray<string>).includes(locale)) {
        return Response.json({ error: 'unsupported locale' }, { status: 400 });
      }
      if (ns !== 'all' && !(i18n.list() as ReadonlyArray<string>).includes(ns)) {
        return Response.json({ error: 'unknown namespace' }, { status: 404 });
      }
      return handleI18n(locale, ns);
    }

    // /dashboard/api/* → 反代到 Hono
    if (pathname.startsWith('/dashboard/api/')) {
      const targetPath = pathname.replace(/^\/dashboard\/api/, '/api');
      const targetUrl = `${apiBase}${targetPath}${url.search}`;
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.from(await req.arrayBuffer());
      const init: RequestInit = {
        method: req.method,
        headers: req.headers,
        ...(body ? { body, duplex: 'half' as const } : {}),
      };
      try {
        const upstream = await fetchImpl(targetUrl, init);
        // 构造新 Response（避免 duplex stream 兼容问题）
        const respBody = await upstream.arrayBuffer();
        const headers = new Headers(upstream.headers);
        headers.set('Content-Length', String(respBody.byteLength));
        return new Response(respBody, { status: upstream.status, headers });
      } catch (e) {
        return Response.json(
          { error: 'upstream_unreachable', message: (e as Error).message },
          { status: 502 },
        );
      }
    }

    // 其它 → 静态资源（/ 或 /dashboard 视为 index.html）
    const staticResp = await serveStatic(pathname === '/' ? '/dashboard' : pathname);
    if (staticResp) return staticResp;
    // SPA fallback：未命中返回 index.html（由前端 router 处理 404）
    const fallback = await serveStatic('/dashboard');
    if (fallback) return fallback;
    return new Response('not found', { status: 404 });
  };
}

/** 启动 Dashboard HTTP 服务器（带静态 + 反代）。 */
export async function serveDashboard(
  opts: ServeDashboardOptions = {},
): Promise<DashboardServer> {
  const port = opts.port ?? 8780;
  const hostname = opts.hostname ?? '127.0.0.1';
  const handler = createDashboardHandler(opts);

  // 在启 server 前预热 i18n BASE（确保静态导入了 JSON）
  i18n.loadBase();

  // 启 server
  const server: Server = await new Promise((resolve, reject) => {
    const s = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', `http://${hostname}:${port}`);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) v.forEach((vv) => headers.append(k, vv));
          else if (v != null) headers.set(k, String(v));
        }
        const body = await readRequestBody(req);
        const webReq = new Request(url.href, {
          method: req.method ?? 'GET',
          headers,
          body: body && body.length > 0 ? body : undefined,
        });
        const response = await handler(webReq);
        await writeResponse(res, response);
      } catch (e) {
        res.statusCode = 500;
        res.end(`dashboard server error: ${(e as Error).message}`);
      }
    });
    s.once('error', reject);
    s.listen(port, hostname, () => resolve(s));
  });

  // 实际绑定端口
  const actualPort = await new Promise<number>((resolve) => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    resolve(port);
  });

  // 关闭 HttpAgent（如果用了）—这里我们用默认 agent，关闭即可
  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    port: actualPort,
    close,
    handle: handler,
  };
}

/** 测试 hook：把 Server 暴露的 agent 也释放（默认 fetch 不需要专门销毁）。 */
export function createDashboardAgent(): HttpAgent {
  return new HttpAgent({ keepAlive: true });
}

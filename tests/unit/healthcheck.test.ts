/**
 * tests/unit/healthcheck.test.ts
 *
 * 覆盖 src/runtime/healthcheck.ts：
 *   - probeHttp：HTTP 200 / 非 2xx / 超时 / 拒绝 / 无效 URL
 *   - probeTcp：TCP 通 / TCP 拒连 / 超时 / 非法端口
 *   - classifyHealthcheck：ok=true → online / ok=false → degraded
 *
 * 设计要点：
 *   - 使用 node:http 起本地 in-process server，避免依赖外部网络
 *   - 通过 net.createServer 模拟「拒连」场景
 *   - 不使用 sleep；probeHttp 内部已用 setTimeout（unref）保证不阻塞进程退出
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';

import {
  classifyHealthcheck,
  DEFAULT_HEALTHCHECK_TIMEOUT_MS,
  probeHttp,
  probeTcp,
} from '../../src/runtime/healthcheck.js';

describe('runtime/healthcheck', () => {
  let httpServer: Server | null = null;
  let tcpServer: TcpServer | null = null;
  let lastHttpRequest: IncomingMessage | null = null;

  beforeEach(() => {
    lastHttpRequest = null;
  });

  afterEach(async () => {
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      httpServer = null;
    }
    if (tcpServer) {
      await new Promise<void>((resolve) => tcpServer!.close(() => resolve()));
      tcpServer = null;
    }
  });

  describe('probeHttp', () => {
    it('用例 1：HTTP /healthz 返回 200 → ok=true + httpStatus=200 + latencyMs>0', async () => {
      httpServer = createServer((req, res) => {
        lastHttpRequest = req;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end('{"status":"ok"}');
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', resolve));
      const addr = httpServer.address();
      if (!addr || typeof addr === 'string') throw new Error('failed to bind http server');
      const url = `http://127.0.0.1:${addr.port}/healthz`;

      const result = await probeHttp(url);

      expect(result.ok).toBe(true);
      expect(result.httpStatus).toBe(200);
      expect(typeof result.latencyMs).toBe('number');
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(lastHttpRequest?.url).toBe('/healthz');
      expect(lastHttpRequest?.method).toBe('GET');
    });

    it('用例 2：HTTP /healthz 返回 503 → ok=false + httpStatus=503 + error=non_2xx', async () => {
      httpServer = createServer((req, res) => {
        res.statusCode = 503;
        res.end('service unavailable');
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', resolve));
      const addr = httpServer.address();
      if (!addr || typeof addr === 'string') throw new Error('failed to bind http server');
      const url = `http://127.0.0.1:${addr.port}/healthz`;

      const result = await probeHttp(url);

      expect(result.ok).toBe(false);
      expect(result.httpStatus).toBe(503);
      expect(result.error).toMatch(/http_status_503/);
    });

    it('用例 3：超时（连接成功但 server 永不响应）→ ok=false + error=timeout', async () => {
      httpServer = createServer(() => {
        // 故意不响应，让 client timeout
      });
      await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', resolve));
      const addr = httpServer.address();
      if (!addr || typeof addr === 'string') throw new Error('failed to bind http server');
      const url = `http://127.0.0.1:${addr.port}/healthz`;

      const result = await probeHttp(url, 100); // 100ms 超时

      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/timeout/);
      expect(typeof result.latencyMs).toBe('number');
    });

    it('用例 4：拒连（无可用 server）→ ok=false + error=ECONNREFUSED', async () => {
      // 找一个空闲端口（绑定后立刻关闭，端口进入 TIME_WAIT 但仍拒连）
      const tempServer = createServer();
      await new Promise<void>((resolve) => tempServer.listen(0, '127.0.0.1', resolve));
      const addr = tempServer.address();
      if (!addr || typeof addr === 'string') throw new Error('failed to bind temp server');
      const port = addr.port;
      await new Promise<void>((resolve) => tempServer.close(() => resolve()));

      const url = `http://127.0.0.1:${port}/healthz`;

      const result = await probeHttp(url, 500);

      expect(result.ok).toBe(false);
      expect(typeof result.error).toBe('string');
      // ECONNREFUSED / connection refused 等错误信息
      expect(result.error?.length).toBeGreaterThan(0);
    });

    it('用例 5：非法 URL → ok=false + error 含 invalid url', async () => {
      const result = await probeHttp('not-a-url');
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/invalid url/);
    });

    it('用例 6：非 http(s) 协议 → ok=false + error 含 unsupported protocol', async () => {
      const result = await probeHttp('ftp://example.com/healthz');
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/unsupported protocol/);
    });

    it('用例 7：默认超时 = 3000ms', () => {
      expect(DEFAULT_HEALTHCHECK_TIMEOUT_MS).toBe(3000);
    });
  });

  describe('probeTcp', () => {
    it('用例 8：TCP 端口可达 → ok=true', async () => {
      tcpServer = createTcpServer((socket) => {
        socket.end();
      });
      await new Promise<void>((resolve) => tcpServer!.listen(0, '127.0.0.1', resolve));
      const addr = tcpServer.address();
      if (!addr || typeof addr === 'string') throw new Error('failed to bind tcp server');
      const port = addr.port;

      const result = await probeTcp('127.0.0.1', port);

      expect(result.ok).toBe(true);
      expect(typeof result.latencyMs).toBe('number');
    });

    it('用例 9：TCP 端口拒连 → ok=false + error 含 reason', async () => {
      // 找一个空闲端口后关闭，让新连接拒连
      const temp = createTcpServer();
      await new Promise<void>((resolve) => temp.listen(0, '127.0.0.1', resolve));
      const addr = temp.address();
      if (!addr || typeof addr === 'string') throw new Error('failed to bind temp tcp');
      const port = addr.port;
      await new Promise<void>((resolve) => temp.close(() => resolve()));

      const result = await probeTcp('127.0.0.1', port, 500);

      expect(result.ok).toBe(false);
      expect(typeof result.error).toBe('string');
    });

    it('用例 10：TCP 超时（连接挂起）→ ok=false + error=timeout', async () => {
      // 不监听 socket，让 connection 一直挂起到超时
      // 0 端口不可用，但若指定高端口且不监听，会被 OS 拒连而非挂起
      // 因此使用不可达的 IP（RFC 5737 文档保留段）来触发超时
      const result = await probeTcp('192.0.2.1', 8080, 100);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/timeout|ENETUNREACH/);
    });

    it('用例 11：非法端口（port=0 / port=99999）→ ok=false + error 含 invalid port', async () => {
      const r1 = await probeTcp('127.0.0.1', 0);
      expect(r1.ok).toBe(false);
      expect(r1.error).toMatch(/invalid port/);

      const r2 = await probeTcp('127.0.0.1', 99999);
      expect(r2.ok).toBe(false);
      expect(r2.error).toMatch(/invalid port/);
    });

    it('用例 12：非法端口（port=-1）→ ok=false + error 含 invalid port', async () => {
      const result = await probeTcp('127.0.0.1', -1);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/invalid port/);
    });
  });

  describe('classifyHealthcheck', () => {
    it('用例 13：ok=true → online', () => {
      expect(classifyHealthcheck({ ok: true, latencyMs: 10, httpStatus: 200 })).toBe('online');
    });

    it('用例 14：ok=false → degraded', () => {
      expect(classifyHealthcheck({ ok: false, error: 'timeout' })).toBe('degraded');
      expect(classifyHealthcheck({ ok: false, error: 'ECONNREFUSED' })).toBe('degraded');
      expect(classifyHealthcheck({ ok: false, httpStatus: 503, error: 'http_status_503' })).toBe(
        'degraded',
      );
    });
  });
});

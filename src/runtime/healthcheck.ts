/**
 * runtime/healthcheck.ts：边缘运行时健康检查（HTTP /healthz 探测 + TCP connect）。
 *
 * 设计动机：
 *   - EdgeRuntime（DockerRuntime / BareRuntime）启动后需要周期性探测其存活。
 *   - Docker 模式：容器暴露 HTTP /healthz（端口来自容器配置）；Bare 模式：
 *     stub 进程暴露 HTTP /healthz（默认监听 127.0.0.1:<port>）。
 *   - 探测规则：
 *     - HTTP /healthz 返回 2xx → ok=true，状态 online
 *     - HTTP 非 2xx → ok=false，error 含 status code
 *     - TCP 拒连 / 超时 → ok=false，error 含 reason
 *
 * 责任链位置：
 *   - 输入：url 或 host+port + timeoutMs
 *   - 输出：HealthcheckResult（与 EdgeRuntime.healthcheck() 接口一致）
 *   - 调用方：DockerRuntime / BareRuntime.start() 内置定时器
 */

import { request as httpRequest, type RequestOptions } from 'node:http';
import { createConnection } from 'node:net';

import type { HealthcheckResult } from './types.js';

/**
 * 默认探测超时：3 秒（与 T24 步骤一致）。
 */
export const DEFAULT_HEALTHCHECK_TIMEOUT_MS = 3_000;

/**
 * probeHttp：HTTP GET /healthz 探测。
 *
 * @param url 完整 URL（含 protocol + host + port + path）
 * @param timeoutMs 超时（默认 3000）
 * @param deps 测试钩子：requestImpl（替换 node:http.request）
 */
export async function probeHttp(
  url: string,
  timeoutMs: number = DEFAULT_HEALTHCHECK_TIMEOUT_MS,
  deps?: { readonly requestImpl?: typeof httpRequest },
): Promise<HealthcheckResult> {
  const requestImpl = deps?.requestImpl ?? httpRequest;
  const start = Date.now();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch (e) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: `invalid url: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: `unsupported protocol: ${parsedUrl.protocol}`,
    };
  }

  return new Promise<HealthcheckResult>((resolve) => {
    let settled = false;
    const settle = (result: HealthcheckResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      settle({
        ok: false,
        latencyMs: Date.now() - start,
        error: 'timeout',
      });
    }, timeoutMs);
    timer.unref();

    const opts: RequestOptions = {
      method: 'GET',
      hostname: parsedUrl.hostname,
      port: parsedUrl.port ? Number(parsedUrl.port) : undefined,
      path: parsedUrl.pathname + parsedUrl.search,
      headers: { Accept: 'application/json, text/plain' },
      timeout: timeoutMs,
    };

    let req;
    try {
      req = requestImpl(opts, (res) => {
        const status = res.statusCode ?? 0;
        // drain body to release socket
        res.resume();
        if (status >= 200 && status < 300) {
          settle({ ok: true, latencyMs: Date.now() - start, httpStatus: status });
        } else {
          settle({
            ok: false,
            latencyMs: Date.now() - start,
            httpStatus: status,
            error: `http_status_${status}`,
          });
        }
      });
    } catch (e) {
      settle({
        ok: false,
        latencyMs: Date.now() - start,
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }

    req.on('error', (err) => {
      settle({
        ok: false,
        latencyMs: Date.now() - start,
        error: err.message,
      });
    });

    req.on('timeout', () => {
      req.destroy();
      // timer 也会触发，但 settle 幂等
      settle({
        ok: false,
        latencyMs: Date.now() - start,
        error: 'timeout',
      });
    });

    req.end();
  });
}

/**
 * probeTcp：TCP connect 探测（仅判断端口是否可连）。
 *
 * 用于 BareRuntime 在 HTTP /healthz 不可用时的 fallback 探测。
 *
 * @param host 主机
 * @param port 端口
 * @param timeoutMs 超时（默认 3000）
 * @param deps 测试钩子：connectImpl（替换 net.createConnection）
 */
export async function probeTcp(
  host: string,
  port: number,
  timeoutMs: number = DEFAULT_HEALTHCHECK_TIMEOUT_MS,
  deps?: {
    readonly connectImpl?: (
      port: number,
      host: string,
    ) => ReturnType<typeof createConnection>;
  },
): Promise<HealthcheckResult> {
  const start = Date.now();
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: `invalid port: ${port}`,
    };
  }
  const connectImpl =
    deps?.connectImpl ?? ((p: number, h: string) => createConnection({ port: p, host: h }));

  return new Promise<HealthcheckResult>((resolve) => {
    let settled = false;
    const settle = (result: HealthcheckResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      settle({
        ok: false,
        latencyMs: Date.now() - start,
        error: 'timeout',
      });
    }, timeoutMs);
    timer.unref();

    let socket;
    try {
      socket = connectImpl(port, host);
    } catch (e) {
      settle({
        ok: false,
        latencyMs: Date.now() - start,
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }

    socket.once('connect', () => {
      socket.end();
      settle({ ok: true, latencyMs: Date.now() - start, httpStatus: 200 });
    });

    socket.once('error', (err) => {
      settle({
        ok: false,
        latencyMs: Date.now() - start,
        error: err.message,
      });
    });

    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => {
      socket.destroy();
      settle({
        ok: false,
        latencyMs: Date.now() - start,
        error: 'timeout',
      });
    });
  });
}

/**
 * 汇总探测结果：将 HealthcheckResult 映射为 EdgeRuntime 状态信号。
 *
 * - ok=true → 'online'
 * - ok=false 但 error 含 'timeout' → 'degraded'（临时不可达）
 * - ok=false 且 error 是连接拒绝 / status 非 2xx → 'degraded'
 */
export function classifyHealthcheck(result: HealthcheckResult): 'online' | 'degraded' {
  return result.ok ? 'online' : 'degraded';
}

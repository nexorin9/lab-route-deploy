/**
 * FHIR R5 出站适配器
 *
 * POST {base}/Bundle (Content-Type: application/fhir+json)
 * 验证 2xx + 响应 Bundle
 */

import type {
  RoutingAdapter,
  RoutingContext,
  RouteResult,
  AdapterAck,
} from '../../core/pipeline/route.js';
import { RouteError } from '../../core/pipeline/route.js';

export interface FhirR5Options {
  base_url: string;
  /** 请求超时 ms（默认 15000） */
  timeoutMs?: number;
  /** 测试钩子：注入 fetch */
  fetchImpl?: typeof fetch;
}

/** 校验 body 是合法的 FHIR Bundle */
export function isFhirBundle(value: unknown): value is { resourceType: 'Bundle'; type?: string; entry?: unknown[] } {
  if (!value || typeof value !== 'object') return false;
  const obj = value as { resourceType?: unknown; type?: unknown; entry?: unknown };
  return obj.resourceType === 'Bundle';
}

function parseBundleResponse(body: unknown): AdapterAck {
  if (!body || typeof body !== 'object') {
    return {
      status: 'error',
      raw_message: 'Empty or non-object response',
      error_code: 'EMPTY_RESPONSE',
      error_message: 'Response body is empty or not an object',
      ts: new Date().toISOString(),
    };
  }
  const obj = body as { resourceType?: unknown; issue?: Array<{ severity?: string; diagnostics?: string; code?: string }> };

  // 顶层 OperationOutcome（FHIR 错误响应通常直接返回这个）
  if (obj.resourceType === 'OperationOutcome') {
    const issues = obj.issue ?? [];
    const firstErr = issues.find((i) => i.severity === 'error' || i.severity === 'fatal');
    if (firstErr) {
      return {
        status: 'error',
        raw_message: JSON.stringify(body).slice(0, 1024),
        error_code: firstErr.code,
        error_message: firstErr.diagnostics,
        ts: new Date().toISOString(),
      };
    }
  }

  if (!isFhirBundle(body)) {
    return {
      status: 'error',
      raw_message: 'Response is not a FHIR Bundle',
      error_code: 'INVALID_BUNDLE',
      error_message: 'Response resourceType is not Bundle',
      ts: new Date().toISOString(),
    };
  }
  // 在 entry 中查找 OperationOutcome（用于诊断错误）
  const entries = Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    const e = entry as { resource?: { resourceType?: string; issue?: Array<{ severity?: string; diagnostics?: string; code?: string }> } };
    if (e?.resource?.resourceType === 'OperationOutcome') {
      const issues = e.resource.issue ?? [];
      const firstErr = issues.find((i) => i.severity === 'error' || i.severity === 'fatal');
      if (firstErr) {
        return {
          status: 'error',
          raw_message: JSON.stringify(body).slice(0, 1024),
          error_code: firstErr.code,
          error_message: firstErr.diagnostics,
          ts: new Date().toISOString(),
        };
      }
    }
  }
  return {
    status: 'success',
    raw_message: `Bundle type=${body.type ?? 'unknown'} entries=${entries.length}`,
    ts: new Date().toISOString(),
  };
}

export function createFhirR5Adapter(opts: FhirR5Options): RoutingAdapter {
  const timeout = opts.timeoutMs ?? 15000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${opts.base_url.replace(/\/+$/, '')}/Bundle`;

  async function postBundle(payloadText: string, ctx: RoutingContext): Promise<RouteResult> {
    const startedAt = Date.now();
    // 解析 payload 校验是 Bundle
    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadText);
    } catch (err) {
      throw new RouteError({
        reason: 'invalid_payload',
        message: 'FHIR payload must be valid JSON',
        idempotency_key: ctx.idempotency_key,
        target_system: ctx.target_system,
        target_adapter: 'fhir-r5',
        cause: err,
      });
    }
    if (!isFhirBundle(parsed)) {
      throw new RouteError({
        reason: 'invalid_payload',
        message: 'FHIR payload resourceType must be Bundle',
        idempotency_key: ctx.idempotency_key,
        target_system: ctx.target_system,
        target_adapter: 'fhir-r5',
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/fhir+json',
          'Accept': 'application/fhir+json',
          ...(ctx.idempotency_key ? { 'Idempotency-Key': ctx.idempotency_key } : {}),
        },
        body: payloadText,
        signal: controller.signal,
      });
      clearTimeout(timer);
      const responseText = await res.text();
      let responseJson: unknown = undefined;
      try {
        responseJson = responseText ? JSON.parse(responseText) : undefined;
      } catch {
        // 非 JSON 响应保持 text
      }
      const latency = Date.now() - startedAt;
      if (!res.ok) {
        const ack = parseBundleResponse(responseJson);
        throw new RouteError({
          reason: 'protocol_error',
          message: `FHIR POST failed: HTTP ${res.status}`,
          idempotency_key: ctx.idempotency_key,
          target_system: ctx.target_system,
          target_adapter: 'fhir-r5',
          ack,
        });
      }
      const ack = parseBundleResponse(responseJson);
      if (ack.status !== 'success') {
        throw new RouteError({
          reason: 'protocol_error',
          message: `FHIR Bundle rejected: ${ack.error_message ?? 'unknown'}`,
          idempotency_key: ctx.idempotency_key,
          target_system: ctx.target_system,
          target_adapter: 'fhir-r5',
          ack,
        });
      }
      return {
        ok: true,
        ack,
        latency_ms: latency,
        idempotency_key: ctx.idempotency_key,
        attempts: 1,
      };
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof RouteError) throw err;
      // AbortError → timeout
      const isAbort = (err as { name?: string }).name === 'AbortError';
      throw new RouteError({
        reason: isAbort ? 'timeout' : 'unknown',
        message: isAbort ? `FHIR POST timeout after ${timeout}ms` : (err instanceof Error ? err.message : String(err)),
        idempotency_key: ctx.idempotency_key,
        target_system: ctx.target_system,
        target_adapter: 'fhir-r5',
        cause: err,
      });
    }
  }

  return {
    kind: 'fhir-r5',
    async push(payload, ctx) {
      const text = typeof payload === 'string' ? payload : payload.toString('utf8');
      return postBundle(text, ctx);
    },
    async healthcheck(timeoutMs) {
      const t = Date.now();
      const controller = new AbortController();
      const to = timeoutMs ?? timeout;
      const timer = setTimeout(() => controller.abort(), to);
      try {
        // 通用 metadata endpoint
        const metaUrl = `${opts.base_url.replace(/\/+$/, '')}/metadata`;
        const res = await fetchImpl(metaUrl, { method: 'GET', signal: controller.signal });
        clearTimeout(timer);
        return { ok: res.ok, latencyMs: Date.now() - t, httpStatus: res.status };
      } catch (err) {
        clearTimeout(timer);
        return {
          ok: false,
          latencyMs: Date.now() - t,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

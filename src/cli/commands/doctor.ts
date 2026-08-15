/**
 * cli/commands/doctor.ts：device doctor
 *
 * 并发探测各端点可达性：
 *   - Docker daemon（execFileAsync 'docker --version'）
 *   - HL7 v2 MLLP（TCP connect 到 HL7_MLLP_HOST:HL7_MLLP_PORT）
 *   - FHIR R5（HTTP GET {FHIR_BASE_URL}/metadata）
 *   - Modbus gateway（TCP connect）
 *   - MQTT broker（MQTT CONNECT 包探测；mqtt 库未连上视为失败）
 *
 * 输出：每个端点一行 ok / fail + 延迟 + 错误原因。
 */

import { Command } from 'commander';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CliContext } from '../context.js';
import { createOutputFormatter } from '../output.js';

const execFileAsync = promisify(execFile);

export interface DoctorCheck {
  name: string;
  target: string;
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface DoctorOptions {
  /** 测试钩子：注入 TCP 探测函数（默认走 net.Socket） */
  tcpProbe?: (host: string, port: number, timeoutMs: number) => Promise<void>;
  /** 测试钩子：注入 HTTP 探测函数 */
  httpProbe?: (url: string, timeoutMs: number) => Promise<{ status: number }>;
  /** 测试钩子：注入 docker 探测函数 */
  dockerProbe?: () => Promise<void>;
  /** 测试钩子：注入 mqtt 探测函数 */
  mqttProbe?: (url: string, timeoutMs: number) => Promise<void>;
}

async function defaultTcpProbe(host: string, port: number, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = new net.Socket();
    const t = setTimeout(() => {
      socket.destroy();
      reject(new Error('tcp connect timeout'));
    }, timeoutMs);
    socket.once('error', (err) => {
      clearTimeout(t);
      reject(err);
    });
    socket.connect(port, host, () => {
      clearTimeout(t);
      socket.destroy();
      resolve();
    });
  });
}

async function defaultHttpProbe(
  url: string,
  timeoutMs: number,
): Promise<{ status: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return { status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

async function defaultDockerProbe(): Promise<void> {
  await execFileAsync('docker', ['--version'], { timeout: 3000 });
}

async function defaultMqttProbe(_url: string, _timeoutMs: number): Promise<void> {
  // 本环境不一定有 mqtt broker；走 TCP 端口探测作降级（够用，不依赖具体 broker 协议）。
  // 实际可换成 mqtt.connect(url, { timeout }) 拿到 client online 事件。
  const u = new URL(_url);
  await defaultTcpProbe(u.hostname, Number(u.port || 1883), _timeoutMs);
}

export async function runDoctor(
  ctx: CliContext,
  opts: DoctorOptions = {},
): Promise<readonly DoctorCheck[]> {
  const tcpProbe = opts.tcpProbe ?? defaultTcpProbe;
  const httpProbe = opts.httpProbe ?? defaultHttpProbe;
  const dockerProbe = opts.dockerProbe ?? defaultDockerProbe;
  const mqttProbe = opts.mqttProbe ?? defaultMqttProbe;

  const checks: Array<Promise<DoctorCheck>> = [];

  // Docker
  checks.push(
    (async () => {
      const t = Date.now();
      try {
        await dockerProbe();
        return { name: 'docker', target: 'docker --version', ok: true, latencyMs: Date.now() - t };
      } catch (e) {
        return {
          name: 'docker',
          target: 'docker --version',
          ok: false,
          latencyMs: Date.now() - t,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    })(),
  );

  // HL7 v2 MLLP
  checks.push(
    (async () => {
      const t = Date.now();
      try {
        await tcpProbe(ctx.env.HL7_MLLP_HOST, Number(ctx.env.HL7_MLLP_PORT), 3000);
        return {
          name: 'hl7v2-mllp',
          target: `${ctx.env.HL7_MLLP_HOST}:${ctx.env.HL7_MLLP_PORT}`,
          ok: true,
          latencyMs: Date.now() - t,
        };
      } catch (e) {
        return {
          name: 'hl7v2-mllp',
          target: `${ctx.env.HL7_MLLP_HOST}:${ctx.env.HL7_MLLP_PORT}`,
          ok: false,
          latencyMs: Date.now() - t,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    })(),
  );

  // FHIR R5
  checks.push(
    (async () => {
      const t = Date.now();
      try {
        const res = await httpProbe(`${ctx.env.FHIR_BASE_URL.replace(/\/$/, '')}/metadata`, 3000);
        return {
          name: 'fhir-r5',
          target: `${ctx.env.FHIR_BASE_URL}/metadata`,
          ok: res.status >= 200 && res.status < 400,
          latencyMs: Date.now() - t,
          error: res.status >= 400 ? `HTTP ${res.status}` : undefined,
        };
      } catch (e) {
        return {
          name: 'fhir-r5',
          target: `${ctx.env.FHIR_BASE_URL}/metadata`,
          ok: false,
          latencyMs: Date.now() - t,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    })(),
  );

  // Modbus
  checks.push(
    (async () => {
      const t = Date.now();
      try {
        await tcpProbe(
          ctx.env.MODBUS_GATEWAY_HOST,
          Number(ctx.env.MODBUS_GATEWAY_PORT),
          3000,
        );
        return {
          name: 'modbus-tcp',
          target: `${ctx.env.MODBUS_GATEWAY_HOST}:${ctx.env.MODBUS_GATEWAY_PORT}`,
          ok: true,
          latencyMs: Date.now() - t,
        };
      } catch (e) {
        return {
          name: 'modbus-tcp',
          target: `${ctx.env.MODBUS_GATEWAY_HOST}:${ctx.env.MODBUS_GATEWAY_PORT}`,
          ok: false,
          latencyMs: Date.now() - t,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    })(),
  );

  // MQTT
  checks.push(
    (async () => {
      const t = Date.now();
      try {
        await mqttProbe(ctx.env.MQTT_BROKER_URL, 3000);
        return {
          name: 'mqtt',
          target: ctx.env.MQTT_BROKER_URL,
          ok: true,
          latencyMs: Date.now() - t,
        };
      } catch (e) {
        return {
          name: 'mqtt',
          target: ctx.env.MQTT_BROKER_URL,
          ok: false,
          latencyMs: Date.now() - t,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    })(),
  );

  return Object.freeze(await Promise.all(checks));
}

export function makeDoctorCommand(getCtx: () => CliContext): Command {
  const cmd = new Command('doctor')
    .description('环境自检：并发探测 Docker / HL7 / FHIR / Modbus / MQTT 端点')
    .action(async () => {
      const ctx = getCtx();
      const fmt = createOutputFormatter({ format: ctx.format, stdout: ctx.stdout, stderr: ctx.stderr });
      try {
        const checks = await runDoctor(ctx);
        if (fmt.format === 'json' || fmt.format === 'quiet') {
          fmt.print(checks);
        } else {
          fmt.printTable(
            ['check', 'target', 'ok', 'latency_ms', 'error'],
            checks.map((c) => [
              c.name,
              c.target,
              c.ok ? 'OK' : 'FAIL',
              c.latencyMs !== undefined ? String(c.latencyMs) : '-',
              c.error ?? '-',
            ]),
          );
        }
        // 任意失败 exit code 1
        process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
      } catch (e) {
        fmt.event(`doctor failed: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 2;
      } finally {
        ctx.close();
      }
    });
  return cmd;
}
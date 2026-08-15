/**
 * runtime/bare.ts：裸机边缘运行时。
 *
 * 源产品能力参考（github_ref/openship/packages/adapters/src/runtime/index.ts）：
 *   - BareRuntime / BareRuntimeOptions
 *   - 不依赖 Docker，本地起 child_process
 *
 * 适配到本产品的差别：
 *   - 源项目 BareRuntime 起 Web 服务（OpenResty/nginx）；本项目 BareRuntime 起
 *     一个 Node 子进程跑「协议桥脚本」占位（bin/edge-stub.js），不实际解析
 *     HL7/ASTM/DICOM/MQTT/Modbus 字节流，但能让编排层端到端跑通。
 *   - 状态推进：start() → online；进程 exit code≠0 → degraded；stop() → offline。
 *   - 真实协议栈由 T18 parsers + T19 fixtures 接入；本任务只搭骨架。
 *
 * 责任链位置：
 *   - 输入：EdgeRuntime 构造参数 + image reference（用作 child_process 标记）
 *   - 输出：实现 EdgeRuntime 的 BareRuntime 实例
 *   - 调用方：factory.ts、编排层、T15 golden e2e
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { classifyHealthcheck, probeHttp } from './healthcheck.js';
import {
  DEFAULT_RESTART_POLICY,
  exponentialRestart,
  shouldRestart,
  type RestartPolicyOptions,
} from './restart-policy.js';
import type {
  EdgeRuntime,
  EdgeRuntimeMode,
  EdgeRuntimeStatus,
  HealthcheckResult,
  RestartHandle,
  RestartRuntimeEvent,
} from './types.js';

/**
 * BareRuntime 构造选项。
 */
export interface BareRuntimeOptions {
  readonly asset_id: string;
  /** 镜像 reference（用于 child_process 标记与 CLI 展示）。 */
  readonly imageReference?: string;
  /** 测试钩子：自定义 spawner；缺省走真实 child_process.spawn。 */
  readonly spawn?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** 健康检查命令；缺省走 process 是否仍在运行。 */
  readonly healthcheckTimeoutMs?: number;
  /** 自定义 stub 脚本路径；缺省走本仓库自带的 bin/edge-stub.js。 */
  readonly stubScriptPath?: string;
  /** 健康检查 URL（默认 http://127.0.0.1:8080/healthz）。 */
  readonly healthcheckUrl?: string;
  /** 健康检查间隔（默认 10000ms）。 */
  readonly healthcheckIntervalMs?: number;
  /** 重启策略。 */
  readonly restartPolicy?: RestartPolicyOptions;
  /** 测试钩子：自定义 HTTP probe。 */
  readonly healthcheckProbe?: typeof probeHttp;
  /** 测试钩子：时间源。 */
  readonly now?: () => Date;
}

/**
 * Bare 边缘运行时：本地 child_process 起协议桥脚本。
 *
 * 实现要点：
 *   - start() 启动子进程，状态 starting → online
 *   - 子进程 exit code≠0 → degraded（但不抛错，给编排层记录事件的机会）
 *   - stop() 发 SIGTERM → 等 3s → SIGKILL（幂等）
 *   - healthcheck() 检查子进程仍 alive
 *   - recordDataEvent / recordHeartbeat 让状态从 degraded 回流 online
 *   - T24：内置 healthcheck 定时器 + restart 策略（与 DockerRuntime 对齐）
 */
export class BareRuntime extends EventEmitter implements EdgeRuntime {
  readonly mode: EdgeRuntimeMode = 'bare';
  readonly asset_id: string;

  private readonly imageReference: string | undefined;
  private readonly spawnFn: BareRuntimeOptions['spawn'];
  private readonly healthcheckTimeoutMs: number;
  private readonly stubScriptPath: string;
  private readonly healthcheckUrl: string;
  private readonly healthcheckIntervalMs: number;
  private readonly restartOptions: Required<RestartPolicyOptions>;
  private readonly healthcheckProbe: typeof probeHttp;
  private readonly now: () => Date;

  private _status: EdgeRuntimeStatus = 'starting';
  private child: ChildProcess | null = null;
  private lastDataAt: number | null = null;
  private lastHeartbeatAt: number | null = null;
  private lastError: string | null = null;

  // T24：健康检查 / 重启相关字段
  private healthInterval: ReturnType<typeof setInterval> | null = null;
  private restartAttempt = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly restartEvents: RestartRuntimeEvent[] = [];
  /** 标记是否主动 stop（避免与 restart worker 抢同一个进程） */
  private stoppedByUser = false;

  constructor(opts: BareRuntimeOptions) {
    super();
    this.asset_id = opts.asset_id;
    this.imageReference = opts.imageReference;
    this.spawnFn =
      opts.spawn ??
      ((cmd, args, env) => {
        const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        return child;
      });
    this.healthcheckTimeoutMs = opts.healthcheckTimeoutMs ?? 3000;
    this.stubScriptPath = opts.stubScriptPath ?? './bin/edge-stub.js';
    this.healthcheckUrl = opts.healthcheckUrl ?? 'http://127.0.0.1:8080/healthz';
    this.healthcheckIntervalMs = opts.healthcheckIntervalMs ?? 10_000;
    this.restartOptions = { ...DEFAULT_RESTART_POLICY, ...(opts.restartPolicy ?? {}) };
    this.healthcheckProbe = opts.healthcheckProbe ?? probeHttp;
    this.now = opts.now ?? (() => new Date());
  }

  status(): EdgeRuntimeStatus {
    return this._status;
  }

  async start(): Promise<void> {
    if (this._status === 'online' && this.child && this.child.exitCode === null) {
      return;
    }
    this.stoppedByUser = false;
    this.setStatus('starting');
    this.lastError = null;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      EDGE_ASSET_ID: this.asset_id,
      EDGE_IMAGE_REFERENCE: this.imageReference ?? '',
      EDGE_STUB_MODE: '1',
    };

    return new Promise<void>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn!('node', [this.stubScriptPath], env);
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
        this.setStatus('degraded');
        reject(e);
        return;
      }
      this.child = child;

      let resolved = false;
      const onSpawnError = (err: Error): void => {
        if (resolved) return;
        resolved = true;
        this.lastError = err.message;
        this.setStatus('degraded');
        reject(err);
      };
      child.once('error', onSpawnError);

      child.once('spawn', () => {
        if (resolved) return;
        resolved = true;
        this.setStatus('online');
        this.restartAttempt = 0;
        resolve();
      });

      // 如果 spawn event 在 200ms 内没触发（多数情况下 spawn() 是同步触发的），
      // 主动确认 child 已启动。这里用 setImmediate 等下一个 tick，足够 spawn event
      // 被处理；若 500ms 仍未触发，认为启动失败。
      setTimeout(() => {
        if (resolved) return;
        if (child.pid && child.exitCode === null) {
          resolved = true;
          this.setStatus('online');
          this.restartAttempt = 0;
          resolve();
        }
      }, 500).unref();

      child.on('exit', (code, signal) => {
        if (this.stoppedByUser || this._status === 'offline') return; // 主动 stop
        const wasOnline = this._status === 'online' || this._status === 'starting';
        if (code === 0) {
          this.setStatus('offline');
        } else {
          this.lastError = `child exited code=${code} signal=${signal ?? 'null'}`;
          this.setStatus('degraded');
        }
        this.child = null;
        // T24：进程意外退出 → 触发 restart worker
        // 仅在之前已成功启动过的情况下重启，避免「首次 start 就崩」无限重启
        if (wasOnline && !this.stoppedByUser) {
          this.scheduleRestartAfterFailure(`exit_code_${code ?? 'null'}`);
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.stoppedByUser = true;
    const child = this.child;
    this.setStatus('offline');
    this.stopHealthMonitor();
    this.clearRestartTimer();
    if (!child) {
      this.child = null;
      return;
    }

    return new Promise<void>((resolve) => {
      const onExit = (): void => {
        clearTimeout(killTimer);
        this.child = null;
        resolve();
      };
      child.once('exit', onExit);
      try {
        child.kill('SIGTERM');
      } catch {
        /* swallow */
      }
      // 3 秒未退出 → SIGKILL
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* swallow */
        }
      }, 3000);
      killTimer.unref();
    });
  }

  async healthcheck(): Promise<HealthcheckResult> {
    const start = Date.now();
    if (!this.child || this.child.exitCode !== null) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: this.lastError ?? 'child not running',
      };
    }
    // Bare 模式：HTTP /healthz 探测（edge-stub 默认监听 8080）。
    // 设计选择：
    //   - HTTP 2xx → ok=true（精准：协议桥确认在线）
    //   - HTTP 非 2xx（拿到响应但状态异常）→ ok=false + httpStatus（触发 restart）
    //   - HTTP 不可达（timeout / ECONNREFUSED / ENETUNREACH）→ 降级为「进程存活」
    //     判断返回 ok=true（兼容 T07「child.pid alive 即视为在线」语义；真实医院环境
    //     edge-stub 不一定暴露 HTTP /healthz，仍走 child 存活路径）
    try {
      const httpResult = await this.healthcheckProbe(
        this.healthcheckUrl,
        this.healthcheckTimeoutMs,
      );
      if (httpResult.ok) {
        return { ok: true, latencyMs: Date.now() - start, httpStatus: httpResult.httpStatus };
      }
      // 区分「拿到响应但状态非 2xx」与「不可达」
      if (httpResult.httpStatus !== undefined) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          httpStatus: httpResult.httpStatus,
          error: httpResult.error ?? `http_status_${httpResult.httpStatus}`,
        };
      }
      // 不可达：child 仍在 → 视为在线（不触发 restart）
      return { ok: true, latencyMs: Date.now() - start };
    } catch {
      // probe 抛错（如 DNS / socket 错误）→ 降级为「进程存活」
      return { ok: true, latencyMs: Date.now() - start };
    }
  }

  recordDataEvent(payload?: Readonly<Record<string, unknown>>): void {
    this.lastDataAt = Date.now();
    this.emit('data', { asset_id: this.asset_id, ...(payload ?? {}) });
    if (this._status === 'degraded' || this._status === 'offline') {
      this.setStatus('online');
    }
  }

  recordHeartbeat(): void {
    this.lastHeartbeatAt = Date.now();
    if (this._status === 'degraded' || this._status === 'offline') {
      this.setStatus('online');
    }
  }

  /** 测试用：当前子进程 pid；null 表示未启动或已退出。 */
  getChildPid(): number | null {
    return this.child?.pid ?? null;
  }

  /** 测试用：last data event 时间戳（ms）。 */
  getLastDataAt(): number | null {
    return this.lastDataAt;
  }

  /** 测试用：last error 信息。 */
  getLastError(): string | null {
    return this.lastError;
  }

  // ===== T24：内置健康检查 + 重启策略 =====

  /**
   * 启动健康检查定时器（幂等）。
   *
   * 与 DockerRuntime 同等行为：失败 → degraded → exponential restart。
   */
  startHealthMonitor(): RestartHandle {
    if (this.healthInterval) {
      return {
        cancel: () => this.stopHealthMonitor(),
        isRunning: () => this.healthInterval !== null,
      };
    }
    this.healthInterval = setInterval(() => {
      void this.runHealthCheckTick();
    }, this.healthcheckIntervalMs);
    if (
      typeof (this.healthInterval as { unref?: () => void }).unref === 'function'
    ) {
      (this.healthInterval as { unref: () => void }).unref();
    }
    return {
      cancel: () => this.stopHealthMonitor(),
      isRunning: () => this.healthInterval !== null,
    };
  }

  stopHealthMonitor(): void {
    if (this.healthInterval !== null) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
  }

  /** 测试用：当前重启 attempt 计数。 */
  getRestartAttempt(): number {
    return this.restartAttempt;
  }

  /** 测试用：最近 N 条 restart 事件（不可变快照）。 */
  getRestartEvents(): readonly RestartRuntimeEvent[] {
    return Object.freeze([...this.restartEvents]);
  }

  /** 测试用：是否被用户主动 stop。 */
  isStoppedByUser(): boolean {
    return this.stoppedByUser;
  }

  /**
   * 跑一次 healthcheck（内部 + 测试可调用）。
   * 与 DockerRuntime 行为对齐：失败 → degraded → exponential restart。
   */
  async runHealthCheckTick(): Promise<void> {
    const result = await this.healthcheck();
    if (result.ok) {
      if (this._status === 'degraded') {
        this.recordHeartbeat();
      }
      return;
    }
    this.appendRestartEvent({
      type: 'healthcheck_failed',
      asset_id: this.asset_id,
      httpStatus: result.httpStatus,
      error: result.error ?? 'unknown',
      at: this.now().toISOString(),
    });
    this.setStatus(classifyHealthcheck(result));
    this.scheduleRestartAfterFailure(result.error ?? 'unknown');
  }

  private scheduleRestartAfterFailure(reason: string): void {
    const nextAttempt = this.restartAttempt + 1;
    if (!shouldRestart(nextAttempt, this.restartOptions)) {
      this.appendRestartEvent({
        type: 'restart_exhausted',
        asset_id: this.asset_id,
        attempts: nextAttempt,
        at: this.now().toISOString(),
      });
      return;
    }
    const delayMs = exponentialRestart(nextAttempt, this.restartOptions);
    this.appendRestartEvent({
      type: 'restart_scheduled',
      asset_id: this.asset_id,
      attempt: nextAttempt,
      delayMs,
      at: this.now().toISOString(),
    });
    this.clearRestartTimer();
    this.restartTimer = setTimeout(() => {
      void this.executeRestart(nextAttempt, reason);
    }, delayMs);
    if (typeof (this.restartTimer as { unref?: () => void }).unref === 'function') {
      (this.restartTimer as { unref: () => void }).unref();
    }
  }

  private async executeRestart(attempt: number, _reason: string): Promise<void> {
    this.restartAttempt = attempt;
    let success = false;
    try {
      await this.start();
      success = this._status === 'online';
    } catch {
      success = false;
    }
    this.appendRestartEvent({
      type: 'restart_attempted',
      asset_id: this.asset_id,
      attempt,
      success,
      at: this.now().toISOString(),
    });
    if (!success) {
      this.scheduleRestartAfterFailure('restart_failed');
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private appendRestartEvent(event: RestartRuntimeEvent): void {
    this.restartEvents.push(event);
    // 保留最近 100 条
    if (this.restartEvents.length > 100) {
      this.restartEvents.shift();
    }
  }

  private setStatus(next: EdgeRuntimeStatus): void {
    if (this._status === next) return;
    this._status = next;
    this.emit('status', next);
  }
}

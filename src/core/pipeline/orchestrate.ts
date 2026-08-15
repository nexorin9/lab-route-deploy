/**
 * orchestrate.ts：devicePipeline.orchestrate 端到端编排。
 *
 * 源产品能力参考（github_ref/openship/apps/api/src/modules/deployments/compose/index.ts）：
 *   - executeComposePipeline(opts) 顺序执行 build → deploy → 钩子
 *   - 阶段失败抛 ComposePipelineError + stage 字段
 *   - 共享 lifecycle hooks（preflight / post-deploy / failure）
 *
 * 适配到本产品的差别：
 *   - 源项目是「Docker Compose 部署」；我们这里是「设备协议生命周期」。
 *   - 4 阶段：detect → build → runEdgeRuntime → routeSample
 *     (writeAuditEvent 由 T10 ledger 实现；T09 调用 emitter 占位接口)
 *   - 阶段失败抛 PipelineStageError，包含 stage + asset_id + cause + 整个已收集事件
 *   - 编排层不直接 import ledger；通过 DeviceEventEmitter 解耦，T10 换实现即可
 *
 * 责任链位置：
 *   - 输入：DeviceManifest（已校验）+ 协议上下文 + 运行时 + 出站 adapter
 *   - 输出：OrchestrateResult { snapshot_hash, runtime, route_result, events[] }
 *   - 调用方：T11 CLI device deploy、T12 API POST /devices/:id/deploy、T15 golden e2e
 */

import { Buffer } from 'node:buffer';
import { validateManifest } from '../manifest/validate.js';
import type { DeviceManifest } from '../manifest/schema.js';
import type { ProtocolRegistry, DetectorCandidate } from '../protocols/registry.js';
import type { EdgeRuntime } from '../../runtime/types.js';
import {
  type RouteResult,
  type RoutingAdapter,
  type RoutingContext,
  assertValidIdempotencyKey,
} from './route.js';
import { runEdgeBuildPipeline, BuildError } from './build.js';
import { createInMemoryLogger, type BuildLogger } from './logger.js';
import {
  createInMemoryEventEmitter,
  type DeviceEventEmitter,
  type DeviceEvent,
} from './events.js';

/**
 * 流水线阶段标签。
 *
 * - detect    协议识别
 * - build     边缘容器配置生成（含 snapshot hash）
 * - run       边缘运行时启动
 * - route     样本数据出站推送（含 ACK）
 * - audit     落审计事件（待 T10 接入 ledger）
 */
export type PipelineStage = 'detect' | 'build' | 'run' | 'route' | 'audit';

/**
 * 编排阶段失败异常。
 *
 * 抛出时机：任一阶段失败（validate / build / run / route / audit），
 *          编排层捕获后封装为 PipelineStageError 并由 emit('error') 通知订阅者。
 *
 * 字段：stage（失败阶段）+ asset_id + cause（底层异常）+ events（已收集事件）。
 */
export class PipelineStageError extends Error {
  override readonly name = 'PipelineStageError';
  readonly stage: PipelineStage;
  readonly asset_id?: string;
  override readonly cause?: unknown;
  readonly events: readonly DeviceEvent[];

  constructor(args: {
    stage: PipelineStage;
    message: string;
    asset_id?: string;
    cause?: unknown;
    events: readonly DeviceEvent[];
  }) {
    super(args.message);
    this.stage = args.stage;
    if (args.asset_id) this.asset_id = args.asset_id;
    if (args.cause !== undefined) this.cause = args.cause;
    this.events = args.events;
  }
}

/**
 * 编排结果（4 阶段全部成功）。
 */
export interface OrchestrateResult {
  /** 设备声明的 snapshot hash（来自 build 阶段） */
  readonly snapshot_hash: string;
  /** 已识别的协议（来自 detect 阶段） */
  readonly protocol: DeviceManifest['protocol'];
  /** 边缘运行时实例（已 start，推到 online 状态） */
  readonly runtime: EdgeRuntime;
  /** 样本数据出站结果（含 ACK） */
  readonly route_result: RouteResult;
  /** 编排过程中收集的所有事件（detected / built / online / sample_ack / ...） */
  readonly events: readonly DeviceEvent[];
}

/**
 * 编排输入上下文（依赖注入）。
 *
 * - registry    协议探测器注册表（用于 detect 阶段）
 * - runtime     边缘运行时实例（已构造但未 start；编排层负责调用 start）
 * - adapter     出站路由适配器（用于 route 阶段）
 * - emitter     事件发射器（编排层 emit/订阅，T10 ledger 替换为 SQLite）
 * - logger      BuildLogger（缺省走 in-memory logger）
 * - sampleBytes 脱敏样本字节流（用于 detect 阶段；可空，探测器会基于 endpoint 推断）
 * - idempotencyKey 路由阶段幂等键（缺省 `idemp:<asset_id>:<snapshot_hash>`）
 * - now         时间戳工厂（测试可注入）
 * - payload     路由阶段推送的字节（缺省用 sampleBytes）
 */
export interface OrchestrateContext {
  registry: ProtocolRegistry;
  runtime: EdgeRuntime;
  adapter: RoutingAdapter;
  emitter?: DeviceEventEmitter;
  logger?: BuildLogger;
  sampleBytes?: Buffer | Uint8Array | null;
  idempotencyKey?: string;
  now?: () => Date;
  payload?: Buffer | Uint8Array;
}

/**
 * 编排命名空间（devicePipeline.orchestrate）。
 *
 * 命名空间式导出便于后续扩展其它端到端编排（如 rollbackPipeline.orchestrate）
 * 而不污染顶层 import。
 */
export const devicePipeline = {
  /**
   * 顺序执行 detect → build → run → route → audit。
   *
   * 行为约定：
   *   1. validate（manifest 已校验；若未校验先走 validateManifest）
   *   2. detect：跑 registry.detectOrThrow；抛 ProtocolNotDetectedError → wrap 成
   *      PipelineStageError('detect')
   *   3. build：runEdgeBuildPipeline；抛 BuildError → wrap 成 PipelineStageError('build')
   *   4. run：runtime.start()；start 抛错 → wrap 成 PipelineStageError('run')
   *   5. route：adapter.push(payload, ctx)；抛 RouteError → wrap 成 PipelineStageError('route')
   *   6. audit：emit('sample_ack') + emit('online')；本任务阶段不抛错
   *
   * 任何阶段失败：以 emit('error') 记录 + 抛 PipelineStageError。
   * 阶段中途抛错：runtime 应当被 stop（T11/T12 由调用方负责；本函数不强制 stop，
   *             因为编排可能需要回滚而非 stop）。
   */
  async orchestrate(manifest: DeviceManifest, ctx: OrchestrateContext): Promise<OrchestrateResult> {
    const logger = ctx.logger ?? createInMemoryLogger({ now: ctx.now });
    const emitter = ctx.emitter ?? createInMemoryEventEmitter({ now: ctx.now });

    const events: DeviceEvent[] = [];

    function emitAndRecord(event: Omit<DeviceEvent, 'ts'> & { ts?: string }): void {
      emitter.emit(event);
      // 本地事件缓冲（用于 PipelineStageError.events 字段）
      const e: DeviceEvent = Object.freeze({
        ...event,
        ts: event.ts ?? (ctx.now?.() ?? new Date()).toISOString(),
      });
      events.push(e);
    }

    // ── Stage 1: detect ────────────────────────────────────────────────
    let selected: DetectorCandidate;
    try {
      logger.info('orchestrate', 'detect:start', { asset_id: manifest.asset_id });
      selected = ctx.registry.detectOrThrow(manifest, ctx.sampleBytes ?? null);
      emitAndRecord({
        type: 'detected',
        asset_id: manifest.asset_id,
        protocol: selected.protocol,
        stage: 'detect',
        message: `protocol detected: ${selected.protocol} via ${selected.detector} (confidence=${selected.confidence.toFixed(2)})`,
        confidence: selected.confidence,
        fields: { detector: selected.detector, hints: selected.hints },
      });
      logger.info('orchestrate', 'detect:ok', {
        asset_id: manifest.asset_id,
        protocol: selected.protocol,
        confidence: selected.confidence,
      });
    } catch (e) {
      emitAndRecord({
        type: 'error',
        asset_id: manifest.asset_id,
        stage: 'detect',
        message: e instanceof Error ? e.message : String(e),
        error: {
          name: e instanceof Error ? e.name : 'UnknownError',
          message: e instanceof Error ? e.message : String(e),
          stage: 'detect',
        },
      });
      throw new PipelineStageError({
        stage: 'detect',
        message: `detect stage failed: ${e instanceof Error ? e.message : String(e)}`,
        asset_id: manifest.asset_id,
        cause: e,
        events: Object.freeze([...events]),
      });
    }

    // ── Stage 2: build ─────────────────────────────────────────────────
    let buildResult: ReturnType<typeof runEdgeBuildPipeline>;
    try {
      logger.info('orchestrate', 'build:start', {
        asset_id: manifest.asset_id,
        protocol: selected.protocol,
      });
      buildResult = runEdgeBuildPipeline(manifest, {
        protocol: selected.protocol,
        logger,
      });
      emitAndRecord({
        type: 'built',
        asset_id: manifest.asset_id,
        snapshot_hash: buildResult.snapshot_hash,
        protocol: buildResult.protocol,
        stage: 'build',
        message: `container config generated: ${buildResult.container_config.reference}`,
        fields: {
          image: buildResult.container_config.image,
          port_count: buildResult.container_config.ports.length,
        },
      });
      logger.info('orchestrate', 'build:ok', {
        asset_id: manifest.asset_id,
        snapshot_hash: buildResult.snapshot_hash,
      });
    } catch (e) {
      emitAndRecord({
        type: 'error',
        asset_id: manifest.asset_id,
        stage: 'build',
        message: e instanceof Error ? e.message : String(e),
        error: {
          name: e instanceof Error ? e.name : 'UnknownError',
          message: e instanceof Error ? e.message : String(e),
          stage: 'build',
        },
      });
      // BuildError 已有 stage 字段，再次透传（validate/freeze/generate 全部映射为 'build' 阶段错误）
      const stage: PipelineStage = 'build';
      throw new PipelineStageError({
        stage,
        message: `build stage failed: ${e instanceof Error ? e.message : String(e)}`,
        asset_id: manifest.asset_id,
        cause: e,
        events: Object.freeze([...events]),
      });
    }

    // ── Stage 3: run ───────────────────────────────────────────────────
    try {
      logger.info('orchestrate', 'run:start', {
        asset_id: manifest.asset_id,
        mode: ctx.runtime.mode,
      });
      // 启动运行时（start 内部：starting → online）
      await awaitStart(ctx.runtime);
      emitAndRecord({
        type: 'online',
        asset_id: manifest.asset_id,
        snapshot_hash: buildResult.snapshot_hash,
        protocol: buildResult.protocol,
        stage: 'run',
        message: `runtime online (mode=${ctx.runtime.mode})`,
        fields: { mode: ctx.runtime.mode, status: ctx.runtime.status() },
      });
      logger.info('orchestrate', 'run:ok', {
        asset_id: manifest.asset_id,
        status: ctx.runtime.status(),
      });
    } catch (e) {
      emitAndRecord({
        type: 'error',
        asset_id: manifest.asset_id,
        snapshot_hash: buildResult.snapshot_hash,
        protocol: buildResult.protocol,
        stage: 'run',
        message: e instanceof Error ? e.message : String(e),
        error: {
          name: e instanceof Error ? e.name : 'UnknownError',
          message: e instanceof Error ? e.message : String(e),
          stage: 'run',
        },
      });
      throw new PipelineStageError({
        stage: 'run',
        message: `run stage failed: ${e instanceof Error ? e.message : String(e)}`,
        asset_id: manifest.asset_id,
        cause: e,
        events: Object.freeze([...events]),
      });
    }

    // ── Stage 4: route ─────────────────────────────────────────────────
    let routeResult: RouteResult;
    try {
      const idempotencyKey =
        ctx.idempotencyKey ?? `idemp:${manifest.asset_id}:${buildResult.snapshot_hash}`;
      assertValidIdempotencyKey(idempotencyKey);

      const routeCtx: RoutingContext = {
        idempotency_key: idempotencyKey,
        asset_id: manifest.asset_id,
        target_system: manifest.target_system,
        target_adapter: manifest.target_adapter,
        snapshot_hash: buildResult.snapshot_hash,
      };

      const payload = ctx.payload
        ? Buffer.isBuffer(ctx.payload)
          ? ctx.payload
          : Buffer.from(ctx.payload)
        : ctx.sampleBytes
        ? Buffer.isBuffer(ctx.sampleBytes)
          ? ctx.sampleBytes
          : Buffer.from(ctx.sampleBytes)
        : Buffer.alloc(0);

      logger.info('orchestrate', 'route:start', {
        asset_id: manifest.asset_id,
        target_adapter: manifest.target_adapter,
        idempotency_key: idempotencyKey,
      });
      routeResult = await ctx.adapter.push(payload, routeCtx);
      emitAndRecord({
        type: 'sample_ack',
        asset_id: manifest.asset_id,
        snapshot_hash: buildResult.snapshot_hash,
        protocol: buildResult.protocol,
        target_system: manifest.target_system,
        target_adapter: manifest.target_adapter,
        stage: 'route',
        message: `sample acknowledged: status=${routeResult.ack?.status ?? 'unknown'}`,
        fields: {
          idempotency_key: idempotencyKey,
          control_id: routeResult.control_id,
          latency_ms: routeResult.latency_ms,
          attempts: routeResult.attempts,
        },
      });
      logger.info('orchestrate', 'route:ok', {
        asset_id: manifest.asset_id,
        status: routeResult.ack?.status,
        latency_ms: routeResult.latency_ms,
      });
    } catch (e) {
      emitAndRecord({
        type: 'error',
        asset_id: manifest.asset_id,
        snapshot_hash: buildResult.snapshot_hash,
        protocol: buildResult.protocol,
        target_system: manifest.target_system,
        target_adapter: manifest.target_adapter,
        stage: 'route',
        message: e instanceof Error ? e.message : String(e),
        error: {
          name: e instanceof Error ? e.name : 'UnknownError',
          message: e instanceof Error ? e.message : String(e),
          stage: 'route',
        },
      });
      throw new PipelineStageError({
        stage: 'route',
        message: `route stage failed: ${e instanceof Error ? e.message : String(e)}`,
        asset_id: manifest.asset_id,
        cause: e,
        events: Object.freeze([...events]),
      });
    }

    // ── Stage 5: audit ─────────────────────────────────────────────────
    // T10 才会真正写入 SQLite 持久化；T09 这里只确保 emit 已成功（sample_ack），
    // 编排层不再额外 emit 'audit' 事件——避免与 T10 ledger 写入时机冲突。
    logger.info('orchestrate', 'audit:recorded', {
      asset_id: manifest.asset_id,
      snapshot_hash: buildResult.snapshot_hash,
      event_count: events.length,
    });

    return {
      snapshot_hash: buildResult.snapshot_hash,
      protocol: buildResult.protocol,
      runtime: ctx.runtime,
      route_result: routeResult,
      events: Object.freeze([...events]),
    };
  },
};

/**
 * awaitStart：edgeRuntime.start() 返回 Promise，直接 await 即可；
 * 这里抽成函数仅为给 logger.info 调用点留注释位置。
 */
function awaitStart(runtime: EdgeRuntime): Promise<void> {
  return runtime.start();
}

/**
 * 便捷封装：如果调用方手里是 raw 输入（未校验 manifest），先 validate 再 orchestrate。
 * 失败抛 PipelineStageError('detect')，因为本任务把 manifest 校验一并归到 detect 阶段
 * 入口校验（编排层职责）。
 */
export async function orchestrateFromInput(
  input: unknown,
  ctx: OrchestrateContext,
): Promise<OrchestrateResult> {
  const validated = validateManifest(input);
  if (!validated.ok) {
    const emitter = ctx.emitter ?? createInMemoryEventEmitter({ now: ctx.now });
    const message = `manifest validation failed (${validated.errors.length} error(s)): ${validated.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join('; ')}`;
    emitter.emit({
      type: 'error',
      asset_id: 'unknown',
      stage: 'detect',
      message,
      error: { name: 'ManifestValidationError', message, stage: 'detect' },
    });
    throw new PipelineStageError({
      stage: 'detect',
      message,
      events: Object.freeze(emitter.list()),
    });
  }
  return await devicePipeline.orchestrate(validated.manifest, ctx);
}

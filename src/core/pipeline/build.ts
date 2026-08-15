/**
 * build.ts：边缘协议容器构建流水线。
 *
 * 源产品能力参考（github_ref/openship/packages/adapters/src/runtime/index.ts）：
 *   - runBuildPipeline(deployment, opts) → { container_config, build_log, ... }
 *   - BuildLogger 接口（info/warn/error + 阶段标记）
 *   - 阶段顺序：validate → freeze → generate
 *
 * 适配到本产品的差别：
 *   - 源项目是「deployment YAML → Docker 镜像 + TLS + Cloud」；
 *   - 我们这里是「DeviceManifest → 协议容器配置 + snapshot 哈希」，TLS/Cloud 由
 *     院内专线承担，不在流水线内。
 *   - 阶段命名与源保持一致：validate / freeze / generate（供审计与对账）。
 *
 * 责任链位置：
 *   - 输入：DeviceManifest（已过 zod schema 校验）
 *   - 输出：EdgeBuildResult（含 snapshot_hash + ContainerConfig + 阶段日志）
 *   - 调用方：T09 编排层（orchestrate.ts）会包一层 "detect → build → run → route"
 */

import { ManifestValidationError, type DeviceManifest, type ProtocolKind } from '../manifest/schema.js';
import { freezeSnapshot, type FrozenSnapshot } from '../manifest/snapshot.js';
import { validateManifestOrThrow } from '../manifest/validate.js';
import { generateContainerConfig, type ContainerConfig } from './container-config.js';
import type { BuildLogger } from './logger.js';

/**
 * 边缘协议容器构建结果。
 */
export interface EdgeBuildResult {
  /** 设备声明的 sha256 哈希（与 freezeSnapshot 一致）。 */
  readonly snapshot_hash: string;
  /** 冻结时间（ISO 8601 UTC）。 */
  readonly frozen_at: string;
  /** 设备资产号（冗余字段，便于 CLI 展示）。 */
  readonly asset_id: string;
  /** 已识别协议（来自 detect 阶段；本步接受外部传入，避免循环依赖）。 */
  readonly protocol: ProtocolKind;
  /** 容器配置。 */
  readonly container_config: ContainerConfig;
  /** 构建日志（只读视图）。 */
  readonly build_log: ReadonlyArray<{
    readonly ts: string;
    readonly level: 'info' | 'warn' | 'error';
    readonly stage: 'validate' | 'freeze' | 'generate' | 'container-config' | 'orchestrate';
    readonly message: string;
  }>;
}

/**
 * 构建失败错误。cause 链可携带底层异常（ManifestValidationError / TypeError）。
 */
export class BuildError extends Error {
  override readonly name = 'BuildError';
  readonly stage: 'validate' | 'freeze' | 'generate';
  readonly asset_id?: string;
  override readonly cause?: unknown;
  constructor(stage: BuildError['stage'], message: string, opts?: { asset_id?: string; cause?: unknown }) {
    super(`build pipeline failed at stage="${stage}": ${message}`);
    this.stage = stage;
    if (opts?.asset_id) this.asset_id = opts.asset_id;
    if (opts?.cause !== undefined) this.cause = opts.cause;
  }
}

/**
 * runEdgeBuildPipeline：对一份设备声明执行 validate → freeze → generate 三阶段。
 *
 * @param input            设备声明原始输入（YAML.parse 或 MCP 草稿 JSON）
 * @param deps             依赖注入（protocol + logger）
 * @param deps.protocol    已由 detect 阶段识别出的协议；本函数不重新探测
 *                        （保持单一职责；编排层负责串接）
 * @param deps.logger      BuildLogger；缺省走静默 logger
 * @param deps.now         时间戳工厂（测试可注入）
 * @returns                EdgeBuildResult
 *
 * 抛错：
 *   - ManifestValidationError → 透传（字段级错误聚合）
 *   - BuildError('validate' | 'freeze' | 'generate') → 阶段错误
 */
export function runEdgeBuildPipeline(
  input: unknown,
  deps: {
    protocol: ProtocolKind;
    logger?: BuildLogger;
    now?: () => Date;
  },
): EdgeBuildResult {
  const logger = deps.logger ?? createSilentLogger();

  // Stage 1: validate
  let manifest: DeviceManifest;
  try {
    logger.info('validate', 'start', { protocol: deps.protocol });
    manifest = validateManifestOrThrow(input);
    logger.info('validate', 'ok', { asset_id: manifest.asset_id, protocol: manifest.protocol });
  } catch (e) {
    logger.error('validate', e instanceof Error ? e.message : String(e), {
      protocol: deps.protocol,
    });
    if (e instanceof ManifestValidationError) {
      throw new BuildError('validate', e.message, { cause: e });
    }
    throw new BuildError('validate', 'unknown validation error', { cause: e });
  }

  // Stage 2: freeze
  let frozen: FrozenSnapshot;
  try {
    logger.info('freeze', 'start', { asset_id: manifest.asset_id });
    frozen = freezeSnapshot(manifest, deps.now?.());
    logger.info('freeze', 'ok', { hash: frozen.hash, asset_id: manifest.asset_id });
  } catch (e) {
    logger.error('freeze', e instanceof Error ? e.message : String(e), {
      asset_id: manifest.asset_id,
    });
    throw new BuildError('freeze', e instanceof Error ? e.message : 'unknown freeze error', {
      asset_id: manifest.asset_id,
      cause: e,
    });
  }

  // Stage 3: generate
  let containerConfig: ContainerConfig;
  try {
    logger.info('generate', 'start', {
      asset_id: manifest.asset_id,
      protocol: deps.protocol,
    });
    containerConfig = generateContainerConfig(manifest, deps.protocol);
    logger.info('generate', 'ok', {
      asset_id: manifest.asset_id,
      reference: containerConfig.reference,
      port_count: containerConfig.ports.length,
    });
  } catch (e) {
    logger.error('generate', e instanceof Error ? e.message : String(e), {
      asset_id: manifest.asset_id,
    });
    throw new BuildError('generate', e instanceof Error ? e.message : 'unknown generate error', {
      asset_id: manifest.asset_id,
      cause: e,
    });
  }

  return {
    snapshot_hash: frozen.hash,
    frozen_at: frozen.frozen_at,
    asset_id: manifest.asset_id,
    protocol: deps.protocol,
    container_config: containerConfig,
    build_log: logger.entries(),
  };
}

/**
 * 静默 logger：避免污染 hot path；与 createNullLogger 同语义，仅在 build.ts 内就近
 * 引用避免循环导入。
 */
function createSilentLogger(): BuildLogger {
  const noop = () => {
    /* swallow */
  };
  const empty = () => Object.freeze([]);
  return {
    info: noop,
    warn: noop,
    error: noop,
    entries: empty,
    byStage: empty,
  };
}
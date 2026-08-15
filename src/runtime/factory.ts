/**
 * runtime/factory.ts：边缘运行时工厂。
 *
 * 源产品能力参考（github_ref/openship/packages/adapters/src/runtime/index.ts）：
 *   - createRuntime(opts) → RuntimeAdapter（async 懒加载）
 *   - mode=docker / bare / cloud（cloud 在本项目不接入）
 *
 * 适配到本产品的差别：
 *   - 源项目 createRuntime 是 async（懒加载 dockerode / ssh2）；本项目
 *     DockerRuntime 也保留 async create，但 BareRuntime 同步构造（不需
 *     懒加载，避免 child_process 触发时机不可控）。
 *   - 工厂签名：createEdgeRuntime({ mode, ... }) → EdgeRuntime
 *     （sync 或 Promise<EdgeRuntime>，由 mode 决定）。
 *
 * 责任链位置：
 *   - 输入：mode + asset_id + imageReference 等
 *   - 输出：EdgeRuntime 实例
 *   - 调用方：T09 编排层、T11 CLI device deploy、T15 golden e2e
 */

import { BareRuntime, type BareRuntimeOptions } from './bare.js';
import { DockerRuntime, type DockerRuntimeOptions } from './docker.js';
import type { EdgeRuntime, EdgeRuntimeMode } from './types.js';

export type {
  EdgeRuntime,
  EdgeRuntimeMode,
  EdgeRuntimeStatus,
  HealthcheckResult,
  RestartHandle,
  RestartRuntimeEvent,
} from './types.js';
export { DockerRuntime, DockerUnavailableError, probeDocker } from './docker.js';
export type { DockerRuntimeOptions } from './docker.js';
export { BareRuntime } from './bare.js';
export type { BareRuntimeOptions } from './bare.js';
export { probeHttp, probeTcp, classifyHealthcheck, DEFAULT_HEALTHCHECK_TIMEOUT_MS } from './healthcheck.js';
export {
  DEFAULT_RESTART_POLICY,
  exponentialRestart,
  shouldRestart,
  nextRestartAttempt,
  createRestartContext,
  RestartContext,
} from './restart-policy.js';
export type { RestartPolicyOptions, RestartEvent } from './restart-policy.js';

/**
 * 边缘运行时工厂选项。
 *
 * 字段设计：
 *   - mode 必填（docker / bare）
 *   - asset_id 必填（device manifest 关键字段）
 *   - imageReference：容器镜像 reference（来自 T06 ContainerConfig.reference）
 *   - probe / spawn：测试钩子
 *   - stubScriptPath：bare 模式 stub 脚本路径（默认 ./bin/edge-stub.js）
 */
export interface CreateEdgeRuntimeOptions {
  readonly mode: EdgeRuntimeMode;
  readonly asset_id: string;
  readonly imageReference?: string;
  readonly dockerHost?: string;
  readonly probe?: () => Promise<void>;
  readonly spawn?: BareRuntimeOptions['spawn'];
  readonly stubScriptPath?: string;
  readonly healthcheckTimeoutMs?: number;
}

/**
 * createEdgeRuntime：根据 mode 返回对应运行时实例。
 *
 * - mode='docker'：先探测 Docker；缺 Docker 时抛 DockerUnavailableError，
 *   让编排层切到 bare（**不**自动 fallback，避免掩盖环境问题）
 * - mode='bare'：同步返回 BareRuntime（不探测，启动失败在 start() 时抛）
 */
export async function createEdgeRuntime(opts: CreateEdgeRuntimeOptions): Promise<EdgeRuntime> {
  if (opts.mode === 'docker') {
    return DockerRuntime.create({
      asset_id: opts.asset_id,
      imageReference: opts.imageReference ?? `lab-route-deploy/edge:default`,
      dockerHost: opts.dockerHost,
      probe: opts.probe,
    });
  }
  if (opts.mode === 'bare') {
    return new BareRuntime({
      asset_id: opts.asset_id,
      imageReference: opts.imageReference,
      spawn: opts.spawn,
      stubScriptPath: opts.stubScriptPath,
      healthcheckTimeoutMs: opts.healthcheckTimeoutMs,
    });
  }
  // Exhaustiveness check
  throw new Error(`unsupported edge runtime mode: ${String(opts.mode)}`);
}

/**
 * 同步工厂：仅 bare 模式可用（不需要探测）。CLI 启动参数校验后可直接 new。
 */
export function createBareRuntimeSync(opts: Omit<CreateEdgeRuntimeOptions, 'mode'>): BareRuntime {
  return new BareRuntime({
    asset_id: opts.asset_id,
    imageReference: opts.imageReference,
    spawn: opts.spawn,
    stubScriptPath: opts.stubScriptPath,
    healthcheckTimeoutMs: opts.healthcheckTimeoutMs,
  });
}
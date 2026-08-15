/**
 * runtime/types.ts：边缘运行时抽象。
 *
 * 源产品能力参考（github_ref/openship/packages/adapters/src/runtime/index.ts）：
 *   - RuntimeAdapter / RuntimeMode / createRuntime(opts) 工厂模式
 *   - mode ∈ { docker | bare | cloud }，cloud 由 SaaS 提供，本项目不接入
 *
 * 适配到本产品的差别：
 *   - 源项目是「部署 Web 服务 / 反向代理」到 Docker 或裸机；本项目是「设备协议容器」
 *     （HL7/ASTM/DICOM/MQTT/Modbus 网桥）。cloud 模式（Oblien）不在医院边界内。
 *   - 状态枚举：源用 ComponentStatus；我们用 EdgeRuntimeStatus（starting/online/
 *     degraded/offline），与 T22 heartbeat 状态机、T10 device_state 表保持一致。
 *   - 接口方法：start / stop / healthcheck / status / recordDataEvent。
 *     recordDataEvent 用于把"已收到业务数据"信号回传给运行时，让状态机把
 *     last_data_at 更新（由 T22 引入）。
 *
 * 责任链位置：
 *   - 输入：EdgeBuildResult（T06 产物）+ ProtocolKind
 *   - 输出：可被 healthcheck / 编排层调用的运行时实例
 *   - 调用方：T09 编排层、T22 heartbeat、T11 CLI device doctor、T15 golden e2e
 */

/**
 * 边缘运行时状态枚举。
 *
 * 状态推进规则（与 T22 heartbeat 状态机约定一致）：
 *   starting  ──start() 完成──▶ online
 *   online    ──30s 无心跳──▶ degraded
 *   degraded  ──再 90s 无心跳──▶ offline
 *   degraded  ──收到 heartbeat / data──▶ online
 *   offline   ──start() 再次──▶ starting
 *   任意状态  ──process exit 非 0──▶ degraded
 *   任意状态  ──stop()──▶ offline
 */
export type EdgeRuntimeStatus = 'starting' | 'online' | 'degraded' | 'offline';

/**
 * 边缘运行时模式。
 *
 * docker / bare 二选一；cloud 在本项目边界内不启用（医院无 SaaS 出口）。
 */
export type EdgeRuntimeMode = 'docker' | 'bare';

/**
 * 健康检查结果。
 *
 * ok=true 时 latencyMs 必填；ok=false 时 httpStatus / error 二选一必填。
 * 该接口与 T24 healthcheck.ts 的 HealthcheckResult 保持一致，但避免循环依赖。
 */
export interface HealthcheckResult {
  readonly ok: boolean;
  readonly latencyMs?: number;
  readonly httpStatus?: number;
  readonly error?: string;
}

/**
 * 边缘运行时接口。
 *
 * 实现类：
 *   - DockerRuntime：src/runtime/docker.ts（依赖 Docker daemon）
 *   - BareRuntime：src/runtime/bare.ts（child_process 起 Node 协议脚本占位）
 *
 * 生命周期：
 *   1) createEdgeRuntime({ mode, asset_id, manifest, container_config }) → 实例
 *   2) runtime.start() → 状态从 starting 推到 online
 *   3) 编排层推一条样本数据，recordDataEvent() 推进 last_data_at
 *   4) runtime.healthcheck() → 返回 HealthcheckResult（外部探测）
 *   5) runtime.status() → 当前状态
 *   6) runtime.stop() → 状态推到 offline
 */
export interface EdgeRuntime {
  /** 运行模式（docker / bare）。 */
  readonly mode: EdgeRuntimeMode;

  /** 关联的设备资产号。 */
  readonly asset_id: string;

  /** 当前状态。 */
  status(): EdgeRuntimeStatus;

  /**
   * 启动运行时；状态从 starting 推到 online。
   *
   * 实现细节（DockerRuntime / BareRuntime）：
   *   - DockerRuntime：探测 Docker daemon → docker inspect image → 缓存 container_id
   *   - BareRuntime：spawn node stub 脚本 + 注入 EDGE_* 环境变量
   *
   * 启动失败时进入 degraded；T24 起内置 healthcheck 定时器 + restart 策略。
   */
  start(): Promise<void>;

  /** 停止运行时；状态推到 offline。 */
  stop(): Promise<void>;

  /** 健康检查（HTTP /healthz 探测或 TCP connect）。 */
  healthcheck(): Promise<HealthcheckResult>;

  /** 记录一次数据事件（用于更新 last_data_at）。可选方法。 */
  recordDataEvent(payload?: Readonly<Record<string, unknown>>): void;

  /** 记录一次心跳事件（用于从 degraded 回流 online）。可选方法。 */
  recordHeartbeat(): void;

  /** 监听器：状态变更时触发；测试用。 */
  onStatusChange?(listener: (status: EdgeRuntimeStatus) => void): () => void;

  /**
   * 启动内置健康检查定时器（周期性探测 + 失败时自动 restart）。
   * 由编排层 / CLI 在 deploy 完成后调用；幂等。
   *
   * 返回定时器句柄，便于 stopHealthMonitor 取消。
   * T24 引入。
   */
  startHealthMonitor?(): RestartHandle;

  /** 关闭健康检查定时器（幂等）。T24 引入。 */
  stopHealthMonitor?(): void;

  /** 列出最近一次重启相关事件（仅 restart_scheduled / attempted / exhausted）。T24 引入。 */
  getRestartEvents?(): readonly RestartRuntimeEvent[];
}

/**
 * 健康检查定时器句柄（与 restart-policy 解耦，避免循环依赖）。
 * T24 引入。
 */
export interface RestartHandle {
  /** 取消定时器。 */
  cancel(): void;
  /** 当前是否在跑。 */
  isRunning(): boolean;
}

/**
 * 边缘运行时事件（含 restart 相关事件）。
 * T24 引入。
 */
export type RestartRuntimeEvent =
  | {
      readonly type: 'restart_scheduled';
      readonly asset_id: string;
      readonly attempt: number;
      readonly delayMs: number;
      readonly at: string;
    }
  | {
      readonly type: 'restart_attempted';
      readonly asset_id: string;
      readonly attempt: number;
      readonly success: boolean;
      readonly at: string;
    }
  | {
      readonly type: 'restart_exhausted';
      readonly asset_id: string;
      readonly attempts: number;
      readonly at: string;
    }
  | {
      readonly type: 'healthcheck_failed';
      readonly asset_id: string;
      readonly httpStatus?: number;
      readonly error: string;
      readonly at: string;
    };
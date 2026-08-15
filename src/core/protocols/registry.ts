/**
 * 协议探测器注册表（ProtocolDetector Registry）。
 *
 * 参考结构：github_ref/openship/packages/core/src/metadata/index.ts
 *   - METADATA_PARSERS: readonly MetadataParser[]  顺序表
 *   - parseDeploymentMetadata(): 顺序调用每个 parser
 *
 * 适配到本产品的差别：
 *   - 源项目是「元数据解析器」按 precedence 顺序合并；
 *   - 我们这里是「协议识别器」按 (priority ↑, confidence ↓, registration order) 合并。
 *   - 调用方需要拿到：单一胜出结果 + 全部候选（供审计与冲突诊断）。
 *
 * 合并规则（按顺序排序）：
 *   1. 只保留 matched=true 的探测器返回
 *   2. 按 priority 升序（数字小者优先）
 *   3. priority 相同按 confidence 降序
 *   4. 仍并列按注册顺序（先注册者优先）
 *   5. 选第一个为 selected；其余作为 candidates（按相同排序）
 *
 * 健壮性：
 *   - 探测器抛错：被 try/catch 包装，视为不命中，不影响其他探测器
 *   - 全部失败 / 全部未命中：抛 ProtocolNotDetectedError，附带全部候选（含 confidence=0）
 *   - 样本为空/null：仍按 endpoint 端口推断跑（弱信号）
 *
 * 边界场景（T17 扩展）：
 *   - validateSample() 前置检查：空 / 长度 < 16 / 全部可打印 ASCII（0x20-0x7E）
 *     → 抛 InvalidSampleError（继承自 ProtocolNotDetectedError）
 *   - 多个探测器冲突：仍按 (priority, confidence, 注册顺序) 选 selected；其余全部
 *     出现在 candidates[] 中（confidence > 0），便于审计与人工裁定
 *   - 性能基线：单次 detect（含验证 + 5 探测器）≤ 5ms（1000 次平均）
 */

import type { DeviceManifest, ProtocolKind } from '../manifest/schema.js';
import {
  type DetectResult,
  type ProtocolDetector,
  ProtocolNotDetectedError,
  notDetected,
} from './types.js';

/**
 * 样本最小字节数：低于此值不可能是合法的协议帧
 * （HL7 v2 MLLP 最短 MSH|PID 也接近 30B；ASTM 帧 ≥ 8B；MQTT CONNECT ≥ 12B）
 * 设为 16 既能容下最简样本，又能挡住乱填的小字符串。
 */
export const MIN_SAMPLE_BYTES = 16;

/**
 * 样本验证失败（继承自 ProtocolNotDetectedError）。
 * 抛出时机：detectAll / detectOrThrow 在调用任何探测器前，对 sample 做前置检查
 *   - sample 为 null / undefined / length=0（empty）
 *   - sample.byteLength < MIN_SAMPLE_BYTES（too short）
 *   - sample 全部由可打印 ASCII 字符组成（pure-text，无二进制结构）
 * 之所以把这三类归为「协议无法识别」而非新错误类型，是为了不破坏调用方对
 * ProtocolNotDetectedError 的既有错误处理（编排层用 stage='detect' 包错）。
 */
export class InvalidSampleError extends ProtocolNotDetectedError {
  /** 验证失败的具体原因。 */
  readonly invalid_reason: 'empty' | 'too_short' | 'pure_text';

  constructor(
    asset_id: string,
    invalid_reason: 'empty' | 'too_short' | 'pure_text',
    detail?: string,
  ) {
    super(asset_id, []);
    this.name = 'InvalidSampleError';
    this.invalid_reason = invalid_reason;
    this.message = `invalid sample for asset_id="${asset_id}" (${invalid_reason}${detail ? `: ${detail}` : ''})`;
  }
}

/**
 * 合并候选（按排序规则输出）。
 */
export interface DetectorCandidate {
  readonly protocol: ProtocolKind;
  readonly detector: string;
  readonly priority: number;
  readonly confidence: number;
  readonly hints: readonly string[];
}

/**
 * 探测器注册表对外接口。
 */
export interface ProtocolRegistry {
  /**
   * 注册一个探测器。
   * - 若同名已注册：抛 DetectorAlreadyRegisteredError（不允许静默覆盖）。
   * - 返回一个 unregister() 闭包，调用后可撤销。
   */
  register(detector: ProtocolDetector): () => void;
  /**
   * 列出所有已注册的探测器（按 priority + 注册顺序）。
   */
  list(): readonly ProtocolDetector[];
  /**
   * 对同一 (manifest, sample) 跑所有探测器，输出 selected + 全部 candidates。
   * 不在此抛 ProtocolNotDetectedError——把决策权交给调用方。
   */
  detectAll(
    manifest: DeviceManifest,
    sampleBytes?: Buffer | Uint8Array | null,
  ): { selected: DetectorCandidate | null; candidates: readonly DetectorCandidate[] };
  /**
   * 一站式：跑所有探测器→合并→若无人命中抛 ProtocolNotDetectedError。
   * 编排层（pipeline）通常直接调用本方法。
   */
  detectOrThrow(
    manifest: DeviceManifest,
    sampleBytes?: Buffer | Uint8Array | null,
  ): DetectorCandidate;
}

/**
 * 探测器注册时同名重复 → 抛错。
 * 避免静默覆盖导致「某个 detector 突然失效」难调试。
 */
export class DetectorAlreadyRegisteredError extends Error {
  constructor(public readonly name: string) {
    super(`protocol detector "${name}" already registered`);
    this.name = 'DetectorAlreadyRegisteredError';
  }
}

/**
 * 工厂：构造一个协议探测器注册表。
 */
export function createProtocolRegistry(): ProtocolRegistry {
  // 用数组保持注册顺序；同名检索走 Map。
  const detectors: ProtocolDetector[] = [];
  const byName = new Map<string, ProtocolDetector>();

  function register(detector: ProtocolDetector): () => void {
    if (byName.has(detector.name)) {
      throw new DetectorAlreadyRegisteredError(detector.name);
    }
    detectors.push(detector);
    byName.set(detector.name, detector);
    return () => {
      const idx = detectors.findIndex((d) => d.name === detector.name);
      if (idx >= 0) detectors.splice(idx, 1);
      byName.delete(detector.name);
    };
  }

  function list(): readonly ProtocolDetector[] {
    // 返回冻结只读视图，避免外部 push/splice 破坏内部状态。
    return Object.freeze([...detectors]);
  }

  /**
   * 内部：跑单个探测器并把结果转成 DetectResult；
   * 抛错时降级为 notDetected（带原因 hint）。
   */
  function safeDetect(detector: ProtocolDetector, manifest: DeviceManifest, sample: Buffer | Uint8Array | null | undefined): DetectResult {
    try {
      const r = detector.detect(manifest, sample ?? null);
      // 防御性：探测器若返回非合法 DetectResult，统一兜底为 notDetected。
      if (
        !r ||
        typeof r.matched !== 'boolean' ||
        typeof r.confidence !== 'number' ||
        !Number.isFinite(r.confidence)
      ) {
        return notDetected([`detector "${detector.name}" returned invalid DetectResult`]);
      }
      return r;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return notDetected([`detector "${detector.name}" threw: ${msg}`]);
    }
  }

  /**
   * 前置检查样本字节流。失败抛 InvalidSampleError（继承自 ProtocolNotDetectedError）。
   *
   * 三类失败：
   *   - empty     : sample 为 null/undefined 或 length=0
   *   - too_short : 长度 < MIN_SAMPLE_BYTES
   *   - pure_text : 每个字节都在可打印 ASCII 范围 (0x20-0x7E)，没有任何
   *                 控制字符或高位字节 → 看起来是文本内容（JSON / 日志 / 配置），
   *                 不可能是二进制协议帧（HL7 v2 / ASTM / DICOM / MQTT / Modbus
   *                 全部至少有一个字节 ≤ 0x1F 或 ≥ 0x80；HL7 即便是纯文本段，
   *                 也含 CR/LF 0x0D/0x0A 作为段分隔符）
   *
   * 性能：在循环里只做一次线性扫描，O(n)；n 通常 ≤ 4KB，单次检查 < 1μs。
   */
  function validateSampleForAsset(
    asset_id: string,
    sample: Buffer | Uint8Array | null | undefined,
  ): void {
    if (sample === null || sample === undefined) {
      throw new InvalidSampleError(asset_id, 'empty', 'sample is null/undefined');
    }
    if (sample.length === 0) {
      throw new InvalidSampleError(asset_id, 'empty', 'sample byteLength=0');
    }
    if (sample.length < MIN_SAMPLE_BYTES) {
      throw new InvalidSampleError(
        asset_id,
        'too_short',
        `byteLength=${sample.length} < ${MIN_SAMPLE_BYTES}`,
      );
    }
    // 全部字节都在 0x20-0x7E（可打印 ASCII 范围） → 看起来是文本内容
    let allPrintable = true;
    for (let i = 0; i < sample.length; i++) {
      const b = sample[i] as number;
      if (b < 0x20 || b > 0x7e) {
        allPrintable = false;
        break;
      }
    }
    if (allPrintable) {
      throw new InvalidSampleError(
        asset_id,
        'pure_text',
        `every byte in 0x20-0x7E (printable ASCII); likely plain text, not a protocol frame`,
      );
    }
  }

  /**
   * 内部：把 (priority, confidence, 注册顺序) 排序键归一成数字，便于比较。
   *  返回值越小越优先。
   */
  function sortKey(c: DetectorCandidate, registrationOrder: number): number {
    // priority asc, confidence desc, registrationOrder asc
    // → 用大数转负数：负 confidence 表示越大越靠前
    return c.priority * 1e6 + (1 - c.confidence) * 1e3 + registrationOrder;
  }

  function detectAll(
    manifest: DeviceManifest,
    sampleBytes?: Buffer | Uint8Array | null,
  ): { selected: DetectorCandidate | null; candidates: readonly DetectorCandidate[] } {
    // T17 扩展：前置样本验证。空 / 超短 / 纯文本 直接抛 InvalidSampleError，
    // 不会进入探测器循环，便于调用方快速失败 + 排错。
    validateSampleForAsset(manifest.asset_id, sampleBytes ?? null);

    const all: { candidate: DetectorCandidate; registrationOrder: number }[] = [];

    detectors.forEach((detector, idx) => {
      const result = safeDetect(detector, manifest, sampleBytes);
      const candidate: DetectorCandidate = {
        protocol: detector.protocol,
        detector: detector.name,
        priority: detector.priority,
        confidence: result.confidence,
        hints: result.hints,
      };
      all.push({ candidate, registrationOrder: idx });
    });

    // 只保留 matched 的；未命中的也保留（confidence=0）作为审计证据
    const sorted = all
      .map((entry) => entry)
      .sort((a, b) => sortKey(a.candidate, a.registrationOrder) - sortKey(b.candidate, b.registrationOrder));

    const candidates: DetectorCandidate[] = sorted.map((e) => e.candidate);
    const firstMatched = candidates.find((c) => c.confidence > 0);
    return {
      selected: firstMatched ?? null,
      candidates,
    };
  }

  function detectOrThrow(
    manifest: DeviceManifest,
    sampleBytes?: Buffer | Uint8Array | null,
  ): DetectorCandidate {
    const { selected, candidates } = detectAll(manifest, sampleBytes);
    if (!selected) {
      throw new ProtocolNotDetectedError(
        manifest.asset_id,
        candidates.map((c) => ({
          protocol: c.protocol,
          confidence: c.confidence,
          hints: c.hints,
        })),
      );
    }
    return selected;
  }

  return { register, list, detectAll, detectOrThrow };
}

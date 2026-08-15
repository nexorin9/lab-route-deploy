/**
 * 协议探测器层（Detector Layer）的类型与接口。
 *
 * 设计动机（参考 github_ref/openship/packages/core/src/metadata/index.ts）：
 *   - 源项目以「METADATA_PARSERS（按优先级排序）」方式注册多种元数据解析器
 *     （openship / vercel / railway / render），在部署时按顺序合并结果。
 *   - 我们在医院场景对应的是：同一份设备声明 + 样本字节流，可能被多个
 *     协议探测器同时识别（HL7 帧头与 ASTM 帧头相似），需要按优先级 +
 *     置信度合并候选。
 *
 * 与探测器（detector）的边界：
 *   - 探测器只回答「这是什么协议」+ 「置信度」，不解析业务字段；
 *   - 业务字段由 parsers/* 提供（后续 task）。
 */

import type { DeviceManifest, ProtocolKind } from '../manifest/schema.js';

/**
 * 探测器返回的识别结果。
 * - matched: boolean
 *   - false: 探测器明确否认该协议，此时 confidence 应为 0
 *   - true:  探测器认为匹配（confidence 应 > 0）
 * - confidence: 0..1
 *   - 0.95+  强信号（识别头/魔数/端口全部命中）
 *   - 0.7+   中等（部分命中）
 *   - < 0.7  弱信号（仅 endpoint 端口推断）
 * - hints:  字符串数组，供调试 / 审计展示（如"matched MSH|^~\\& at offset 0"）
 */
export interface DetectResult {
  readonly matched: boolean;
  readonly confidence: number;
  readonly hints: readonly string[];
}

/**
 * 协议探测器接口。
 * 任意一个具体协议（HL7 / ASTM / DICOM / MQTT / Modbus）的注册单元。
 */
export interface ProtocolDetector {
  /** 探测器名称（全局唯一，便于审计/调试，如 'hl7v2-mllp-detector'）。 */
  readonly name: string;
  /** 该探测器负责的协议。 */
  readonly protocol: ProtocolKind;
  /**
   * 优先级：数字越小优先级越高。
   * 多命中合并时先按 priority 升序，同优先级时按 confidence 降序，
   * 再并列时按注册顺序。
   */
  readonly priority: number;
  /**
   * 探测调用入口。
   * @param manifest 已校验的设备声明（用于 endpoint 端口推断等）
   * @param sampleBytes 样本字节流（可空；空时探测器只能基于 endpoint 推断）
   */
  detect(manifest: DeviceManifest, sampleBytes?: Buffer | Uint8Array | null): DetectResult;
}

/**
 * 工厂方法：构造一个统一的「未命中」结果，避免探测器内联构造。
 */
export function notDetected(hints: readonly string[] = []): DetectResult {
  return { matched: false, confidence: 0, hints: [...hints] };
}

/**
 * 工厂方法：构造一个「命中」结果，强制 confidence ∈ [0, 1]。
 */
export function detected(
  confidence: number,
  hints: readonly string[] = [],
): DetectResult {
  const c = Math.max(0, Math.min(1, confidence));
  return { matched: true, confidence: c, hints: [...hints] };
}

/**
 * 协议探测器解析失败（无任何探测器命中）抛出的错误。
 */
export class ProtocolNotDetectedError extends Error {
  readonly asset_id: string;
  readonly candidates: readonly {
    protocol: ProtocolKind;
    confidence: number;
    hints: readonly string[];
  }[];
  constructor(
    asset_id: string,
    candidates: ProtocolNotDetectedError['candidates'] = [],
  ) {
    const summary =
      candidates.length === 0
        ? 'no detector ran'
        : `candidates=${candidates
            .map((c) => `${c.protocol}@${c.confidence.toFixed(2)}`)
            .join(',')}`;
    super(
      `protocol not detected for asset_id="${asset_id}" (${summary}); ` +
        `check sample_payload, endpoint port, or register a custom detector.`,
    );
    this.name = 'ProtocolNotDetectedError';
    this.asset_id = asset_id;
    this.candidates = candidates;
  }
}

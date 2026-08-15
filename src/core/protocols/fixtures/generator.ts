/**
 * 协议样本生成器（fixtures layer）的核心：可重复的字节级生成器。
 *
 * 设计原则：
 *   - 同一 (seed, protocol, variant) 必须产出**完全相同的字节流**，
 *     保证 CI 重复跑 / 跨环境比对稳定。
 *   - 不引入第三方 PRNG 依赖；使用 Mulberry32（确定性、32-bit 状态），
 *     配合可派生的子种子做「字段级」随机。
 *   - 任何患者标识 / 姓名 / 身份信息**永不**落到样本中——
 *     pid 字段使用 SHA-256(asset_id + nonce) 前 8 位 hex 派生。
 *   - 所有数字字段以 unsigned 形式写入（无符号溢出即截断）。
 *   - 所有变体（normal / truncated / checksum-error）走同一 fabrication 链路，
 *     最后一步做「故障注入」，避免 generator 内部产生分叉。
 */

import { createHash } from 'node:crypto';
import type { ProtocolKind } from '../../manifest/schema.js';

/** 变体类型：normal / truncated / checksum-error。 */
export type SampleVariant = 'normal' | 'truncated' | 'checksum-error';

/** 生成器工厂参数。 */
export interface GeneratorOptions {
  /** 协议类型（与 manifest schema 枚举一致）。 */
  readonly protocol: ProtocolKind;
  /** 设备 asset_id（PID-3 / patient id / clientId 等会基于此派生）。 */
  readonly assetId: string;
  /** 32-bit 种子；同一 seed 输出完全相同的字节流。 */
  readonly seed: number;
  /** 变体类型，决定是否注入故障。 */
  readonly variant: SampleVariant;
}

/** 字符串到 32-bit 整数（用于子种子派生）。 */
function cyrb53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0) ^ (h1 >>> 0);
}

/** Mulberry32 32-bit PRNG。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 派生一个稳定的「脱敏 patient id」：SHA-256(asset_id + ":" + nonce) 前 8 位 hex。
 * 永不出现真实姓名 / 身份证 / 手机号格式。
 */
export function anonymizedPatientId(assetId: string, nonce: number): string {
  const h = createHash('sha256');
  h.update(assetId);
  h.update(':');
  h.update(String(nonce >>> 0));
  return h.digest('hex').slice(0, 8);
}

/**
 * 派生一个稳定的「clientId / topic 等」（含资产语义但不暴露真实信息）。
 */
export function anonymizedToken(assetId: string, suffix: string, nonce: number): string {
  const h = createHash('sha256');
  h.update(assetId);
  h.update(':');
  h.update(suffix);
  h.update(':');
  h.update(String(nonce >>> 0));
  return h.digest('hex').slice(0, 10);
}

/** 派生一个子种子（基于主 seed + 字段名）。 */
export function deriveSubSeed(seed: number, fieldName: string): number {
  return cyrb53(fieldName, seed);
}

/** 创建一个有状态 PRNG（mulberry32）。 */
export function createRng(seed: number): () => number {
  return mulberry32(seed);
}

/** 在 [min, max] 区间内取整（含两端）。 */
export function rngInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

/** 从字符集中随机取一个字符。 */
export function rngChar(rng: () => number, alphabet: string): string {
  return alphabet.charAt(Math.floor(rng() * alphabet.length));
}

/** 生成一段随机 ASCII 字符串（用于 sample 中「无固定业务字段」的填充）。 */
export function rngAscii(rng: () => number, length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < length; i++) out += rngChar(rng, alphabet);
  return out;
}

/**
 * 生成器基础结构：每个协议自己的 generator 接收 prng + opts，
 * 输出「正常」字节流；变体故障由外部 caller 注入（见各协议实现）。
 */
export interface NormalSample {
  /** 协议级标识符。 */
  readonly protocol: ProtocolKind;
  /** 正常字节流（variant=normal 直接返回本字段）。 */
  readonly normal: Buffer;
  /**
   * 「故意截断」的字节流（variant=truncated 时返回）；
   * 选取一个协议相关的截断点，保证探测器仍能识别但解析器会进入 warnings。
   */
  readonly truncated: Buffer;
  /**
   * 「校验和/CRC 错误」的字节流（variant=checksum-error 时返回）；
   * 协议层校验和位（HL7 PID 校验 / ASTM ETX checksum / Modbus length /
   *   MQTT remaining length）之一被故意写错。
   */
  readonly checksumError: Buffer;
}

/**
 * 顶层门面：调用协议特定的 generator；统一输出「normal / truncated / checksum-error」三态。
 */
export interface SampleGenerator {
  readonly protocol: ProtocolKind;
  readonly variant: SampleVariant;
  /** 返回最终字节流（依据 variant 字段选）。 */
  generate(): Buffer;
  /** 直接返回 normal 字节流（用于诊断输出）。 */
  normal(): Buffer;
  /** 直接返回 truncated 字节流。 */
  truncated(): Buffer;
  /** 直接返回 checksum-error 字节流。 */
  checksumError(): Buffer;
}

export function createSampleGenerator(opts: GeneratorOptions & { produce: () => NormalSample }): SampleGenerator {
  const { variant } = opts;
  const triple = opts.produce();
  return {
    protocol: opts.protocol,
    variant,
    generate(): Buffer {
      if (variant === 'normal') return triple.normal;
      if (variant === 'truncated') return triple.truncated;
      return triple.checksumError;
    },
    normal: () => triple.normal,
    truncated: () => triple.truncated,
    checksumError: () => triple.checksumError,
  };
}

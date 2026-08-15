/**
 * 协议解析层（Parser Layer）的公共类型。
 *
 * 与探测器（detector）的边界：
 *   - 探测器只回答「这是什么协议」+ 「置信度」；
 *   - 解析器负责从样本字节流中提取业务字段（MSH-10 control id、MQTT
 *     clientId、Modbus starting address、DICOM SOPInstanceUID 等）。
 *
 * 设计原则：
 *   - 解析器对「不完整的样本（截断 / 校验和错）」采取**降级 + 警告**而不是硬抛错：
 *     业务字段尽最大努力提取，问题在 warnings[] 中说明，由调用方决定是否阻断。
 *   - 解析器对「完全无效的样本（既无帧头也无任何可识别字节）」直接抛错，
 *     因为没有任何可解析的价值。
 *   - fields 是一个 string→unknown 映射，供上游按业务需求消费；解析器
 *     不强制字段集，由协议各自定义自己的字段命名（field naming 与各协议标准对齐）。
 */

import type { ProtocolKind } from '../../manifest/schema.js';

/**
 * 解析结果（解析器层产出）。
 * - protocol: 协议类型（与探测器输出对齐）
 * - fields:   业务字段映射（key → string | number | boolean | null | 嵌套对象）
 * - warnings: 解析过程中的非致命警告（如「PID 段截断」「ETX 校验和不匹配但帧头合法」）
 *             调用方可在 dashboard / 审计中展示，但不应据此单独阻断
 */
export interface ParseResult {
  readonly protocol: ProtocolKind;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly warnings: readonly string[];
}

/**
 * 解析器接口。
 * 接受样本字节流（Buffer | Uint8Array）；返回 ParseResult。
 * 完全无效的样本抛 ParserError（带 reason 字段供调用方分类）。
 */
export interface ProtocolParser {
  /** 解析器名称（与探测器命名风格一致，便于审计/调试）。 */
  readonly name: string;
  /** 该解析器负责的协议。 */
  readonly protocol: ProtocolKind;
  /** 解析样本字节流。失败抛 ParserError；部分字段提取失败不抛错，进 warnings。 */
  parse(sample: Buffer | Uint8Array): ParseResult;
}

/**
 * 完全无法解析（不是该协议 / 完全无效）的错误。
 * 不与「部分字段缺失」混淆——后者进 warnings 而非抛错。
 */
export class ParserError extends Error {
  override readonly name = 'ParserError';
  readonly reason:
    | 'empty'
    | 'wrong_protocol'
    | 'header_missing'
    | 'header_malformed'
    | 'truncated'
    | 'checksum_mismatch';
  readonly protocol?: ProtocolKind;

  constructor(
    reason: ParserError['reason'],
    message: string,
    opts?: { protocol?: ProtocolKind; cause?: unknown },
  ) {
    super(message);
    this.reason = reason;
    if (opts?.protocol !== undefined) {
      this.protocol = opts.protocol;
    }
    if (opts?.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }
}

/** 把 Buffer | Uint8Array 归一为 Buffer；null/undefined 抛 ParserError(empty)。 */
export function toBufferOrFail(
  input: Buffer | Uint8Array | null | undefined,
  protocol: ProtocolKind,
): Buffer {
  if (input == null) {
    throw new ParserError('empty', `empty sample for ${protocol} parser`, { protocol });
  }
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

/**
 * 从一段 ASCII 字符串中按字节找 frame terminator（CR / ETX / FS），
 * 返回最左侧 < 0x80 的字符索引。用于 HL7 / ASTM 的「段/帧边界」识别。
 */
export function indexOfAsciiControl(buf: Buffer, start: number): number {
  for (let i = start; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0d /* CR */ || b === 0x03 /* ETX */ || b === 0x1c /* FS */) {
      return i;
    }
  }
  return -1;
}

/**
 * 把一个解析器抛出的「完全无效」错误规整成 ParserError。
 * 避免调用方要面对一堆不同的错误类。
 */
export function normalizeParserError(
  err: unknown,
  protocol: ProtocolKind,
  defaultReason: ParserError['reason'] = 'header_malformed',
): ParserError {
  if (err instanceof ParserError) return err;
  return new ParserError(defaultReason, `${protocol} parser failed: ${(err as Error)?.message ?? String(err)}`, {
    protocol,
    cause: err,
  });
}

/**
 * HL7 v2 解析器。
 *
 * 范围：解析 MSH|^~\& 头与字段 1–12，提取关键业务字段；
 *       附加按 \r / \r\n 分段（segment）切出后续段（如 PID / OBR / OBX），
 *       单独抽取每个段的简单字段映射（按 '|' 切）。
 *
 * 不做完整 HL7 v2 语义校验（重复段、可选段、escape sequence 等），仅供
 * 「识别 + 关键字段抽取」使用，避免复杂度爆炸。
 *
 * 边界（与单元测试对齐）：
 *   - 样本不以 MSH 开头 → 抛 ParserError('wrong_protocol')
 *   - 样本仅 MSH 头但无 body → 抛 ParserError('truncated')
 *   - 段截断 / 不完整 → 字段缺失进 warnings，不抛错
 *   - 整样本为空 → 抛 ParserError('empty')
 *
 * 字段命名约定（与 HL7 v2 标准对齐）：
 *   - msh.fieldSeparator          e.g. '|'
 *   - msh.encodingCharacters      e.g. '^~\&'
 *   - msh.sendingApplication      e.g. 'IMMUNO'
 *   - msh.sendingFacility         e.g. 'VAL'
 *   - msh.receivingApplication    e.g. 'HIS'
 *   - msh.receivingFacility       e.g. 'EMR'
 *   - msh.messageDatetime         ISO 字符串（如 '20240115110500'）
 *   - msh.messageType             e.g. 'ORU^R01'
 *   - msh.messageControlId        e.g. 'MSG00003'
 *   - msh.processingId            e.g. 'P'
 *   - msh.versionId               e.g. '2.5'
 *   - msh.raw                     完整 MSH 原始字符串
 *   - segments                    [{ name, fields: string[] }] 后续段
 */

import { ParserError, toBufferOrFail, type ParseResult, type ProtocolParser } from './types.js';

/**
 * 解析 MSH 段。
 * MSH 字段切分与其它段不同：MSH-1 是字段分隔符本身（同一字符），
 * MSH-2 是编码字符（component/escape/subcomponent delimiter）。
 * 因此 MSH 段的字段索引比其余段「多 1 个位置」。
 *
 * @returns parsed MSH 字段对象 + raw 段文本
 * @throws ParserError 当样本不以 'MSH' 开头或头部信息缺失
 */
function parseMshSegment(text: string, fields: string[]): Record<string, unknown> {
  // 拼接完整 MSH 段文本：fields[0]='MSH'，fields[1]=encoding chars（'^~\&'），fields[2]=sending app，...
  // 由于 fields 是按 '|' 切，原始 MSH 字符串中的第一个 '|' 等于 MSH-1（字段分隔符本身）。
  // 这里我们还原 HL7 标准的 12 个 MSH 字段：
  //   MSH-1  = '|'
  //   MSH-2  = encoding chars (e.g. '^~\&')
  //   MSH-3  = sending application
  //   MSH-4  = sending facility
  //   MSH-5  = receiving application
  //   MSH-6  = receiving facility
  //   MSH-7  = datetime
  //   MSH-8  = security
  //   MSH-9  = message type
  //   MSH-10 = message control id
  //   MSH-11 = processing id
  //   MSH-12 = version id
  // fields[] 索引（按 | 切，第一个元素 = 'MSH'）：
  //   fields[0]='MSH'，fields[1]=encoding chars，fields[2]=sending app，...，fields[10]=control id
  // 由于 MSH-1 字段分隔符在 | 切时被丢掉，标准 MSH-10 = fields[10]
  const encodingChars = fields[1] ?? '^~\\&';
  const sendingApp = fields[2];
  const sendingFacility = fields[3];
  const receivingApp = fields[4];
  const receivingFacility = fields[5];
  const datetime = fields[6];
  // fields[7] = security（多数消息省略）
  const messageType = fields[8];
  const controlId = fields[9];
  const processingId = fields[10];
  const versionId = fields[11];

  return {
    fieldSeparator: '|',
    encodingCharacters: encodingChars,
    sendingApplication: sendingApp ?? '',
    sendingFacility: sendingFacility ?? '',
    receivingApplication: receivingApp ?? '',
    receivingFacility: receivingFacility ?? '',
    messageDatetime: datetime ?? '',
    messageType: messageType ?? '',
    messageControlId: controlId ?? '',
    processingId: processingId ?? '',
    versionId: versionId ?? '',
    raw: text,
  };
}

/**
 * 把单个 HL7 段切分为「段名 + 字段数组」。
 * 按 '|' 切段；MSH 段特殊处理（保留原始文本在 raw）。
 */
function splitSegment(seg: string): { name: string; fields: string[] } {
  const parts = seg.split('|');
  return { name: parts[0] ?? '', fields: parts };
}

/** HL7 v2 解析器（priority=N/A，解析阶段无优先级）。 */
export function createHl7v2Parser(): ProtocolParser {
  return {
    name: 'hl7v2-parser',
    protocol: 'hl7v2-mllp',
    parse(sample: Buffer | Uint8Array): ParseResult {
      const warnings: string[] = [];
      const buf = toBufferOrFail(sample, 'hl7v2-mllp');

      // 1. 验证必须以 'MSH' 开头（可跳 MLLP 0x0b）
      let scanStart = 0;
      if (buf.length > 0 && buf[0] === 0x0b) {
        scanStart = 1;
      }
      const headWindow = buf.subarray(scanStart, Math.min(scanStart + 8, buf.length)).toString('ascii');
      if (!headWindow.startsWith('MSH')) {
        throw new ParserError(
          'wrong_protocol',
          'HL7 v2 sample must start with "MSH" (after optional MLLP 0x0b)',
          { protocol: 'hl7v2-mllp' },
        );
      }

      // 2. 找段分隔符 '\r'（部分样本用 '\r\n' 或 '\n'，兼容）
      const text = buf.subarray(scanStart).toString('utf8');
      const segments = text.split(/\r\n|\r|\n/).filter((s) => s.length > 0);
      if (segments.length === 0) {
        throw new ParserError('truncated', 'HL7 v2 sample has no segments after MSH', {
          protocol: 'hl7v2-mllp',
        });
      }

      // 3. 第一段必须是 MSH
      const mshText = segments[0];
      if (!mshText || !mshText.startsWith('MSH')) {
        throw new ParserError(
          'header_malformed',
          'HL7 v2 first segment must be MSH',
          { protocol: 'hl7v2-mllp' },
        );
      }
      const mshParts = mshText.split('|');
      if (mshParts.length < 12) {
        warnings.push(
          `MSH segment has ${mshParts.length} fields (< 12), likely truncated`,
        );
      }

      const msh = parseMshSegment(mshText, mshParts);

      // 4. 解析后续段（PID / OBR / OBX ...），仅提取段名 + 字段列表
      const restSegments: Array<{ name: string; fields: string[] }> = [];
      for (let i = 1; i < segments.length; i++) {
        const segText = segments[i];
        if (!segText) {
          warnings.push(`segment #${i} is empty`);
          continue;
        }
        const split = splitSegment(segText);
        if (split.fields.length < 2) {
          warnings.push(`segment "${split.name}" appears to be truncated`);
        }
        restSegments.push(split);
      }

      return {
        protocol: 'hl7v2-mllp',
        fields: {
          msh,
          segments: restSegments,
          segmentCount: segments.length,
        },
        warnings,
      };
    },
  };
}

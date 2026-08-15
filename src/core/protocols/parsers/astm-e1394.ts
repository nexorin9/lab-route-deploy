/**
 * ASTM E1394 / E1381 解析器。
 *
 * 帧结构（参考 LIS 仪器接口）：
 *   <STX><FN><seq><type-code><...payload...><ETX><checksum-2hex><CR>
 *
 *   - STX (0x02) 帧起始
 *   - FN    帧号（'H' Header / 'L' Last / 'P' Patient / 'C' Comment / 'R' Result ...）
 *   - seq   帧序号（1–7 数字字符，可选）
 *   - 记录主体（以 <CR> 0x0d 分隔的多条记录）
 *   - ETX (0x03) 帧结束
 *   - checksum 2 字符十六进制（从 STX+1 到 ETX 的字节 XOR）
 *   - CR (0x0d)
 *
 * 解析范围（与单元测试对齐）：
 *   - 校验 STX / 帧类型字母 / ETX 存在
 *   - 校验 checksum：错则进 warnings（不阻断业务字段提取）
 *   - 按 <CR> 切记录集合，第一条通常是头部（P-record 等）
 *   - 抽取 frameNumber / frameType / sequenceNumber / recordCount
 *   - 抽取 patient id / sample id 等常见字段的占位提取（best-effort）
 *
 * 边界：
 *   - 样本不以 0x02 开头 → 抛 ParserError('wrong_protocol')
 *   - 第二字节不是合法帧类型字母 → 抛 ParserError('header_malformed')
 *   - 找不到 ETX → 进 warnings（payload 仍尽力提取）
 *   - checksum 不匹配 → 进 warnings（不抛错）
 */

import { ParserError, toBufferOrFail, type ParseResult, type ProtocolParser } from './types.js';

const STX = 0x02;
const ETX = 0x03;
const CR = 0x0d;
const ASTM_FRAME_TYPES = new Set(['H', 'L', 'P', 'C', 'R', 'O', 'Q']);

interface AstmFields {
  frameType: string;
  frameTypeLabel: string;
  sequenceNumber?: string;
  recordCount: number;
  checksumMatched: boolean;
  checksumDeclared?: string;
  checksumComputed: string;
  records: string[];
  patientId?: string;
  sampleId?: string;
  hasEtx: boolean;
}

function astmFrameTypeLabel(type: string): string {
  switch (type) {
    case 'H':
      return 'header';
    case 'L':
      return 'last';
    case 'P':
      return 'patient';
    case 'C':
      return 'comment';
    case 'R':
      return 'result';
    case 'O':
      return 'order';
    case 'Q':
      return 'query';
    default:
      return 'unknown';
  }
}

/**
 * ASTM 校验和（从 byte after STX 到 ETX 字节 XOR，结果 2 字符大写 hex）。
 * 失败时返回 '' + 把记录放 warnings。
 */
function computeChecksum(payload: Buffer): string {
  let xor = 0;
  for (let i = 0; i < payload.length; i++) {
    xor ^= payload[i] ?? 0;
  }
  return xor.toString(16).toUpperCase().padStart(2, '0');
}

/**
 * 在记录集合里尝试找一个 patient-like id。
 * ASTM 记录格式：<type><delim>field1<delim>field2...
 * 字段分隔符通常是 '|'。
 */
function extractFieldAfterType(record: string, fieldIdx: number): string | undefined {
  const parts = record.split('|');
  const f = parts[fieldIdx];
  return f !== undefined && f !== '' ? f : undefined;
}

/** ASTM E1394 解析器。 */
export function createAstmE1394Parser(): ProtocolParser {
  return {
    name: 'astm-e1394-parser',
    protocol: 'astm-e1394',
    parse(sample: Buffer | Uint8Array): ParseResult {
      const warnings: string[] = [];
      const buf = toBufferOrFail(sample, 'astm-e1394');

      // 1. 验证 STX + 帧类型字母
      if (buf.length < 2 || buf[0] !== STX) {
        throw new ParserError(
          'wrong_protocol',
          'ASTM sample must start with STX (0x02)',
          { protocol: 'astm-e1394' },
        );
      }
      const frameType = String.fromCharCode(buf[1] ?? 0);
      if (!ASTM_FRAME_TYPES.has(frameType)) {
        throw new ParserError(
          'header_malformed',
          `ASTM second byte (frame type) must be one of H/L/P/C/R/O/Q, got '${frameType || '<nul>'}'`,
          { protocol: 'astm-e1394' },
        );
      }

      // 2. ASTM E1394 帧结构：本实现按 STX + 帧类型字母 + 直接跟随 record 集合（很多
      //    LIS 仪器省略单独的帧序号字节；first record 的类型字母常与「帧类型」一致，
      //    e.g. Header 帧的第一条 record 即为 'H|...'）；payload 从 byte[1] 起算。
      const sequenceNumber: string | undefined = undefined;

      // 3. 找 ETX（0x03）和其后跟随的 checksum + CR
      let etxIdx = -1;
      for (let i = 1; i < buf.length; i++) {
        if (buf[i] === ETX) {
          etxIdx = i;
          break;
        }
      }
      if (etxIdx === -1) {
        warnings.push('ASTM frame has no ETX (0x03) terminator; payload extracted up to end of buffer');
      }
      // frame payload（不含 ETX 之后的 checksum + CR）；起始位置 byte[1] = first record
      const payloadEnd = etxIdx === -1 ? buf.length : etxIdx;
      const payload = buf.subarray(1, payloadEnd);

      // 4. 校验和（仅当 ETX 存在 + 后续至少有 3 字节：checksum + CR）
      let checksumDeclared: string | undefined;
      let checksumComputed = computeChecksum(payload);
      let checksumMatched = false;
      let hasEtx = etxIdx !== -1;
      if (hasEtx && buf.length >= etxIdx + 3) {
        const csByte1 = buf[etxIdx + 1];
        const csByte2 = buf[etxIdx + 2];
        if (
          csByte1 !== undefined &&
          csByte2 !== undefined &&
          // checksum 字符应为可打印 hex（字母 + 数字）；末尾应为 CR
          isHexChar(csByte1) &&
          isHexChar(csByte2) &&
          buf[etxIdx + 3] === CR
        ) {
          checksumDeclared = (
            String.fromCharCode(csByte1) + String.fromCharCode(csByte2)
          ).toUpperCase();
          checksumMatched = checksumDeclared === checksumComputed;
          if (!checksumMatched) {
            warnings.push(
              `ASTM checksum mismatch: declared=${checksumDeclared} computed=${checksumComputed}`,
            );
          }
        } else {
          // ETX 后格式不对也只进 warnings
          warnings.push('ASTM frame ETX found but trailing checksum/CR missing or malformed');
          checksumMatched = false;
        }
      }

      // 5. 按 CR (0x0d) 切记录集合
      const payloadText = payload.toString('utf8');
      const records = payloadText.split('\r').filter((r) => r.length > 0);

      // 6. 从 Patient 记录中提取 patient / sample id（best-effort）
      let patientId: string | undefined;
      let sampleId: string | undefined;
      for (const rec of records) {
        if (rec.length === 0) continue;
        const recType = rec[0];
        // ASTM 'P' 记录：P|<seq>|<patient_id>|<patient_name>|...|<practice_id>
        if (recType === 'P' && patientId === undefined) {
          patientId = extractFieldAfterType(rec, 2);
        }
        // ASTM 'O' (Order) 记录：O|<seq>|<sample_id>|<test_code>|...
        if (recType === 'O' && sampleId === undefined) {
          sampleId = extractFieldAfterType(rec, 2);
        }
      }

      const fields: AstmFields = {
        frameType,
        frameTypeLabel: astmFrameTypeLabel(frameType),
        sequenceNumber,
        recordCount: records.length,
        checksumMatched,
        checksumComputed,
        records,
        hasEtx,
        patientId,
        sampleId,
      };
      if (checksumDeclared !== undefined) {
        fields.checksumDeclared = checksumDeclared;
      }

      return {
        protocol: 'astm-e1394',
        fields: fields as unknown as Readonly<Record<string, unknown>>,
        warnings,
      };
    },
  };
}

function isHexChar(b: number): boolean {
  // '0'..'9' = 0x30..0x39；'A'..'F' = 0x41..0x46；'a'..'f' = 0x61..0x66
  return (
    (b >= 0x30 && b <= 0x39) ||
    (b >= 0x41 && b <= 0x46) ||
    (b >= 0x61 && b <= 0x66)
  );
}

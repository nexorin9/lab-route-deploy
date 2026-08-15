/**
 * DICOM DIMSE 解析器。
 *
 * 范围（与单元测试对齐）：
 *   - 校验 128 字节 preamble + 'DICM' magic
 *   - 使用 dicom-parser 提取：
 *     - (0002,0000) FileMetaInformationGroupLength
 *     - (0002,0010) TransferSyntaxUID
 *     - (0008,0016) SOPClassUID
 *     - (0008,0018) SOPInstanceUID
 *     - (0020,000d) StudyInstanceUID
 *     - (0020,000e) SeriesInstanceUID
 *
 * 不解像素；不解析非显式 VR（deflate / JPEG）传输语法——遇到此类情况进 warnings。
 *
 * 边界：
 *   - 样本 < 132 字节 → 抛 ParserError('truncated')
 *   - preamble + DICM magic 缺失 → 抛 ParserError('wrong_protocol')
 *   - dicom-parser 抛错（含传输语法不支持 / dataset 损坏）→ 抛 ParserError('header_malformed')
 *   - 字段缺失（如 SOPInstanceUID 在某些 transfer syntax 下不在 dataset 内）→ 字段值 'unknown'
 *     + warning
 */

import dicomParser from 'dicom-parser';
import { ParserError, toBufferOrFail, type ParseResult, type ProtocolParser } from './types.js';

const DICOM_PREAMBLE_LENGTH = 128;
const DICOM_MAGIC = 'DICM';
const DICOM_MAGIC_OFFSET = 128;

interface DicomElement {
  tag: string; // 'x0020000d' 形式
  vr?: string;
  value: string;
}

/**
 * 抽取一个 DICOM tag 的字符串值；不存在或非 string 类型回 'unknown'。
 */
function readDicomString(
  dataSet: ReturnType<typeof dicomParser.parseDicom>,
  tag: string,
): string {
  try {
    const v = dataSet.string(tag);
    if (typeof v === 'string' && v.length > 0) return v;
  } catch {
    /* fallthrough */
  }
  return 'unknown';
}

/** DICOM DIMSE 解析器。 */
export function createDicomDimseParser(): ProtocolParser {
  return {
    name: 'dicom-dimse-parser',
    protocol: 'dicom-dimse',
    parse(sample: Buffer | Uint8Array): ParseResult {
      const warnings: string[] = [];
      const buf = toBufferOrFail(sample, 'dicom-dimse');

      if (buf.length < DICOM_MAGIC_OFFSET + 4) {
        throw new ParserError(
          'truncated',
          `DICOM sample shorter than ${DICOM_MAGIC_OFFSET + 4} bytes (preamble + DICM magic)`,
          { protocol: 'dicom-dimse' },
        );
      }

      // 校验 'DICM' magic
      const magic = buf
        .subarray(DICOM_MAGIC_OFFSET, DICOM_MAGIC_OFFSET + 4)
        .toString('ascii');
      if (magic !== DICOM_MAGIC) {
        throw new ParserError(
          'wrong_protocol',
          `DICOM magic mismatch at offset ${DICOM_MAGIC_OFFSET}: expected 'DICM', got '${magic}'`,
          { protocol: 'dicom-dimse' },
        );
      }

      // 用 dicom-parser 解析 dataset
      let dataSet: ReturnType<typeof dicomParser.parseDicom>;
      try {
        // 部分短样本/测试样本可能缺少完整的 File Meta（0002,xxxx），
        // 此处把 TransferSyntaxUID 显式传入避免 parseDicom 校验失败；
        // 1.2.840.10008.1.2 = Implicit VR Little Endian（最常用 fallback）。
        const opts: { TransferSyntaxUID: string } = {
          TransferSyntaxUID: '1.2.840.10008.1.2',
        };
        // dicom-parser 接受 Uint8Array；Buffer 是 Uint8Array 的子类
        dataSet = dicomParser.parseDicom(new Uint8Array(buf), opts);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ParserError(
          'header_malformed',
          `dicom-parser failed: ${msg}`,
          { protocol: 'dicom-dimse', cause: err },
        );
      }

      const transferSyntaxUid = readDicomString(dataSet, 'x00020010');
      const sopClassUid = readDicomString(dataSet, 'x00080016');
      const sopInstanceUid = readDicomString(dataSet, 'x00080018');
      const studyInstanceUid = readDicomString(dataSet, 'x0020000d');
      const seriesInstanceUid = readDicomString(dataSet, 'x0020000e');

      // 检查 dataset 关键字段全集（如缺失即 'unknown'）
      const presentIds: DicomElement[] = [
        { tag: 'x00020010', vr: 'UI', value: transferSyntaxUid },
        { tag: 'x00080016', vr: 'UI', value: sopClassUid },
        { tag: 'x00080018', vr: 'UI', value: sopInstanceUid },
        { tag: 'x0020000d', vr: 'UI', value: studyInstanceUid },
        { tag: 'x0020000e', vr: 'UI', value: seriesInstanceUid },
      ];
      for (const id of presentIds) {
        if (id.value === 'unknown') {
          warnings.push(`DICOM tag ${id.tag} not present or non-string`);
        }
      }

      // 传输语法判断：仅明示显式 VR 才视为已解像素就绪
      const explicitVrSyntaxes = new Set([
        '1.2.840.10008.1.2.1', // Explicit VR Little Endian
        '1.2.840.10008.1.2.2', // Explicit VR Big Endian (retired)
      ]);
      if (transferSyntaxUid !== 'unknown' && !explicitVrSyntaxes.has(transferSyntaxUid)) {
        warnings.push(
          `transfer syntax ${transferSyntaxUid} is not Explicit VR Little/Big Endian; metadata only`,
        );
      }

      return {
        protocol: 'dicom-dimse',
        fields: {
          transferSyntaxUid,
          sopClassUid,
          sopInstanceUid,
          studyInstanceUid,
          seriesInstanceUid,
          datasetElementCount: Object.keys(dataSet.elements ?? {}).length,
          raw: { bytesAnalyzed: buf.length, byteOffsetEnd: buf.length },
        },
        warnings,
      };
    },
  };
}

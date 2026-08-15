/**
 * Modbus TCP 解析器。
 *
 * MBAP Header (7 字节) + PDU：
 *   - Transaction Identifier  (2B, big-endian) — 客户端请求/响应配对 ID
 *   - Protocol Identifier     (2B, big-endian) = 0x0000 (Modbus)
 *   - Length                  (2B, big-endian) = 后续「Unit ID + PDU」字节数 (1..253)
 *   - Unit Identifier         (1B)            — 0..255（含广播 255）；下位机地址
 *   - PDU: Function Code      (1B)            + Data（变长）
 *
 * Function Code 处理：
 *   - 1..127（含）合法公共码（含 0x01 ReadCoils / 0x03 ReadHoldingRegisters /
 *     0x06 WriteSingleRegister / 0x10 WriteMultipleRegisters 等）
 *   - 128..255 异常响应（bit 7 置位），抽 exceptionCode = low 7 bits
 *
 * 抽字段（与单元测试对齐）：
 *   - modbus.transactionId / protocolId / length / unitId / functionCode / exceptionCode?
 *   - modbus.fcName         通过 fc → name 映射
 *   - modbus.startingAddress / quantityOfRegisters / byteCount / values / writeAddress / writeValue /
 *     writeQuantity / writeByteCount / writeValues  // 按 fc 选
 *
 * 边界：
 *   - sample < 8B → 抛 ParserError('truncated')
 *   - Protocol Identifier != 0 → 抛 ParserError('wrong_protocol')
 *   - Length 越界（< 1 / > 253）→ 抛 ParserError('header_malformed')
 *   - function code = 0 → 抛 ParserError('header_malformed')
 *   - PDU 数据截断 → 进 warnings（非致命）
 */

import { ParserError, toBufferOrFail, type ParseResult, type ProtocolParser } from './types.js';

const MBAP_HEADER_LENGTH = 7;

const FC_NAMES: Record<number, string> = {
  0x01: 'ReadCoils',
  0x02: 'ReadDiscreteInputs',
  0x03: 'ReadHoldingRegisters',
  0x04: 'ReadInputRegisters',
  0x05: 'WriteSingleCoil',
  0x06: 'WriteSingleRegister',
  0x07: 'ReadExceptionStatus',
  0x08: 'ReadCommunicationEventCounter',
  0x0b: 'GetCommEventCounter',
  0x0c: 'ReadCommEventLog',
  0x0f: 'WriteMultipleCoils',
  0x10: 'WriteMultipleRegisters',
  0x11: 'ReportServerId',
  0x14: 'ReadFileRecord',
  0x15: 'WriteFileRecord',
  0x16: 'MaskWriteRegister',
  0x17: 'ReadWriteMultipleRegisters',
  0x18: 'ReadFifoQueue',
  0x2b: 'EncapsulatedInterface',
};

function isExceptionResponse(fc: number): boolean {
  return fc >= 0x80;
}

/** Modbus TCP 解析器。 */
export function createModbusTcpParser(): ProtocolParser {
  return {
    name: 'modbus-tcp-parser',
    protocol: 'modbus-tcp',
    parse(sample: Buffer | Uint8Array): ParseResult {
      const warnings: string[] = [];
      const buf = toBufferOrFail(sample, 'modbus-tcp');

      if (buf.length < MBAP_HEADER_LENGTH + 1) {
        throw new ParserError('truncated', 'Modbus TCP sample shorter than MBAP header + 1', {
          protocol: 'modbus-tcp',
        });
      }

      // MBAP 头
      const transactionId = buf.readUInt16BE(0);
      const protocolId = buf.readUInt16BE(2);
      const length = buf.readUInt16BE(4);
      const unitId = buf[6] ?? 0;

      if (protocolId !== 0x0000) {
        throw new ParserError(
          'wrong_protocol',
          `Modbus TCP protocol identifier must be 0x0000, got 0x${protocolId.toString(16).padStart(4, '0')}`,
          { protocol: 'modbus-tcp' },
        );
      }
      if (length < 1 || length > 253) {
        throw new ParserError(
          'header_malformed',
          `Modbus TCP length field must be 1..253, got ${length}`,
          { protocol: 'modbus-tcp' },
        );
      }
      if (unitId < 0 || unitId > 0xff) {
        throw new ParserError('header_malformed', `Modbus TCP unitId out of range: ${unitId}`, {
          protocol: 'modbus-tcp',
        });
      }

      // PDU
      const pduStart = MBAP_HEADER_LENGTH;
      const fc = buf[pduStart] ?? 0;
      if (fc === 0) {
        throw new ParserError(
          'header_malformed',
          'Modbus TCP function code = 0 (reserved/invalid)',
          { protocol: 'modbus-tcp' },
        );
      }

      const baseFields: Record<string, unknown> = {
        transactionId,
        protocolId,
        length,
        unitId,
        functionCode: fc,
        fcName: FC_NAMES[fc] ?? (isExceptionResponse(fc) ? 'ExceptionResponse' : `UserDefined(${fc})`),
      };

      if (isExceptionResponse(fc)) {
        baseFields.isException = true;
        baseFields.exceptionCode = fc & 0x7f;
        // 异常响应 PDU 通常只有 fc + exception_code（length=2）
        return { protocol: 'modbus-tcp', fields: baseFields, warnings };
      }

      // PDU 数据区起点（fc 之后）
      const dataStart = pduStart + 1;
      const dataEnd = Math.min(buf.length, pduStart + length);
      const dataLen = Math.max(0, dataEnd - dataStart);

      // 取最常用的 fc（0x03 ReadHoldingRegisters / 0x06 WriteSingleRegister /
      //                 0x10 WriteMultipleRegisters / 0x01 ReadCoils）做结构化抽取
      switch (fc) {
        case 0x01: // Read Coils
        case 0x02: // Read Discrete Inputs
        case 0x03: // Read Holding Registers
        case 0x04: // Read Input Registers
        {
          // request: startingAddress(2) + quantityOfRegisters(2)
          // response: byteCount(1) + values
          // 此 parser 处理请求 / 响应任一；若 dataLen === 4 则为请求；>=2 则为响应
          if (dataLen >= 4 && dataLen === 4) {
            baseFields.startingAddress = buf.readUInt16BE(dataStart);
            baseFields.quantityOfRegisters = buf.readUInt16BE(dataStart + 2);
            baseFields.direction = 'request';
          } else if (dataLen >= 2) {
            const byteCount = buf[dataStart] ?? 0;
            const values: number[] = [];
            const wantBytes = Math.min(byteCount, dataLen - 1);
            for (let i = 0; i + 1 < wantBytes; i += 2) {
              values.push(buf.readUInt16BE(dataStart + 1 + i));
            }
            baseFields.byteCount = byteCount;
            baseFields.values = values;
            baseFields.direction = 'response';
          } else {
            warnings.push(`Modbus fc=0x${fc.toString(16)} PDU data too short (${dataLen}B)`);
          }
          break;
        }
        case 0x05: // Write Single Coil → address(2) + value(2): 0x0000 OFF / 0xFF00 ON
        case 0x06: // Write Single Register → address(2) + value(2)
        {
          if (dataLen >= 4) {
            baseFields.writeAddress = buf.readUInt16BE(dataStart);
            baseFields.writeValue = buf.readUInt16BE(dataStart + 2);
            baseFields.direction = 'request-or-response';
          } else {
            warnings.push(`Modbus fc=0x${fc.toString(16)} single-write PDU truncated`);
          }
          break;
        }
        case 0x0f: // Write Multiple Coils
        case 0x10: // Write Multiple Registers
        {
          // request: startingAddress(2) + quantityOfRegisters(2) + byteCount(1) + values
          if (dataLen >= 5) {
            baseFields.startingAddress = buf.readUInt16BE(dataStart);
            baseFields.quantityOfRegisters = buf.readUInt16BE(dataStart + 2);
            const byteCount = buf[dataStart + 4] ?? 0;
            const writeValues: number[] = [];
            const wantBytes = Math.min(byteCount, dataLen - 5);
            for (let i = 0; i + 1 < wantBytes; i += 2) {
              writeValues.push(buf.readUInt16BE(dataStart + 5 + i));
            }
            baseFields.byteCount = byteCount;
            baseFields.writeValues = writeValues;
            baseFields.direction = 'request';
          } else {
            warnings.push(`Modbus fc=0x${fc.toString(16)} multi-write PDU truncated`);
          }
          break;
        }
        default:
          // 其它公共码 / 用户自定义：保留 raw bytes
          baseFields.rawPdu = buf.subarray(pduStart, dataEnd);
      }

      return { protocol: 'modbus-tcp', fields: baseFields, warnings };
    },
  };
}

/**
 * ledger/export-csv.ts：审计事件 CSV 导出。
 *
 * 设计动机：
 *   - 设备科/信息科人员需要把审计事件导出给飞检/内审；CSV 是最通用格式
 *     （Excel / 监管平台 / 邮件附件都能直接打开）。
 *   - **脱敏**：不输出 raw payload / extra_json 全文，只导出 metadata（id/ts
 *     asset_id/snapshot_hash/action/status/error），避免把含患者姓名/身份证
 *     等敏感字段的 extra_json 误导出。
 *   - **表头固定**：`ts,asset_id,snapshot_hash,action,status,error`，便于监管
 *     工具按列定位。
 *   - **空结果仍写表头**：避免下游脚本「header missing」异常。
 *
 * 责任链位置：
 *   - 上游：T25 audit-query（listEvents 复用）
 *   - 下游：设备科 CLI / 信息科 Dashboard 导出按钮
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import type { AuditService } from './audit.js';
import type { AuditFilters, AuditEventRow } from './audit.js';

/** CSV 表头（顺序固定，便于监管工具解析）。 */
export const CSV_HEADERS = [
  'ts',
  'asset_id',
  'snapshot_hash',
  'action',
  'status',
  'error',
] as const;

export type CsvHeader = (typeof CSV_HEADERS)[number];

/** 导出结果摘要（返回给调用方，便于 UI 反馈）。 */
export interface CsvExportResult {
  /** 写入文件的绝对或相对路径。 */
  outPath: string;
  /** 实际写入的事件行数（含表头 = 行数 + 1）。 */
  rowsWritten: number;
  /** 表头行数（始终 = 1）。 */
  headerWritten: boolean;
}

/**
 * 把审计事件过滤结果导出为 CSV 文件。
 *
 * 行为约定：
 *   - 表头固定为 `CSV_HEADERS`（`ts,asset_id,snapshot_hash,action,status,error`）。
 *   - 每行字段顺序与表头对齐。
 *   - 包含逗号 / 引号 / 换行的字段按 RFC 4180 转义（双引号包裹 + 内嵌双引号 → 两个）。
 *   - `error` 字段从 `extra_json` 中提取 `error` 键；extra_json 解析失败或无 error 键时为空。
 *   - 空结果（无匹配行）也写表头，便于下游脚本按 header 解析。
 *   - `outPath` 的父目录会自动创建（recursive mkdirSync）。
 *
 * @param audit  AuditService 实例
 * @param filters 过滤条件（直接透传给 listEvents）
 * @param outPath 输出 CSV 文件路径
 */
export function exportEventsCsv(
  audit: AuditService,
  filters: AuditFilters,
  outPath: string,
): CsvExportResult {
  const events = audit.listEvents(filters);
  const rows = events.map((row) => rowToCsvLine(row));
  const header = CSV_HEADERS.join(',');
  const body = rows.length > 0 ? '\n' + rows.join('\n') + '\n' : '\n';
  const content = header + body;

  // 防御：父目录不存在时自动创建（recursive）
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, content, 'utf8');

  return {
    outPath,
    rowsWritten: events.length,
    headerWritten: true,
  };
}

/**
 * 把单条 audit row 转成 CSV 一行（不含末尾换行）。
 * 内部函数，单测可独立覆盖字段顺序与转义。
 */
export function rowToCsvLine(row: AuditEventRow): string {
  const fields: ReadonlyArray<string | null | undefined> = [
    row.ts,
    row.asset_id,
    row.snapshot_hash,
    row.action,
    row.status,
    extractErrorField(row.extra_json),
  ];
  return fields.map(csvEscape).join(',');
}

/** 从 extra_json 字符串中提取 error 字段（解析失败 → 空字符串）。 */
function extractErrorField(extraJson: string | null): string {
  if (!extraJson) return '';
  try {
    const parsed: unknown = JSON.parse(extraJson);
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const value = (parsed as Record<string, unknown>).error;
      if (typeof value === 'string') return value;
      if (value === null || value === undefined) return '';
      // 非字符串 error → JSON 字符串化（保持信息但避免列错位）
      try {
        return JSON.stringify(value);
      } catch {
        return '';
      }
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * RFC 4180 字段转义：
 *   - 包含逗号 / 双引号 / CR / LF → 用双引号包裹
 *   - 内嵌双引号 → 双写（""）
 *   - null / undefined → 空字符串
 */
export function csvEscape(value: string | null | undefined): string {
  if (value === null || value === undefined) return '';
  const s = String(value);
  if (s === '') return '';
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}
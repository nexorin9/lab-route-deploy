/**
 * src/dashboard/filter.ts：Dashboard 筛选逻辑（纯函数）。
 *
 * 设计动机（与 app.js 中的客户端筛选保持一致）：
 *   - 把"按状态 / 按协议筛选设备列表"的逻辑提到独立模块，
 *     既能被 app.js 内联复用（保持前端无构建），也能被 vitest 直接单测。
 *   - 不引入 jsdom 等浏览器依赖；保持单测 < 100ms 跑完。
 *
 * 设计约束：
 *   - 纯函数：无副作用，输入输出完全可预测，便于 vitest fast 跑完。
 *   - 协议枚举：与 src/core/protocols/types.ts 中的 ProtocolKind 一致。
 *   - 状态枚举：与 src/core/ledger/state-machine.ts 中的 DeviceStatus 一致。
 */

export type DeviceStatus = 'starting' | 'online' | 'degraded' | 'offline';
export type DeviceProtocol = 'hl7v2-mllp' | 'astm-e1394' | 'dicom-dimse' | 'mqtt' | 'modbus-tcp';

/** 设备记录最小字段集（与 /api/devices 输出对齐）。 */
export interface DeviceRow {
  asset_id: string;
  status: string;
  protocol?: string;
  model?: string;
  last_heartbeat_at?: string | null;
  last_data_at?: string | null;
  [key: string]: unknown;
}

/** 筛选条件。空串/null/undefined 表示不过滤。 */
export interface DeviceFilter {
  status?: string;
  protocol?: string;
}

/**
 * 按状态 + 协议筛选设备列表。
 * 任一筛选条件为空时跳过该维度。
 */
export function filterDevices<T extends DeviceRow>(devices: T[], filter: DeviceFilter): T[] {
  return devices.filter((d) => {
    if (filter.status && filter.status !== '' && d.status !== filter.status) return false;
    if (filter.protocol && filter.protocol !== '' && d.protocol !== filter.protocol) return false;
    return true;
  });
}

/**
 * 从设备列表中提取所有出现过的协议（去重 + 字典序排序）。
 * 用于"协议筛选下拉"的选项生成。
 */
export function uniqueProtocols<T extends DeviceRow>(devices: T[]): string[] {
  const set = new Set<string>();
  for (const d of devices) {
    if (d.protocol) set.add(d.protocol);
  }
  return Array.from(set).sort();
}

/**
 * 统计各状态设备数（用于概览卡）。
 * 不在状态枚举内的 status 归入 'unknown'，调用方可决定是否显示。
 */
export interface StatusCounts {
  starting: number;
  online: number;
  degraded: number;
  offline: number;
  unknown: number;
}

export function countByStatus<T extends DeviceRow>(devices: T[]): StatusCounts {
  const counts: StatusCounts = {
    starting: 0,
    online: 0,
    degraded: 0,
    offline: 0,
    unknown: 0,
  };
  for (const d of devices) {
    if (d.status === 'starting' || d.status === 'online' || d.status === 'degraded' || d.status === 'offline') {
      counts[d.status] += 1;
    } else {
      counts.unknown += 1;
    }
  }
  return counts;
}
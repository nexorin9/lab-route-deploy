/**
 * tests/unit/dashboard-filter.test.ts：Dashboard 筛选纯函数单测。
 *
 * 覆盖：
 *   - filterDevices：状态 / 协议过滤
 *   - uniqueProtocols：去重 + 排序
 *   - countByStatus：4 状态 + unknown 兜底
 */

import { describe, expect, it } from 'vitest';

import { countByStatus, filterDevices, uniqueProtocols } from '../../src/dashboard/filter.js';

const devices = [
  { asset_id: 'EQ-2024-0001', status: 'online', protocol: 'hl7v2-mllp' },
  { asset_id: 'EQ-2024-0002', status: 'degraded', protocol: 'astm-e1394' },
  { asset_id: 'EQ-2024-0003', status: 'offline', protocol: 'modbus-tcp' },
  { asset_id: 'EQ-2024-0004', status: 'online', protocol: 'mqtt' },
  { asset_id: 'EQ-2024-0005', status: 'online', protocol: 'hl7v2-mllp' },
  { asset_id: 'EQ-2024-0006', status: 'starting' },
];

describe('filterDevices', () => {
  it('空筛选返回全部', () => {
    expect(filterDevices(devices, {})).toHaveLength(6);
  });

  it('空字符串筛选等同于不过滤', () => {
    expect(filterDevices(devices, { status: '' })).toHaveLength(6);
    expect(filterDevices(devices, { protocol: '' })).toHaveLength(6);
  });

  it('按 status=online 过滤', () => {
    const out = filterDevices(devices, { status: 'online' });
    expect(out.map((d) => d.asset_id)).toEqual([
      'EQ-2024-0001',
      'EQ-2024-0004',
      'EQ-2024-0005',
    ]);
  });

  it('按 protocol=hl7v2-mllp 过滤', () => {
    const out = filterDevices(devices, { protocol: 'hl7v2-mllp' });
    expect(out.map((d) => d.asset_id)).toEqual(['EQ-2024-0001', 'EQ-2024-0005']);
  });

  it('status + protocol 组合过滤', () => {
    const out = filterDevices(devices, { status: 'online', protocol: 'hl7v2-mllp' });
    expect(out.map((d) => d.asset_id)).toEqual(['EQ-2024-0001', 'EQ-2024-0005']);
  });

  it('无匹配返回空数组', () => {
    expect(filterDevices(devices, { status: 'offline', protocol: 'mqtt' })).toEqual([]);
  });

  it('协议字段缺失的设备被 protocol 过滤排除', () => {
    const out = filterDevices(devices, { protocol: 'hl7v2-mllp' });
    // EQ-2024-0006 没有 protocol → 排除
    expect(out.find((d) => d.asset_id === 'EQ-2024-0006')).toBeUndefined();
  });
});

describe('uniqueProtocols', () => {
  it('提取所有不重复协议并按字典序排序', () => {
    const out = uniqueProtocols(devices);
    expect(out).toEqual(['astm-e1394', 'hl7v2-mllp', 'modbus-tcp', 'mqtt']);
  });

  it('空列表返回空数组', () => {
    expect(uniqueProtocols([])).toEqual([]);
  });

  it('所有设备都缺 protocol → 空数组', () => {
    expect(
      uniqueProtocols([
        { asset_id: 'a', status: 'online' },
        { asset_id: 'b', status: 'offline' },
      ]),
    ).toEqual([]);
  });
});

describe('countByStatus', () => {
  it('统计各状态设备数', () => {
    const counts = countByStatus(devices);
    expect(counts.online).toBe(3);
    expect(counts.degraded).toBe(1);
    expect(counts.offline).toBe(1);
    expect(counts.starting).toBe(1);
    expect(counts.unknown).toBe(0);
  });

  it('空列表返回全 0', () => {
    expect(countByStatus([])).toEqual({
      starting: 0,
      online: 0,
      degraded: 0,
      offline: 0,
      unknown: 0,
    });
  });

  it('未知 status 归入 unknown', () => {
    const counts = countByStatus([
      { asset_id: 'a', status: 'online' },
      { asset_id: 'b', status: 'frobnicated' },
    ]);
    expect(counts.online).toBe(1);
    expect(counts.unknown).toBe(1);
  });
});
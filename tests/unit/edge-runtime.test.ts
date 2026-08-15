/**
 * edge-runtime.test.ts：T07 边缘运行时单元测试。
 *
 * 覆盖：
 *   1) factory 选择：mode=docker → DockerRuntime；mode=bare → BareRuntime
 *   2) BareRuntime 状态推进：start() 后从 starting → online；
 *      recordDataEvent() 让 degraded → online；stop() → offline
 *   3) DockerRuntime 探测失败：注入 probe 抛错时 DockerRuntime.create 抛
 *      DockerUnavailableError；reason 字段正确
 *
 * 其它不变量：
 *   - asset_id / mode 字段在两种实现上保持一致
 *   - onStatusChange 监听器正确触发
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

import {
  createEdgeRuntime,
  createBareRuntimeSync,
  BareRuntime,
  DockerRuntime,
  DockerUnavailableError,
  probeDocker,
  type EdgeRuntimeMode,
  type EdgeRuntimeStatus,
} from '../../src/runtime/factory.js';
import type { EdgeRuntime } from '../../src/runtime/types.js';

describe('T07 · edge runtime factory', () => {
  describe('mode dispatch', () => {
    it('mode="bare" returns BareRuntime instance', async () => {
      const rt = await createEdgeRuntime({
        mode: 'bare',
        asset_id: 'EQ-2024-0001',
        imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
      });
      expect(rt).toBeInstanceOf(BareRuntime);
      expect(rt.mode).toBe<EdgeRuntimeMode>('bare');
      expect(rt.asset_id).toBe('EQ-2024-0001');
      expect(rt.status()).toBe<EdgeRuntimeStatus>('starting');
      // 启动 → online（CI 一定有 node）
      await rt.start();
      expect(rt.status()).toBe<EdgeRuntimeStatus>('online');
      await rt.stop();
    });

    it('mode="docker" with successful probe returns DockerRuntime instance', async () => {
      const probe = vi.fn(async () => {
        /* 模拟成功探测 */
      });
      const rt = await createEdgeRuntime({
        mode: 'docker',
        asset_id: 'EQ-2024-0002',
        imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
        probe,
      });
      expect(rt).toBeInstanceOf(DockerRuntime);
      expect(rt.mode).toBe<EdgeRuntimeMode>('docker');
      expect(rt.asset_id).toBe('EQ-2024-0002');
      expect(probe).toHaveBeenCalledTimes(1);
    });

    it('mode="docker" with probe failure throws DockerUnavailableError', async () => {
      const probe = vi.fn(async () => {
        throw new DockerUnavailableError('docker CLI not found in PATH', {
          reason: 'binary_missing',
        });
      });
      await expect(
        createEdgeRuntime({
          mode: 'docker',
          asset_id: 'EQ-2024-0003',
          imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
          probe,
        }),
      ).rejects.toBeInstanceOf(DockerUnavailableError);
    });
  });

  describe('DockerUnavailableError', () => {
    it('carries reason and fallback fields', () => {
      const cause = new Error('ENOENT');
      const err = new DockerUnavailableError('docker CLI not found in PATH', {
        reason: 'binary_missing',
        cause,
      });
      expect(err.name).toBe('DockerUnavailableError');
      expect(err.reason).toBe('binary_missing');
      expect(err.fallback).toBe('bare');
      expect(err.cause).toBe(cause);
      expect(err.message).toContain('docker CLI not found');
    });
  });

  describe('createBareRuntimeSync', () => {
    it('returns BareRuntime synchronously without probing', () => {
      const rt = createBareRuntimeSync({
        asset_id: 'EQ-2024-0099',
        imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
      });
      expect(rt).toBeInstanceOf(BareRuntime);
      expect(rt.asset_id).toBe('EQ-2024-0099');
      expect(rt.status()).toBe('starting');
    });
  });
});

describe('T07 · BareRuntime state machine', () => {
  let rt: BareRuntime;

  beforeEach(() => {
    rt = createBareRuntimeSync({
      asset_id: 'EQ-2024-0007',
      imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
    });
  });

  afterEach(async () => {
    try {
      await rt.stop();
    } catch {
      /* swallow */
    }
  });

  it('start() pushes starting → online and tracks child pid', async () => {
    await rt.start();
    expect(rt.status()).toBe('online');
    expect(rt.getChildPid()).toBeTypeOf('number');
    expect(rt.getChildPid()).toBeGreaterThan(0);
  });

  it('recordDataEvent from online stays online (no spurious transition)', async () => {
    await rt.start();
    expect(rt.status()).toBe('online');
    rt.recordDataEvent({ sample_id: 'X-001' });
    expect(rt.status()).toBe('online');
    expect(rt.getLastDataAt()).not.toBeNull();
  });

  it('forced degraded → online via recordHeartbeat', async () => {
    await rt.start();
    // 直接推进 status 到 degraded（模拟 30s 无心跳）
    // 通过 recordHeartbeat 从 degraded 回流 online
    (rt as unknown as { _status: EdgeRuntimeStatus })._status = 'degraded';
    rt.recordHeartbeat();
    expect(rt.status()).toBe('online');
  });

  it('forced offline → online via recordHeartbeat', async () => {
    await rt.start();
    (rt as unknown as { _status: EdgeRuntimeStatus })._status = 'offline';
    rt.recordHeartbeat();
    expect(rt.status()).toBe('online');
  });

  it('stop() pushes status to offline', async () => {
    await rt.start();
    expect(rt.status()).toBe('online');
    await rt.stop();
    expect(rt.status()).toBe('offline');
    expect(rt.getChildPid()).toBeNull();
  });

  it('healthcheck returns ok when online', async () => {
    await rt.start();
    const result = await rt.healthcheck();
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeTypeOf('number');
  });

  it('healthcheck returns not-ok when offline', async () => {
    // 不 start，直接 healthcheck
    const result = await rt.healthcheck();
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe('T07 · BareRuntime spawn failure', () => {
  it('when spawn throws synchronously, status becomes degraded', async () => {
    const rt = new BareRuntime({
      asset_id: 'EQ-2024-0098',
      imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
      spawn: () => {
        throw new Error('spawn ENOENT');
      },
    });
    await expect(rt.start()).rejects.toThrow('spawn ENOENT');
    expect(rt.status()).toBe('degraded');
    expect(rt.getLastError()).toContain('spawn ENOENT');
  });

  it('when spawn emits "error" event before spawn, start() rejects', async () => {
    // child_process 的 error 事件路径：spawn 后异步报错
    const fakeChild = new EventEmitter() as EventEmitter & { pid?: number; kill?: () => boolean };
    fakeChild.pid = undefined;
    const rt = new BareRuntime({
      asset_id: 'EQ-2024-0097',
      imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
      spawn: () => fakeChild as never,
    });
    const startPromise = rt.start();
    // 立刻发出 error 事件
    setImmediate(() => fakeChild.emit('error', new Error('async spawn failure')));
    await expect(startPromise).rejects.toThrow('async spawn failure');
    expect(rt.status()).toBe('degraded');
  });
});

describe('T07 · DockerRuntime probe integration', () => {
  it('probeDocker() returns silently when docker CLI exists', async () => {
    // CI 上可能没有 docker；probeDocker 失败是允许的（不是断言点）
    // 仅断言返回值类型 + 不抛特定错误
    try {
      await probeDocker();
      // 不抛错 → docker 可用
    } catch (e) {
      if (e instanceof DockerUnavailableError) {
        // 环境无 docker；reason 字段必须正确
        expect(['binary_missing', 'socket_missing', 'env_unset', 'probe_failed']).toContain(
          e.reason,
        );
      } else {
        throw e;
      }
    }
  });
});

describe('T07 · status listener', () => {
  it('BareRuntime emits status events to onStatusChange listeners', async () => {
    const rt = createBareRuntimeSync({
      asset_id: 'EQ-2024-0008',
      imageReference: 'lab-route-deploy/edge:hl7v2-mllp:1.0.0',
    });
    const events: EdgeRuntimeStatus[] = [];
    rt.on('status', (s: EdgeRuntimeStatus) => events.push(s));
    await rt.start();
    await rt.stop();
    // 期望至少 online → offline
    expect(events).toContain('online');
    expect(events[events.length - 1]).toBe('offline');
  });
});
#!/usr/bin/env node
/**
 * bin/edge-stub.js：边缘协议容器 stub。
 *
 * 真实部署时由对应协议镜像替换（hl7v2-mllp / astm-e1394 / dicom-dimse /
 * mqtt / modbus-tcp 五类之一）；本 stub 仅在 CI / 无 Docker 环境 / 编排
 * 联调时使用，提供：
 *   - 立即 stdout 一条 startup JSON，让父进程知道子进程已 ready
 *   - 处理 SIGTERM / SIGINT 优雅退出
 *
 * 收到 EDGE_STUB_MODE=1 时进入 stub 模式（默认）；
 * 其它模式保留扩展点（未来按 protocol 派发）。
 */

'use strict';

const assetId = process.env.EDGE_ASSET_ID || 'unknown';
const imageRef = process.env.EDGE_IMAGE_REFERENCE || '';
const startedAt = new Date().toISOString();

const banner = {
  event: 'edge_stub_started',
  asset_id: assetId,
  image_reference: imageRef,
  started_at: startedAt,
  pid: process.pid,
};

process.stdout.write(JSON.stringify(banner) + '\n');

let exiting = false;
function shutdown(signal) {
  if (exiting) return;
  exiting = true;
  const exitEvent = {
    event: 'edge_stub_stopping',
    asset_id: assetId,
    signal,
    stopped_at: new Date().toISOString(),
  };
  try {
    process.stdout.write(JSON.stringify(exitEvent) + '\n');
  } catch {
    /* swallow */
  }
  // 给 stdout flush 的机会
  setTimeout(() => {
    process.exit(0);
  }, 50).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// 占位：保持进程 alive，每 5s 写一条心跳，方便父进程 / 测试看到活动迹象。
const heartbeat = setInterval(() => {
  if (exiting) return;
  const hb = {
    event: 'edge_stub_heartbeat',
    asset_id: assetId,
    ts: new Date().toISOString(),
  };
  try {
    process.stdout.write(JSON.stringify(hb) + '\n');
  } catch {
    /* swallow */
  }
}, 5000);
heartbeat.unref();
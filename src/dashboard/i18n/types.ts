/**
 * dashboard/i18n/types.ts：i18n 字典的 TypeScript 类型声明。
 *
 * 用途：BASE locale JSON 用 fs.readFile 运行时加载（避免 tsconfig 兼容性问题），
 * 但仍要保留强类型校验。Dashboard 渲染代码 i18nDict.devices.summary.total 等用法
 * 都会被 tsc 强校验。
 *
 * 字典结构与 src/dashboard/locales/zh-CN/<ns>.json 一一对应。
 */

export interface DevicesDict {
  title: string;
  tabs: {
    overview: string;
    list: string;
  };
  fields: {
    asset_id: string;
    model: string;
    protocol: string;
    status: string;
    last_heartbeat: string;
    last_data: string;
    snapshot_hash: string;
  };
  status_label: {
    starting: string;
    online: string;
    degraded: string;
    offline: string;
  };
  summary: {
    total: string;
    online: string;
    degraded: string;
    offline: string;
    starting: string;
  };
  empty: string;
  loading: string;
  error: string;
}

export interface DeploymentsDict {
  title: string;
  tabs: {
    recent: string;
  };
  fields: {
    ts: string;
    asset_id: string;
    action: string;
    status: string;
    snapshot_hash: string;
    stage: string;
    error: string;
  };
  action_label: {
    deploy: string;
    rollback: string;
    confirm: string;
    cancel: string;
    sample_ack: string;
    manifest_freeze: string;
    protocol_detected: string;
    runtime_started: string;
    runtime_stopped: string;
    heartbeat_missing: string;
    error: string;
  };
  status_label: {
    ok: string;
    error: string;
    pending: string;
    confirmed: string;
    cancelled: string;
  };
  empty: string;
  loading: string;
  error: string;
}

export interface AuditDict {
  title: string;
  tabs: {
    pending: string;
    all: string;
  };
  fields: {
    id: string;
    op_type: string;
    asset_id: string;
    requested_by: string;
    requested_at: string;
    status: string;
    reason: string;
  };
  op_label: {
    rollback: string;
    target_change: string;
  };
  status_label: {
    pending: string;
    confirmed: string;
    cancelled: string;
  };
  actions: {
    confirm: string;
    cancel: string;
  };
  empty: string;
  loading: string;
  error: string;
}

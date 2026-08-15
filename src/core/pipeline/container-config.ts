/**
 * container-config.ts：基于「设备声明 + 已识别协议」生成边缘协议容器配置。
 *
 * 字段语义：
 *   - image:     容器镜像名（按 protocol 分发固定 tag；后续 T07 由 Dockerfile 构建）
 *   - env:       容器启动时注入的环境变量（设备端点 + 目标系统地址）
 *   - ports:     容器对外暴露的端口（listening）
 *   - volumes:   挂载点（样本字节流 / 配置 / 审计日志）
 *
 * 设计动机：
 *   与 runBuildPipeline 的 "freeze" 阶段解耦——freeze 只负责 hash，
 *   generate 才把协议特性落地到具体的容器配置。这样同一份 manifest + 同一
 *   个 hash 可以被多次 generate（不同环境参数注入）。
 */

import type { DeviceManifest, ProtocolKind } from '../manifest/schema.js';

export interface ContainerPort {
  /** 容器内监听端口（与 manifest.endpoint.port 对齐）。 */
  readonly containerPort: number;
  /** 协议枚举，方便 runtime 层做协议相关 healthcheck。 */
  readonly protocol: ProtocolKind;
  /** 传输方式（tcp / tls / http / https / mqtt / mqtts）。 */
  readonly transport: string;
}

export interface ContainerVolume {
  /** 容器内路径。 */
  readonly containerPath: string;
  /** 可读 / 可写标识。 */
  readonly mode: 'ro' | 'rw';
  /** 描述性用途（用于审计展示）。 */
  readonly purpose: 'sample' | 'config' | 'audit-log' | 'snapshot';
}

export interface ContainerConfig {
  /** 容器镜像（按 protocol 选定）。 */
  readonly image: string;
  /** 镜像 tag（如 1.0.0 / latest）。 */
  readonly tag: string;
  /** 完整镜像引用（image:tag）。 */
  readonly reference: string;
  /** 容器启动环境变量。 */
  readonly env: Readonly<Record<string, string>>;
  /** 暴露端口。 */
  readonly ports: readonly ContainerPort[];
  /** 挂载点。 */
  readonly volumes: readonly ContainerVolume[];
  /** 容器重启策略（max 3 次 by heartbeat policy；此处只声明默认）。 */
  readonly restart: 'no' | 'on-failure' | 'always';
  /** 资源限制（占位；具体数值由 EdgeRuntime 决定）。 */
  readonly resources: {
    readonly cpuShares: number;
    readonly memoryMb: number;
  };
}

/**
 * generateContainerConfig：根据 manifest + 已识别协议生成边缘协议容器配置。
 *
 * 协议 ↔ 默认端口映射与 src/core/protocols/* 保持一致；
 * 若 manifest.endpoint.port 与协议默认不一致，保留 manifest 声明值（设备科已核准）。
 */
export function generateContainerConfig(
  manifest: DeviceManifest,
  protocol: ProtocolKind,
): ContainerConfig {
  const imageName = `lab-route-deploy/edge:${protocol}`;
  const tag = manifest.version;
  const reference = `${imageName}:${tag}`;

  // 暴露端口：容器监听设备端点（出站到 HIS/LIS 由容器内 sidecar 完成）
  const ports: ContainerPort[] = [
    {
      containerPort: manifest.endpoint.port,
      protocol,
      transport: manifest.endpoint.transport ?? defaultTransportFor(protocol),
    },
  ];

  // 协议相关默认镜像端口（用于 healthcheck / 端口冲突探测）
  const protocolDefaultPort = defaultPortFor(protocol);
  if (protocolDefaultPort !== manifest.endpoint.port) {
    ports.push({
      containerPort: protocolDefaultPort,
      protocol,
      transport: 'tcp',
    });
  }

  // 环境变量：注入设备端点 + 目标系统（不写入密钥，仅连接信息）
  const env: Record<string, string> = {
    EDGE_ASSET_ID: manifest.asset_id,
    EDGE_PROTOCOL: protocol,
    EDGE_DEVICE_HOST: manifest.endpoint.host,
    EDGE_DEVICE_PORT: String(manifest.endpoint.port),
    EDGE_TARGET_SYSTEM: manifest.target_system,
    EDGE_TARGET_ADAPTER: manifest.target_adapter,
    EDGE_MANIFEST_VERSION: manifest.version,
  };
  if (manifest.endpoint.path) {
    env.EDGE_DEVICE_PATH = manifest.endpoint.path;
  }

  // 挂载：样本流（只读）+ 审计日志目录（可写）+ 快照目录（只读）
  const volumes: ContainerVolume[] = [
    {
      containerPath: '/var/lib/lab-route-deploy/samples',
      mode: 'ro',
      purpose: 'sample',
    },
    {
      containerPath: '/etc/lab-route-deploy/config.yaml',
      mode: 'ro',
      purpose: 'config',
    },
    {
      containerPath: '/var/log/lab-route-deploy',
      mode: 'rw',
      purpose: 'audit-log',
    },
    {
      containerPath: '/var/lib/lab-route-deploy/snapshots',
      mode: 'ro',
      purpose: 'snapshot',
    },
  ];

  return {
    image: imageName,
    tag,
    reference,
    env: Object.freeze(env),
    ports: Object.freeze(ports),
    volumes: Object.freeze(volumes),
    restart: 'on-failure',
    resources: {
      cpuShares: 512,
      memoryMb: 256,
    },
  };
}

/**
 * 协议默认端口（与 src/core/protocols/* 一致）。
 */
export function defaultPortFor(protocol: ProtocolKind): number {
  switch (protocol) {
    case 'hl7v2-mllp':
      return 6661;
    case 'astm-e1394':
      return 5000;
    case 'dicom-dimse':
      return 11112;
    case 'mqtt':
      return 1883;
    case 'modbus-tcp':
      return 502;
    default: {
      // 协议枚举穷举；如未来新增，须在此扩展。
      const _exhaustive: never = protocol;
      throw new Error(`unknown protocol: ${String(_exhaustive)}`);
    }
  }
}

/**
 * 协议默认传输方式。
 */
export function defaultTransportFor(protocol: ProtocolKind): string {
  switch (protocol) {
    case 'hl7v2-mllp':
      return 'tcp';
    case 'astm-e1394':
      return 'tcp';
    case 'dicom-dimse':
      return 'tcp';
    case 'mqtt':
      return 'tcp';
    case 'modbus-tcp':
      return 'tcp';
    default: {
      const _exhaustive: never = protocol;
      throw new Error(`unknown protocol: ${String(_exhaustive)}`);
    }
  }
}
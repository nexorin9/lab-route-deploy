/**
 * cli/commands/deploy.ts：device deploy <asset_id>
 *
 * 流程：
 *   1) 读 data/devices/<asset_id>.yaml → DeviceManifest
 *   2) 加载 asset-master.yaml 只读视图，校验 asset_id 权威性
 *   3) 构造协议探测器注册表 + 选 bare 边缘运行时
 *   4) 构造出站 adapter（按 manifest.target_adapter 选择）
 *   5) 跑 devicePipeline.orchestrate → 写 deployment_audit（status='ok'） + device_state（online）
 *
 * 验收：合法 manifest 跑完 4 阶段并写 audit + device_state；非法 manifest 抛错并
 *       写 deployment_audit status='error'。
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { Command } from 'commander';
import {
  validateManifestOrThrow,
} from '../../core/manifest/validate.js';
import {
  assertAssetIdInMasterView,
  loadMasterView,
} from '../../core/manifest/asset-id.js';
import { createProtocolRegistry } from '../../core/protocols/registry.js';
import { createHl7v2MllpDetector } from '../../core/protocols/hl7v2-mllp.js';
import { createAstmE1394Detector } from '../../core/protocols/astm-e1394.js';
import { createDicomDimseDetector } from '../../core/protocols/dicom-dimse.js';
import { createMqttDetector } from '../../core/protocols/mqtt.js';
import { createModbusTcpDetector } from '../../core/protocols/modbus-tcp.js';
import {
  createEdgeRuntime,
} from '../../runtime/factory.js';
import { createBareRuntimeSync } from '../../runtime/factory.js';
import { createHL7V2MllpAdapter } from '../../adapters/outbound/hl7v2-mllp.js';
import { createFhirR5Adapter } from '../../adapters/outbound/fhir-r5.js';
import { createLisBinaryAdapter } from '../../adapters/outbound/lis-binary.js';
import { devicePipeline, PipelineStageError } from '../../core/pipeline/orchestrate.js';
import { AuditService } from '../../core/ledger/audit.js';
import { DeviceStateMachine } from '../../core/ledger/state.js';
import { readFileIfExists } from './_fs-util.js';
import type { CliContext } from '../context.js';
import { createOutputFormatter } from '../output.js';

export interface DeployOptions {
  devicesDir?: string;
  masterView?: string;
  /** 测试钩子：注入样本字节（不读文件系统） */
  sampleBase64?: string;
  /** 测试钩子：注入 bare runtime stub script 路径 */
  stubScriptPath?: string;
  /** 测试钩子：跳过实际出站推送（仅走 audit） */
  skipRoute?: boolean;
}

/**
 * 构造默认协议探测器注册表（5 探测器，priority 升序）。
 */
export function buildDefaultRegistry() {
  const r = createProtocolRegistry();
  r.register(createHl7v2MllpDetector());
  r.register(createAstmE1394Detector());
  r.register(createDicomDimseDetector());
  r.register(createMqttDetector());
  r.register(createModbusTcpDetector());
  return r;
}

/**
 * 根据 manifest.target_adapter 构造对应出站 adapter。
 * 端点走 env 默认值（HL7/FHIR/LIS）。
 */
export function buildOutboundAdapter(
  manifest: { target_adapter: string; target_system: string },
  ctx: CliContext,
) {
  if (manifest.target_adapter === 'hl7v2-mllp') {
    return createHL7V2MllpAdapter({
      host: ctx.env.HL7_MLLP_HOST,
      port: Number(ctx.env.HL7_MLLP_PORT),
    });
  }
  if (manifest.target_adapter === 'fhir-r5') {
    return createFhirR5Adapter({
      base_url: ctx.env.FHIR_BASE_URL,
      timeoutMs: Number(ctx.env.MODEL_TIMEOUT_MS),
    });
  }
  if (manifest.target_adapter === 'lis-binary') {
    return createLisBinaryAdapter({
      vendor: 'unknown-vendor',
      host: ctx.env.MODBUS_GATEWAY_HOST,
      port: Number(ctx.env.MODBUS_GATEWAY_PORT),
      realConnection: false,
    });
  }
  throw new Error(`unsupported target_adapter: ${String(manifest.target_adapter)}`);
}

/**
 * 内部：跑编排 + 写 audit / device_state。
 * 返回 { snapshot_hash, status, events }，CLI 用它做格式化输出。
 */
export async function runDeploy(
  assetId: string,
  opts: DeployOptions,
  ctx: CliContext,
): Promise<{ snapshot_hash: string; status: 'ok' | 'error'; events: unknown[] }> {
  const devicesDir = opts.devicesDir ?? './data/devices';
  const masterPath = opts.masterView ?? ctx.env.DEVICE_MASTER_VIEW_PATH;

  // 1) 读 manifest YAML
  const manifestPath = resolve(devicesDir, `${assetId}.yaml`);
  let rawYaml: string;
  try {
    rawYaml = await readFile(manifestPath, 'utf8');
  } catch (e) {
    throw new Error(`failed to read device manifest at ${manifestPath}: ${(e as Error).message}`);
  }
  const parsed = parseYaml(rawYaml);
  const manifest = validateManifestOrThrow(parsed);

  // 2) 资产主数据校验
  const view = await loadMasterView(masterPath);
  assertAssetIdInMasterView(manifest.asset_id, view);

  // 3) 构造探测器 + runtime + adapter
  const registry = buildDefaultRegistry();
  const runtime = opts.stubScriptPath
    ? createBareRuntimeSync({
        asset_id: manifest.asset_id,
        stubScriptPath: opts.stubScriptPath,
      })
    : await createEdgeRuntime({
        mode: ctx.env.EDGE_RUNTIME_MODE,
        asset_id: manifest.asset_id,
      });

  const adapter = buildOutboundAdapter(manifest, ctx);

  // 4) 加载样本字节（若有）
  let sampleBytes: Buffer | null = null;
  if (opts.sampleBase64) {
    sampleBytes = Buffer.from(opts.sampleBase64, 'base64');
  } else if (manifest.sample_payload.path) {
    const buf = await readFileIfExists(resolve(devicesDir, '..', manifest.sample_payload.path));
    if (buf) sampleBytes = buf;
  } else if (manifest.sample_payload.inline) {
    sampleBytes = Buffer.from(manifest.sample_payload.inline, 'utf8');
  }

  const audit = new AuditService({ db: ctx.db });
  const stateMachine = new DeviceStateMachine({ db: ctx.db });

  // 5) 编排
  try {
    const result = await devicePipeline.orchestrate(manifest, {
      registry,
      runtime,
      adapter,
      sampleBytes,
    });
    // 写 audit + device_state（成功路径）
    audit.writeConfirmedEvent({
      snapshot_hash: result.snapshot_hash,
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'ok',
      extra: {
        protocol: result.protocol,
        control_id: result.route_result.control_id,
        latency_ms: result.route_result.latency_ms,
      },
    });
    stateMachine.onHeartbeat(manifest.asset_id);
    stateMachine.onData(manifest.asset_id);
    return {
      snapshot_hash: result.snapshot_hash,
      status: 'ok',
      events: [...result.events],
    };
  } catch (e) {
    // 失败路径：写一条 error 事件到 deployment_audit（若 hash 可用）
    const snapshotHash =
      e instanceof PipelineStageError && e.events.length > 0
        ? (e.events.find((ev) => 'snapshot_hash' in ev) as { snapshot_hash?: string } | undefined)
            ?.snapshot_hash
        : undefined;
    audit.writeConfirmedEvent({
      snapshot_hash: snapshotHash ?? '0'.repeat(64),
      asset_id: manifest.asset_id,
      action: 'deploy',
      status: 'error',
      extra: {
        stage: e instanceof PipelineStageError ? e.stage : 'unknown',
        error: e instanceof Error ? e.message : String(e),
      },
    });
    return {
      snapshot_hash: snapshotHash ?? '',
      status: 'error',
      events: e instanceof PipelineStageError
        ? [...e.events]
        : [{ type: 'error', message: e instanceof Error ? e.message : String(e) }],
    };
  }
}

export function makeDeployCommand(getCtx: () => CliContext): Command {
  const cmd = new Command('deploy')
    .description('提交设备声明并编排上线')
    .argument('<asset_id>', '设备资产号（EQ-YYYY-NNNN）')
    .option('--devices-dir <dir>', '设备声明目录', './data/devices')
    .option('--master-view <path>', '资产主数据视图路径')
    .option('--sample-base64 <b64>', '样本字节（base64）')
    .option('--stub-script <path>', 'bare 模式 stub 脚本')
    .option('--skip-route', '跳过实际出站推送（仅 audit）', false)
    .action(async (assetId: string, opts: DeployOptions) => {
      const ctx = getCtx();
      const fmt = createOutputFormatter({ format: ctx.format, stdout: ctx.stdout, stderr: ctx.stderr });
      try {
        const result = await runDeploy(assetId, opts, ctx);
        if (result.status === 'ok') {
          fmt.print({
            asset_id: assetId,
            status: 'ok',
            snapshot_hash: result.snapshot_hash,
            events_count: result.events.length,
          });
          process.exitCode = 0;
        } else {
          fmt.print({
            asset_id: assetId,
            status: 'error',
            snapshot_hash: result.snapshot_hash,
            events_count: result.events.length,
          });
          process.exitCode = 1;
        }
      } catch (e) {
        fmt.event(`deploy failed: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 2;
      } finally {
        ctx.close();
      }
    });
  return cmd;
}
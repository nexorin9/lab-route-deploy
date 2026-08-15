#!/usr/bin/env tsx
/**
 * scripts/regen-samples.ts
 *
 * 根据 data/devices/asset-master.yaml 重新生成所有脱敏样本。
 *
 * 输出文件命名：data/samples/eq<asset_id 数字部分>-<variant>.bin
 * 例：EQ-2024-0004 → eq0004-normal.bin / eq0004-truncated.bin / eq0004-checksum-error.bin
 *
 * 幂等：重复运行产出完全相同字节流（同一 seed + 同一协议生成器）。
 *
 * 参数：
 *   --master-view    asset-master.yaml 路径（默认 data/devices/asset-master.yaml）
 *   --samples-dir    输出目录（默认 data/samples）
 *   --seed           32-bit 整数种子（默认 0x12345678，与 tests/unit/fixtures.test.ts 对齐）
 *   --device-ids     仅处理指定 asset_id（逗号分隔）；不指定则处理全部
 *
 * 退出码：
 *   0  成功
 *   1  参数错误
 *   2  IO 错误
 *   3  asset-master 解析失败
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import { sampleFor } from '../src/core/protocols/fixtures/index.js';
import type { ProtocolKind } from '../src/core/manifest/schema.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const VARIANTS = ['normal', 'truncated', 'checksum-error'] as const;
type Variant = (typeof VARIANTS)[number];

interface CliArgs {
  masterView: string;
  samplesDir: string;
  seed: number;
  deviceIds: string[] | null;
}

function parseArgs(argv: string[]): CliArgs {
  const args: Partial<CliArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--master-view') args.masterView = argv[++i] ?? '';
    else if (a === '--samples-dir') args.samplesDir = argv[++i] ?? '';
    else if (a === '--seed') args.seed = Number(argv[++i]);
    else if (a === '--device-ids') {
      const list = argv[++i] ?? '';
      args.deviceIds = list
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    } else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      printHelp();
      process.exit(1);
    }
  }
  const masterView = args.masterView ?? resolve(__dirname, '../data/devices/asset-master.yaml');
  const samplesDir = args.samplesDir ?? resolve(__dirname, '../data/samples');
  const seed = args.seed ?? 0x1234_5678;
  if (!Number.isFinite(seed) || !Number.isInteger(seed) || seed < 0) {
    console.error('--seed must be a non-negative integer');
    process.exit(1);
  }
  return { masterView, samplesDir, seed, deviceIds: args.deviceIds ?? null };
}

function printHelp(): void {
  console.log(`usage: tsx scripts/regen-samples.ts [options]

options:
  --master-view <path>    asset-master.yaml 路径
  --samples-dir <path>    输出目录
  --seed <uint32>         32-bit 整数种子（默认 0x12345678）
  --device-ids <list>     仅处理指定 asset_id（逗号分隔）

examples:
  tsx scripts/regen-samples.ts
  tsx scripts/regen-samples.ts --device-ids EQ-2024-0004,EQ-2024-0005
  tsx scripts/regen-samples.ts --seed 100`);
}

interface MasterEntry {
  asset_id: string;
  protocol: ProtocolKind;
}

interface MasterView {
  version: number;
  entries: MasterEntry[];
}

function loadMasterView(path: string): MasterView {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    console.error(`failed to read ${path}: ${(err as Error).message}`);
    process.exit(2);
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    console.error(`failed to parse ${path}: ${(err as Error).message}`);
    process.exit(3);
  }
  if (!parsed || typeof parsed !== 'object' || !('entries' in parsed)) {
    console.error(`invalid asset-master.yaml structure at ${path}`);
    process.exit(3);
  }
  const v = parsed as Record<string, unknown>;
  if (typeof v.version !== 'number') {
    console.error(`master view missing numeric "version" at ${path}`);
    process.exit(3);
  }
  if (!Array.isArray(v.entries)) {
    console.error(`master view missing array "entries" at ${path}`);
    process.exit(3);
  }
  const entries: MasterEntry[] = v.entries.map((rawEntry, idx) => {
    if (!rawEntry || typeof rawEntry !== 'object') {
      console.error(`entries[${idx}] must be an object at ${path}`);
      process.exit(3);
    }
    const e = rawEntry as Record<string, unknown>;
    if (typeof e.asset_id !== 'string' || e.asset_id.length === 0) {
      console.error(`entries[${idx}].asset_id invalid at ${path}`);
      process.exit(3);
    }
    if (typeof e.protocol !== 'string') {
      console.error(`entries[${idx}].protocol invalid at ${path}`);
      process.exit(3);
    }
    return { asset_id: e.asset_id, protocol: e.protocol as ProtocolKind };
  });
  return { version: v.version, entries };
}

function generateForEntry(entry: MasterEntry, samplesDir: string, seed: number): { written: string[]; skipped: string[] } {
  const written: string[] = [];
  const skipped: string[] = [];

  const idMatch = entry.asset_id.match(/^EQ-(\d{4})-(\d{4})$/);
  if (!idMatch) {
    skipped.push(entry.asset_id);
    return { written, skipped };
  }
  const numericId = `${idMatch[2]}`; // e.g. "0004"

  for (const variant of VARIANTS) {
    const buf = sampleFor(entry.protocol, entry.asset_id, seed, variant);
    const outPath = resolve(samplesDir, `eq${numericId}-${variant}.bin`);
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, buf);
      written.push(outPath);
    } catch (err) {
      console.error(`failed to write ${outPath}: ${(err as Error).message}`);
      process.exit(2);
    }
  }
  return { written, skipped };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const master = loadMasterView(args.masterView);

  const targets = args.deviceIds
    ? master.entries.filter((e) => args.deviceIds!.includes(e.asset_id))
    : master.entries;

  if (args.deviceIds && targets.length === 0) {
    console.error(`no matching asset_id in ${args.masterView} for: ${args.deviceIds.join(', ')}`);
    process.exit(3);
  }

  let totalWritten = 0;
  let totalSkipped = 0;
  for (const entry of targets) {
    const { written, skipped } = generateForEntry(entry, args.samplesDir, args.seed);
    totalWritten += written.length;
    totalSkipped += skipped.length;
    for (const w of written) {
      console.log(`[regen-samples] ${entry.asset_id} (${entry.protocol}) -> ${w}`);
    }
    if (skipped.length > 0) {
      console.warn(`[regen-samples] skipped invalid asset_id: ${skipped.join(', ')}`);
    }
  }

  console.log(`[regen-samples] done: ${totalWritten} files written, ${totalSkipped} skipped`);
}

main();
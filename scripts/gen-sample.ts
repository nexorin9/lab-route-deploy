#!/usr/bin/env tsx
/**
 * scripts/gen-sample.ts
 *
 * 协议样本生成 CLI：
 *   tsx scripts/gen-sample.ts --protocol hl7v2-mllp --asset-id EQ-2024-0001 --seed 42 --variant normal --out data/samples/eq0001.hl7
 *
 * 参数：
 *   --protocol     hl7v2-mllp | astm-e1394 | dicom-dimse | mqtt | modbus-tcp
 *   --asset-id     EQ-YYYY-NNNN 形式
 *   --seed         32-bit 整数（默认 42）
 *   --variant      normal | truncated | checksum-error（默认 normal）
 *   --out          输出文件路径（默认 data/samples/<protocol>-<variant>.bin）
 *
 * 退出码：
 *   0  成功
 *   1  参数错误
 *   2  IO 错误
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sampleFor } from '../src/core/protocols/fixtures/index.js';
import type { ProtocolKind } from '../src/core/manifest/schema.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PROTOCOLS: ProtocolKind[] = [
  'hl7v2-mllp',
  'astm-e1394',
  'dicom-dimse',
  'mqtt',
  'modbus-tcp',
];

const VARIANTS = ['normal', 'truncated', 'checksum-error'] as const;
type Variant = (typeof VARIANTS)[number];

interface CliArgs {
  protocol: ProtocolKind;
  assetId: string;
  seed: number;
  variant: Variant;
  out: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: Partial<CliArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--protocol') args.protocol = argv[++i] as ProtocolKind;
    else if (a === '--asset-id') args.assetId = argv[++i] ?? '';
    else if (a === '--seed') args.seed = Number(argv[++i]);
    else if (a === '--variant') args.variant = argv[++i] as Variant;
    else if (a === '--out') args.out = argv[++i] ?? '';
    else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      printHelp();
      process.exit(1);
    }
  }
  if (!args.protocol || !PROTOCOLS.includes(args.protocol)) {
    console.error(`--protocol must be one of ${PROTOCOLS.join(', ')}`);
    process.exit(1);
  }
  if (!args.assetId || !/^EQ-\d{4}-\d{4}$/.test(args.assetId)) {
    console.error('--asset-id must match EQ-YYYY-NNNN');
    process.exit(1);
  }
  if (!args.variant || !VARIANTS.includes(args.variant)) {
    console.error(`--variant must be one of ${VARIANTS.join(', ')}`);
    process.exit(1);
  }
  const seed = args.seed ?? 42;
  if (!Number.isFinite(seed) || !Number.isInteger(seed) || seed < 0) {
    console.error('--seed must be a non-negative integer');
    process.exit(1);
  }
  const defaultOut = resolve(
    __dirname,
    `../data/samples/${args.protocol}-${args.variant}.bin`,
  );
  return {
    protocol: args.protocol,
    assetId: args.assetId,
    seed,
    variant: args.variant,
    out: args.out ?? defaultOut,
  };
}

function printHelp(): void {
  console.log(`usage: tsx scripts/gen-sample.ts --protocol <proto> --asset-id <id> [--seed 42] [--variant normal] [--out <path>]

protocols: ${PROTOCOLS.join(', ')}
variants:  ${VARIANTS.join(', ')}`);
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const buf = sampleFor(args.protocol, args.assetId, args.seed, args.variant);
  const outPath = resolve(args.out);
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, buf);
  } catch (err) {
    console.error(`failed to write ${outPath}: ${(err as Error).message}`);
    process.exit(2);
  }
  console.log(
    `[gen-sample] protocol=${args.protocol} asset=${args.assetId} seed=${args.seed} variant=${args.variant} -> ${outPath} (${buf.length} bytes)`,
  );
}

main();

import { z } from 'zod';

// 环境变量 schema：仅约束本项目真正用到的键。
// 缺省值遵循"安全默认"：未知/缺失按空串处理并允许 None 替代。
const numericString = z
  .string()
  .regex(/^\d+$/, 'must be a non-negative integer')
  .transform((s) => parseInt(s, 10));

const Schema = z.object({
  // HL7 v2 MLLP
  HL7_MLLP_HOST: z.string().default('127.0.0.1'),
  HL7_MLLP_PORT: numericString.default('6661'),

  // FHIR R5
  FHIR_BASE_URL: z.string().url().default('http://127.0.0.1:8080/fhir'),

  // Modbus
  MODBUS_GATEWAY_HOST: z.string().default('127.0.0.1'),
  MODBUS_GATEWAY_PORT: numericString.default('502'),

  // MQTT
  MQTT_BROKER_URL: z.string().default('mqtt://127.0.0.1:1883'),

  // ModelGateway (OpenAI-compatible)
  MODEL_BASE_URL: z.string().default(''),
  MODEL_API_KEY: z.string().default(''),
  MODEL: z.string().default('gpt-4o-mini'),
  MODEL_TIMEOUT_MS: numericString.default('15000'),

  // Buffer queue
  REDIS_URL: z.string().default(''),

  // Master view
  DEVICE_MASTER_VIEW_PATH: z.string().default('./data/devices/asset-master.yaml'),

  // Ports
  DASHBOARD_PORT: numericString.default('8780'),
  API_PORT: numericString.default('8781'),

  // Auth
  API_TOKEN: z.string().default(''),
  API_TOKENS: z.string().default(''),

  // Heartbeat
  HEARTBEAT_INTERVAL_MS: numericString.default('10000'),
  DEGRADED_THRESHOLD_MS: numericString.default('30000'),
  OFFLINE_THRESHOLD_MS: numericString.default('120000'),

  // Outbound retry
  BUFFER_QUEUE_MAX_ATTEMPTS: numericString.default('5'),
  BUFFER_QUEUE_BASE_DELAY_MS: numericString.default('1000'),
  BUFFER_QUEUE_MAX_DELAY_MS: numericString.default('300000'),

  // Edge runtime mode: docker | bare
  EDGE_RUNTIME_MODE: z.enum(['docker', 'bare']).default('bare'),

  // Node env
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
});

export type EnvConfig = z.infer<typeof Schema>;

let cached: EnvConfig | null = null;

/**
 * 加载并校验环境变量。
 * 在测试环境下使用 stubEnv() 注入覆盖，避免污染 process.env。
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): EnvConfig {
  // dotenv 是可选依赖；若未安装，process.env 直接使用。
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const dotenv = (require('dotenv') as { config: () => void }).config;
    dotenv();
  } catch {
    // ignore
  }
  const parsed = Schema.safeParse({ ...source, ...(process.env ?? {}) });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`env validation failed — ${issues}`);
  }
  cached = parsed.data;
  return parsed.data;
}

export function getEnv(): EnvConfig {
  if (!cached) cached = loadEnv();
  return cached;
}

/** 测试用：直接覆盖缓存；不修改 process.env。 */
export function stubEnv(partial: Partial<EnvConfig>): EnvConfig {
  cached = { ...getEnv(), ...partial };
  return cached;
}

/** 测试用：清除缓存。 */
export function resetEnvCache(): void {
  cached = null;
}
import { describe, it, expect, beforeEach } from 'vitest';
import { loadEnv, getEnv, stubEnv, resetEnvCache } from '../../src/config/env.js';

describe('config/env', () => {
  beforeEach(() => {
    resetEnvCache();
  });

  it('parses defaults when env is empty', () => {
    const env = loadEnv({});
    expect(env.HL7_MLLP_HOST).toBe('127.0.0.1');
    expect(env.HL7_MLLP_PORT).toBe(6661);
    expect(env.MODEL).toBe('gpt-4o-mini');
    expect(env.EDGE_RUNTIME_MODE).toBe('bare');
    expect(env.HEARTBEAT_INTERVAL_MS).toBe(10000);
  });

  it('overrides values via stubEnv', () => {
    stubEnv({ API_PORT: 9999, EDGE_RUNTIME_MODE: 'docker' });
    const env = getEnv();
    expect(env.API_PORT).toBe(9999);
    expect(env.EDGE_RUNTIME_MODE).toBe('docker');
  });

  it('rejects invalid numeric values', () => {
    expect(() => loadEnv({ HL7_MLLP_PORT: 'abc' })).toThrow(/env validation failed/);
  });

  it('rejects invalid edge runtime mode', () => {
    expect(() => loadEnv({ EDGE_RUNTIME_MODE: 'k8s' })).toThrow(/env validation failed/);
  });
});
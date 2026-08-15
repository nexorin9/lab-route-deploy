import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // bench 文件由 `vitest bench` 命令单独执行（不在 run 模式跑）
    exclude: ['tests/**/golden/**', 'tests/bench/**', 'node_modules', 'dist'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'json-summary'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts', 'src/**/types.ts'],
    },
    testTimeout: 20_000,
    hookTimeout: 20_000,
    pool: 'forks',
  },
  // T17：vitest bench 模式包含 tests/bench/*.bench.ts
  bench: {
    include: ['tests/bench/**/*.bench.ts'],
    // bench 输出：报告每个基准的 ops/sec + 平均耗时
    reporters: ['default'],
  },
});
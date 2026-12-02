/**
 * Vitest configuration for pure unit tests.
 *
 * This config runs tests without the Cloudflare Workers pool,
 * allowing tests to run without Cloudflare authentication.
 * Use this for testing pure functions that don't require
 * actual Worker runtime features.
 *
 * Usage: npm run test:unit
 */
import { defineConfig } from 'vitest/config';
import { readQueueConsumers } from './test/support/queueConsumers.mts';

export default defineConfig({
  test: {
    testTimeout: 30000,
    clearMocks: true,
    provide: { queueConsumers: readQueueConsumers(), usageBench: process.env.USAGE_BENCH === '1' },
    // Use default Node.js pool instead of Cloudflare Workers pool
    // Writes the hosted benchmark SQL when USAGE_BENCH_SQL_DIR is set; a no-op otherwise
    globalSetup: ['./test/support/writeUsageBenchmarkSql.mts'],
    pool: 'threads',
    include: ['test/**/*.test.ts'],
    // Exclude integration tests that require the Workers pool
    exclude: [
      'test/**/*.integration.test.ts',
      'test/**/*.spec.ts',
      'test/index.spec.ts',
    ],
    globals: true,
  },
});

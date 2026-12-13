/**
 * POST /admin/dlq/acknowledge at its 100-ID cap, through the Worker's fetch
 * against real D1.
 */

import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../../src/index';
import { DLQ_ACKNOWLEDGE_MAX_IDS } from '../../src/schemas/request';
import type { Env } from '../../src/types';

const API_KEY = 'dlq-acknowledge-key';
const ADMIN_SECRET = 'dlq-acknowledge-secret';

async function resetDatabase(): Promise<void> {
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM dlq_messages'),
    env.DB.prepare('DELETE FROM rate_limits'),
  ]);
}

async function seedPendingEntries(count: number): Promise<readonly number[]> {
  const results = await env.DB.batch<{ readonly id: number }>(Array.from({ length: count }, (_, index) => env.DB.prepare(
    `INSERT INTO dlq_messages (message_id, beer_id, failed_at, source_queue, raw_message, status)
     VALUES (?, ?, 0, 'beer-enrichment', '{}', 'pending') RETURNING id`
  ).bind(`msg-${index}`, `beer-${index}`)));
  return results.flatMap((result) => result.results.map(({ id }) => id));
}

async function pendingCount(): Promise<number | null> {
  return env.DB.prepare("SELECT COUNT(*) AS n FROM dlq_messages WHERE status = 'pending'").first<number>('n');
}

async function acknowledge(ids: readonly number[]) {
  const workerEnv: Env = { ...env, API_KEY, ADMIN_SECRET };
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request('https://api.ufobeer.app/admin/dlq/acknowledge', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.40',
      'X-API-Key': API_KEY,
      'X-Admin-Secret': ADMIN_SECRET,
    },
    body: JSON.stringify({ ids }),
  }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return { response, json: await response.json() as Record<string, unknown> };
}

describe('DLQ acknowledge at the ID cap (real D1, full route)', () => {
  it('acknowledges every entry when given the maximum number of IDs', async () => {
    await resetDatabase();
    const ids = await seedPendingEntries(DLQ_ACKNOWLEDGE_MAX_IDS);

    const { response, json } = await acknowledge(ids);

    expect(response.status).toBe(200);
    expect(json['data']).toEqual({
      acknowledged_count: DLQ_ACKNOWLEDGE_MAX_IDS,
      requested_count: DLQ_ACKNOWLEDGE_MAX_IDS,
      failed_count: 0,
    });
    expect(await pendingCount()).toBe(0);
  });

  it('counts IDs that were not pending as failed across chunks', async () => {
    await resetDatabase();
    const ids = await seedPendingEntries(DLQ_ACKNOWLEDGE_MAX_IDS);
    await acknowledge(ids.slice(0, 10));

    const { json } = await acknowledge(ids);

    expect(json['data']).toEqual({
      acknowledged_count: DLQ_ACKNOWLEDGE_MAX_IDS - 10,
      requested_count: DLQ_ACKNOWLEDGE_MAX_IDS,
      failed_count: 10,
    });
  });
});

/**
 * POST /admin/cleanup/trigger cooldown, through the Worker's fetch against
 * real D1: one run per cooldown window even when requests race, and a 429
 * carries a Retry-After header.
 */

import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import { CLEANUP_TRIGGER_CONSTANTS } from '../../src/types';
import type { CleanupMessage, Env } from '../../src/types';

const API_KEY = 'cleanup-cooldown-key';
const ADMIN_SECRET = 'cleanup-cooldown-secret';
const COOLDOWN_SECONDS = CLEANUP_TRIGGER_CONSTANTS.COOLDOWN_MS / 1000;

type SendBatch = Queue<CleanupMessage>['sendBatch'];

const SENT: QueueSendBatchResponse = { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };

async function resetDatabase(): Promise<void> {
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM enriched_beers'),
    env.DB.prepare('DELETE FROM system_state'),
    env.DB.prepare('DELETE FROM rate_limits'),
  ]);
}

async function seedUncleanedBeers(ids: readonly string[]): Promise<void> {
  await env.DB.batch(ids.map((id) => env.DB.prepare(
    `INSERT INTO enriched_beers (id, brew_name, brewer, brew_description_original)
     VALUES (?, 'Valley Lager', 'Valley Brewing', 'A crisp lager')`
  ).bind(id)));
}

function buildWorker() {
  const sendBatch = vi.fn<SendBatch>(async () => SENT);
  const workerEnv: Env = {
    ...env,
    API_KEY,
    ADMIN_SECRET,
    CLEANUP_QUEUE: { ...env.CLEANUP_QUEUE, sendBatch },
  };
  return { sendBatch, workerEnv };
}

async function trigger(workerEnv: Env, body: object): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request('https://api.ufobeer.app/admin/cleanup/trigger', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.50',
      'X-API-Key': API_KEY,
      'X-Admin-Secret': ADMIN_SECRET,
    },
    body: JSON.stringify(body),
  }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const isRetryAfterWithinCooldown = (response: Response): boolean => {
  const seconds = Number(response.headers.get('Retry-After'));
  return Number.isInteger(seconds) && seconds > 0 && seconds <= COOLDOWN_SECONDS;
};

describe('cleanup trigger cooldown (real D1, full route)', () => {
  it('lets only one of two concurrent triggers run', async () => {
    await resetDatabase();
    await seedUncleanedBeers(['a', 'b']);
    const { sendBatch, workerEnv } = buildWorker();

    const responses = await Promise.all([
      trigger(workerEnv, { mode: 'missing' }),
      trigger(workerEnv, { mode: 'missing' }),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 429]);
    expect(sendBatch).toHaveBeenCalledTimes(1);
  });

  it('sends Retry-After with the seconds left in the cooldown on a 429', async () => {
    await resetDatabase();
    await seedUncleanedBeers(['a']);
    const { workerEnv } = buildWorker();
    await trigger(workerEnv, { mode: 'missing' });

    const refused = await trigger(workerEnv, { mode: 'missing' });

    expect(refused.status).toBe(429);
    expect(isRetryAfterWithinCooldown(refused)).toBe(true);
  });

  it('does not start the cooldown when a run finds nothing to clean', async () => {
    await resetDatabase();
    const { workerEnv } = buildWorker();
    await trigger(workerEnv, { mode: 'missing' });
    await seedUncleanedBeers(['a']);

    const next = await trigger(workerEnv, { mode: 'missing' });

    expect(next.status).toBe(200);
  });

  it('does not start the cooldown for an unconfirmed mode all preview', async () => {
    await resetDatabase();
    await seedUncleanedBeers(['a']);
    const { workerEnv } = buildWorker();
    await trigger(workerEnv, { mode: 'all' });

    const confirmed = await trigger(workerEnv, { mode: 'missing' });

    expect(confirmed.status).toBe(200);
  });
});

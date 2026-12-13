/**
 * POST /admin/enrich/trigger with dry_run: true, through the Worker's fetch
 * against real D1: a dry run reports what it would queue and changes nothing.
 */

import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import type { EnrichmentMessage, Env } from '../../src/types';

const API_KEY = 'enrich-dry-run-key';
const ADMIN_SECRET = 'enrich-dry-run-secret';
const DAY_MS = 24 * 60 * 60 * 1000;

type SendBatch = Queue<EnrichmentMessage>['sendBatch'];

const SENT: QueueSendBatchResponse = { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };

type SeedBeer = {
  readonly id: string;
  readonly brewName: string;
  readonly brewer: string;
  readonly status: string;
  readonly updatedAt: number;
  readonly lastSeenAt: number;
};

const pendingBeer = (id: string): SeedBeer => ({
  id,
  brewName: `Valley Lager ${id}`,
  brewer: 'Valley Brewing',
  status: 'pending',
  updatedAt: Date.now(),
  lastSeenAt: Date.now(),
});

const retryableMiss = (id: string): SeedBeer => ({
  ...pendingBeer(id),
  status: 'not_found',
  updatedAt: Date.now() - 2 * DAY_MS,
});

const blocklistedFlight = (id: string): SeedBeer => ({
  ...pendingBeer(id),
  brewName: 'Texas Flight',
});

async function resetDatabase(): Promise<void> {
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM enriched_beers'),
    env.DB.prepare('DELETE FROM enrichment_limits'),
    env.DB.prepare('DELETE FROM dlq_messages'),
    env.DB.prepare('DELETE FROM rate_limits'),
    env.DB.prepare('DELETE FROM audit_log'),
  ]);
}

async function seed(beers: readonly SeedBeer[]): Promise<void> {
  await env.DB.batch(beers.map((beer) => env.DB.prepare(
    `INSERT INTO enriched_beers (id, brew_name, brewer, description_hash, enrichment_status, updated_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(beer.id, beer.brewName, beer.brewer, `hash-${beer.id}`, beer.status, beer.updatedAt, beer.lastSeenAt)));
}

async function beerRows() {
  const { results } = await env.DB.prepare(
    'SELECT id, enrichment_status, updated_at FROM enriched_beers ORDER BY id'
  ).all();
  return results;
}

async function trigger(body: object) {
  const sendBatch = vi.fn<SendBatch>(async () => SENT);
  const workerEnv: Env = {
    ...env,
    API_KEY,
    ADMIN_SECRET,
    ENRICHMENT_ENABLED: 'true',
    DAILY_ENRICHMENT_LIMIT: '500',
    MONTHLY_ENRICHMENT_LIMIT: '2000',
    ENRICHMENT_QUEUE: { ...env.ENRICHMENT_QUEUE, sendBatch },
  };
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request('https://api.ufobeer.app/admin/enrich/trigger', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '203.0.113.30',
      'X-API-Key': API_KEY,
      'X-Admin-Secret': ADMIN_SECRET,
    },
    body: JSON.stringify(body),
  }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  const sent = sendBatch.mock.calls.flatMap(([messages]) => [...messages]);
  return { response, json: await response.json() as Record<string, unknown>, sent };
}

describe('enrichment trigger dry run (real D1, full route)', () => {
  it('queues nothing and changes no beer row', async () => {
    await resetDatabase();
    await seed([pendingBeer('a'), pendingBeer('b'), retryableMiss('c'), blocklistedFlight('d')]);
    const before = await beerRows();

    const { response, sent } = await trigger({ dry_run: true });

    expect(response.status).toBe(200);
    expect(sent).toEqual([]);
    expect(await beerRows()).toEqual(before);
  });

  it('reports how many beers it would queue', async () => {
    await resetDatabase();
    await seed([pendingBeer('a'), pendingBeer('b'), retryableMiss('c'), blocklistedFlight('d')]);

    const { json } = await trigger({ dry_run: true });

    expect(json['data']).toMatchObject({ beers_queued: 3, dry_run: true });
  });

  it('reports no eligible beers when only blocklisted beers are pending', async () => {
    await resetDatabase();
    await seed([blocklistedFlight('d')]);

    const { json, sent } = await trigger({ dry_run: true });

    expect(sent).toEqual([]);
    expect(json['data']).toMatchObject({ beers_queued: 0, skip_reason: 'no_eligible_beers', dry_run: true });
    expect(await beerRows()).toEqual([expect.objectContaining({ id: 'd', enrichment_status: 'pending' })]);
  });

  it('still queues and says so when dry_run is not set', async () => {
    await resetDatabase();
    await seed([pendingBeer('a')]);

    const { json, sent } = await trigger({});

    expect(sent).toHaveLength(1);
    expect(json['data']).toMatchObject({ beers_queued: 1, dry_run: false });
  });

  it('records a dry run in the admin audit log as attempted, not success', async () => {
    await resetDatabase();
    await seed([pendingBeer('a')]);

    await trigger({ dry_run: true });

    const entry = await env.DB.prepare("SELECT error FROM audit_log WHERE path = 'enrich_trigger'").first<{ error: string }>();
    expect(JSON.parse(entry?.error ?? '{}')).toMatchObject({ outcome: 'attempted', dry_run: true, beers_queued: 1 });
  });
});

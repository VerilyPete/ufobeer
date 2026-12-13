/**
 * Primary queue payloads are validated at the Worker's queue entry point: a
 * malformed message is logged and acknowledged on its own, and valid
 * messages in the same batch are processed as usual (real D1).
 */

import { applyD1Migrations, createExecutionContext, createMessageBatch, env, getQueueResult } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import type { CleanupMessage, EnrichmentMessage, Env } from '../../src/types';

const MALFORMED_BODIES: readonly unknown[] = [
  null,
  'not an object',
  { beerId: 42, beerName: 'Valley Lager', brewer: 'Valley Brewing', descriptionHash: null },
  { beerId: 'beer-x' },
];

async function resetDatabase(): Promise<void> {
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM enriched_beers'),
    env.DB.prepare('DELETE FROM enrichment_limits'),
  ]);
}

const message = (id: string, body: unknown) => ({ id, timestamp: 0, attempts: 1, body });

const malformedMessages = () => MALFORMED_BODIES.map((body, index) => message(`bad-${index}`, body));

const validCleanup = (id: string): CleanupMessage => ({
  beerId: id,
  beerName: 'Valley Lager',
  brewer: 'Valley Brewing',
  brewDescription: 'A pleasent lager',
  descriptionHash: `hash-${id}`,
});

const validEnrichment = (id: string): EnrichmentMessage => ({
  beerId: id,
  beerName: 'Valley Lager',
  brewer: 'Valley Brewing',
  descriptionHash: `hash-${id}`,
});

async function seedBeer(id: string, status: string, brewer: string | null = 'Valley Brewing'): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO enriched_beers (id, brew_name, brewer, brew_description_original, description_hash, enrichment_status)
     VALUES (?, 'Valley Lager', ?, 'A pleasent lager', ?, ?)`
  ).bind(id, brewer, `hash-${id}`, status).run();
}

const stubPerplexityAbv = (abv: string) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://api.perplexity.ai/')) throw new Error(`Unexpected outbound request: ${url}`);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: abv } }] });
  });

const beerRow = (id: string) =>
  env.DB.prepare('SELECT abv, enrichment_status, enrichment_source FROM enriched_beers WHERE id = ?').bind(id).first();

async function deliver(queue: string, messages: readonly ReturnType<typeof message>[]) {
  const workerEnv: Env = {
    ...env,
    ENRICHMENT_ENABLED: 'true',
    PERPLEXITY_API_KEY: 'test-perplexity-key',
    DAILY_ENRICHMENT_LIMIT: '500',
    MONTHLY_ENRICHMENT_LIMIT: '2000',
  };
  const batch = createMessageBatch<unknown>(queue, [...messages]);
  const ctx = createExecutionContext();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await worker.queue(batch, workerEnv, ctx);
    const result = await getQueueResult(batch, ctx);
    const logged = errors.mock.calls.map(([first]) => String(first));
    return { result, logged };
  } finally {
    errors.mockRestore();
  }
}

const invalidMessageLogs = (logged: readonly string[]) =>
  logged.filter((line) => line.includes('queue.invalid_message'));

describe('malformed primary queue payloads (real D1)', () => {
  it('acks malformed cleanup messages and still cleans a valid message in the same batch', async () => {
    await resetDatabase();
    await seedBeer('beer-1', 'pending');

    const { result, logged } = await deliver('description-cleanup', [...malformedMessages(), message('good', validCleanup('beer-1'))]);

    expect(result.retryMessages).toEqual([]);
    expect(result.retryBatch.retry).toBe(false);
    expect([...result.explicitAcks].sort()).toEqual(['bad-0', 'bad-1', 'bad-2', 'bad-3', 'good']);
    expect(invalidMessageLogs(logged)).toHaveLength(MALFORMED_BODIES.length);
    expect(await env.DB.prepare('SELECT brew_description_cleaned FROM enriched_beers WHERE id = ?').bind('beer-1').first())
      .toEqual({ brew_description_cleaned: 'A pleasant lager' });
  });

  it('acks malformed enrichment messages and still handles a valid message in the same batch', async () => {
    await resetDatabase();
    await seedBeer('beer-2', 'pending');
    stubPerplexityAbv('6.5');

    const { result, logged } = await deliver('beer-enrichment', [...malformedMessages(), message('good', validEnrichment('beer-2'))]);

    expect(result.retryMessages).toEqual([]);
    expect(result.retryBatch.retry).toBe(false);
    expect([...result.explicitAcks].sort()).toEqual(['bad-0', 'bad-1', 'bad-2', 'bad-3', 'good']);
    expect(invalidMessageLogs(logged)).toHaveLength(MALFORMED_BODIES.length);
    expect(await beerRow('beer-2')).toEqual({ abv: 6.5, enrichment_status: 'enriched', enrichment_source: 'perplexity' });
  });

  it('treats an enrichment message without a descriptionHash as having none', async () => {
    await resetDatabase();
    await seedBeer('beer-3', 'pending');
    stubPerplexityAbv('5.0');
    const { descriptionHash: _omitted, ...withoutHash } = validEnrichment('beer-3');

    const { result, logged } = await deliver('beer-enrichment', [message('legacy', withoutHash)]);

    expect(result.explicitAcks).toEqual(['legacy']);
    expect(invalidMessageLogs(logged)).toEqual([]);
  });
});

describe('enrichment messages from real producers (real D1)', () => {
  it('enriches a beer with no brewer when the message carries brewer null', async () => {
    await resetDatabase();
    await seedBeer('beer-null', 'pending', null);
    stubPerplexityAbv('4.8');

    const { result, logged } = await deliver('beer-enrichment', [message('null-brewer', { ...validEnrichment('beer-null'), brewer: null })]);

    expect(invalidMessageLogs(logged)).toEqual([]);
    expect(result.explicitAcks).toEqual(['null-brewer']);
    expect(await beerRow('beer-null')).toEqual({ abv: 4.8, enrichment_status: 'enriched', enrichment_source: 'perplexity' });
  });

  it.each([
    ['a missing brewer', (() => { const { brewer: _brewer, ...rest } = validEnrichment('beer-bad'); return rest; })()],
    ['a numeric brewer', { ...validEnrichment('beer-bad'), brewer: 7 }],
  ])('still rejects %s', async (_label, body) => {
    await resetDatabase();
    await seedBeer('beer-bad', 'pending');

    const { result, logged } = await deliver('beer-enrichment', [message('bad', body)]);

    expect(invalidMessageLogs(logged)).toHaveLength(1);
    expect(result.explicitAcks).toEqual(['bad']);
    expect(await beerRow('beer-bad')).toMatchObject({ enrichment_status: 'pending' });
  });
});

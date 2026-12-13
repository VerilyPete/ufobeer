import { applyD1Migrations, env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleEnrichmentBatch } from '../../src/queue/enrichment';
import { getToday } from '../../src/utils/date';
import type { EnrichmentMessage, Env } from '../../src/types';

const BEER = { id: '22212289', name: '(512) 18th Anniversary', brewer: '(512) Brewing Co.', hash: 'hash-anniversary' } as const;

function stubPerplexityRedirect(status: number) {
  const calls = { perplexity: 0, other: [] as string[] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://api.perplexity.ai/')) {
      calls.other.push(url);
      throw new Error(`Unexpected outbound request: ${url}`);
    }
    calls.perplexity++;
    return new Response(null, { status, headers: { Location: 'https://elsewhere.example/v1/chat/completions' } });
  });
  return calls;
}

function workerEnv(): Env {
  return {
    ...env,
    PERPLEXITY_API_KEY: 'test-perplexity-key',
    EXA_API_KEY: 'test-exa-key',
    ABV_FALLBACK_ENABLED: 'true',
    EXA_DAILY_LIMIT: '50',
    ENRICHMENT_ENABLED: 'true',
    DAILY_ENRICHMENT_LIMIT: '500',
    MONTHLY_ENRICHMENT_LIMIT: '2000',
    ANALYTICS: { writeDataPoint: vi.fn() },
  } as Env;
}

function message() {
  const body: EnrichmentMessage = {
    beerId: BEER.id,
    beerName: BEER.name,
    brewer: BEER.brewer,
    descriptionHash: BEER.hash,
  };
  return { body, ack: vi.fn(), retry: vi.fn() };
}

async function deliver(msg: ReturnType<typeof message>) {
  await handleEnrichmentBatch({ messages: [msg] } as unknown as MessageBatch<EnrichmentMessage>, workerEnv());
}

async function quotaReservationsToday(): Promise<number> {
  const count = await env.DB.prepare('SELECT request_count FROM enrichment_limits WHERE date = ?')
    .bind(getToday()).first<number>('request_count');
  return count ?? 0;
}

async function exaSlotsToday(): Promise<number> {
  const count = await env.DB.prepare('SELECT request_count FROM abv_fallback_limits WHERE date = ?')
    .bind(getToday()).first<number>('request_count');
  return count ?? 0;
}

async function row() {
  return env.DB.prepare('SELECT abv, enrichment_status FROM enriched_beers WHERE id = ?').bind(BEER.id).first();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 10, 11, 12, 0, 30));
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  for (const table of ['enriched_beers', 'abv_fallback_limits', 'enrichment_limits']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.prepare(
    `INSERT INTO enriched_beers (id, brew_name, brewer, description_hash, enrichment_status, abv, updated_at, last_seen_at)
     VALUES (?, ?, ?, ?, 'pending', NULL, 0, ?)`
  ).bind(BEER.id, BEER.name, BEER.brewer, BEER.hash, Date.now()).run();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a Perplexity redirect in the enrichment consumer', () => {
  it.each([301, 302, 307, 308])('acknowledges a %i without retrying, keeping the beer pending', async (status) => {
    const calls = stubPerplexityRedirect(status);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const msg = message();

    await deliver(msg);

    expect(calls.perplexity).toBe(1);
    expect(msg.ack).toHaveBeenCalledOnce();
    expect(msg.retry).not.toHaveBeenCalled();
    expect(await quotaReservationsToday()).toBe(1);
    expect(await row()).toEqual({ abv: null, enrichment_status: 'pending' });
    expect(calls.other).toEqual([]);
    expect(await exaSlotsToday()).toBe(0);
  });

  it('logs a distinct event naming the status', async () => {
    stubPerplexityRedirect(302);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    await deliver(message());

    expect(errorLog).toHaveBeenCalledWith(
      JSON.stringify({ event: 'perplexity.redirect', beerId: BEER.id, status: 302 }),
    );
  });
});

/**
 * Every response leaving src/index.ts carries the shared security headers
 * and an explicit Cache-Control, against real D1 and real auth. Hashed
 * GET /beers 200 and 304 keep `private, max-age=300`; everything else is
 * `no-store`.
 */
import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
const API_KEY = 'security-headers-test-key';
const ADMIN_SECRET = 'security-headers-admin-secret';
const ORIGIN = 'https://flying-saucer.golden-taproom.test';
const STORE_ID = '13879';
const BASE = 'https://api.ufobeer.test';

const testEnv: Env = { ...env, API_KEY, ADMIN_SECRET, FLYING_SAUCER_API_BASE: ORIGIN };

const cachedBeers = [
  { id: 'beer-1', brew_name: 'Pecan Porter', brewer: '(512) Brewing Co.', enriched_abv: 6.8, enrichment_confidence: 0.7, enrichment_source: 'perplexity', is_description_cleaned: false },
];

async function seedCache(contentHash: string | null): Promise<void> {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO store_taplist_cache (store_id, response_json, cached_at, content_hash, enrichment_hash)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(STORE_ID, JSON.stringify(cachedBeers), Date.now(), contentHash, contentHash === null ? null : 'enrichment-hash').run();
}

function stubUpstreamDown(): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error: 'unavailable' }, { status: 503 }));
}

async function invoke(request: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

type RequestOptions = {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly admin?: boolean;
};

function apiRequest(path: string, options: RequestOptions = {}): Request {
  return new IncomingRequest(`${BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'X-API-Key': API_KEY,
      'Content-Type': 'application/json',
      ...(options.admin ? { 'X-Admin-Secret': ADMIN_SECRET } : {}),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

function securityHeaders(response: Response): Record<string, string | null> {
  return {
    'X-Content-Type-Options': response.headers.get('X-Content-Type-Options'),
    'Referrer-Policy': response.headers.get('Referrer-Policy'),
    'Cache-Control': response.headers.get('Cache-Control'),
  };
}

const NO_STORE = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
const PRIVATE_CACHE = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'private, max-age=300' };

const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation(() => {}));
  try {
    return await run();
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
};

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  for (const table of ['store_taplist_cache', 'rate_limits', 'audit_log', 'system_state']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Case = {
  readonly name: string;
  readonly status: number;
  readonly request: () => Request;
  readonly setup?: () => Promise<void>;
};

const noStoreCases: readonly Case[] = [
  { name: 'GET /beers unhashed cache hit', status: 200, setup: () => seedCache(null), request: () => apiRequest(`/beers?sid=${STORE_ID}`) },
  { name: 'GET /beers upstream failure with no cache', status: 502, setup: async () => stubUpstreamDown(), request: () => apiRequest(`/beers?sid=${STORE_ID}`) },
  { name: 'POST /beers/batch', status: 200, request: () => apiRequest('/beers/batch', { method: 'POST', body: JSON.stringify({ ids: ['beer-1'] }) }) },
  { name: 'POST /beers/batch with an invalid body', status: 400, request: () => apiRequest('/beers/batch', { method: 'POST', body: JSON.stringify({ ids: 'nope' }) }) },
  { name: 'POST /beers/sync with an invalid body', status: 400, request: () => apiRequest('/beers/sync', { method: 'POST', body: JSON.stringify({ beers: 'nope' }) }) },
  { name: 'GET /admin/dlq', status: 200, request: () => apiRequest('/admin/dlq', { admin: true }) },
  { name: 'GET /admin/dlq/stats', status: 200, request: () => apiRequest('/admin/dlq/stats', { admin: true }) },
  { name: 'POST /admin/dlq/replay with an invalid body', status: 400, request: () => apiRequest('/admin/dlq/replay', { method: 'POST', admin: true, body: JSON.stringify({ ids: 'nope' }) }) },
  { name: 'POST /admin/dlq/acknowledge with an invalid body', status: 400, request: () => apiRequest('/admin/dlq/acknowledge', { method: 'POST', admin: true, body: JSON.stringify({ ids: 'nope' }) }) },
  { name: 'POST /admin/enrich/trigger with an invalid body', status: 400, request: () => apiRequest('/admin/enrich/trigger', { method: 'POST', admin: true, body: JSON.stringify({ limit: 'nope' }) }) },
  { name: 'POST /admin/cleanup/trigger with an invalid body', status: 400, request: () => apiRequest('/admin/cleanup/trigger', { method: 'POST', admin: true, body: JSON.stringify({ mode: 'nope' }) }) },
  { name: 'GET /beers without sid', status: 400, request: () => apiRequest('/beers') },
];

describe('security and cache headers on every route', () => {
  it.each(noStoreCases)('$name ($status) is nosniff, no-referrer and no-store', async ({ status, request, setup }) => {
    await setup?.();

    const response = await quietly(() => invoke(request()));

    expect(response.status).toBe(status);
    expect(securityHeaders(response)).toEqual(NO_STORE);
  });

  it('keeps private, max-age=300 on a hashed GET /beers 200 and adds the security headers', async () => {
    await seedCache('content-hash');

    const response = await invoke(apiRequest(`/beers?sid=${STORE_ID}`));

    expect(response.status).toBe(200);
    expect(securityHeaders(response)).toEqual(PRIVATE_CACHE);
  });

  it('keeps private, max-age=300 on a hashed GET /beers 304 and adds the security headers', async () => {
    await seedCache('content-hash');
    const first = await invoke(apiRequest(`/beers?sid=${STORE_ID}`));
    const etag = first.headers.get('ETag') ?? '';

    const response = await invoke(apiRequest(`/beers?sid=${STORE_ID}`, { headers: { 'If-None-Match': etag } }));

    expect(response.status).toBe(304);
    expect(securityHeaders(response)).toEqual(PRIVATE_CACHE);
  });

  it('leaves the response body unchanged', async () => {
    const response = await invoke(apiRequest('/admin/dlq/stats', { admin: true }));

    const body = await response.json<{ success: boolean }>();
    expect(body.success).toBe(true);
  });
});

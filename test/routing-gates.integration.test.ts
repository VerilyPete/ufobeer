/**
 * Routing gates through src/index.ts against real D1 and real auth:
 * GET /beers?fresh=true checks the API key before the admin secret and
 * records every admin decision, and a known path with the wrong method is
 * a 405 that spends no post-auth rate-limit bucket.
 */
import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';

const API_KEY = 'routing-gates-test-key';
const ADMIN_SECRET = 'routing-gates-admin-secret';
const CLIENT_IP = '203.0.113.40';

const testEnv: Env = { ...env, API_KEY, ADMIN_SECRET, FLYING_SAUCER_API_BASE: 'https://flying-saucer.golden-taproom.test' };

type RequestOptions = {
  readonly method?: string;
  readonly headers?: Record<string, string>;
};

async function invoke(path: string, { method = 'GET', headers = {} }: RequestOptions = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://api.ufobeer.app${path}`, {
    method,
    headers: { 'CF-Connecting-IP': CLIENT_IP, ...headers },
  }), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

type AdminAuditRow = { readonly path: string; readonly status_code: number; readonly error: string };

async function adminAuditRows(): Promise<readonly AdminAuditRow[]> {
  return (await env.DB.prepare("SELECT path, status_code, error FROM audit_log WHERE method = 'ADMIN' ORDER BY id")
    .all<AdminAuditRow>()).results;
}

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
  for (const table of ['audit_log', 'rate_limits', 'store_taplist_cache']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /beers?fresh=true', () => {
  const FRESH_PATH = '/beers?sid=13879&fresh=true';

  it.each([
    ['no credentials at all', {}],
    ['only the admin secret', { 'X-Admin-Secret': ADMIN_SECRET }],
  ])('answers 401 with %s, before looking at admin credentials', async (_label, headers) => {
    const response = await invoke(FRESH_PATH, { headers });

    expect(response.status).toBe(401);
    expect(await adminAuditRows()).toEqual([]);
  });

  it('answers 403 to a plain app key and records the denial in the admin audit log', async () => {
    const response = await invoke(FRESH_PATH, { headers: { 'X-API-Key': API_KEY } });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'fresh=true requires admin credentials' });
    const rows = await adminAuditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ path: 'beers_fresh_denied', status_code: 403 });
    expect(JSON.parse(rows[0]?.error ?? '{}')).toMatchObject({ outcome: 'denied' });
  });

  it('records an admin-authorized fresh refetch with the status it returned', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error: 'unavailable' }, { status: 503 }));

    const response = await quietly(() => invoke(FRESH_PATH, { headers: { 'X-API-Key': API_KEY, 'X-Admin-Secret': ADMIN_SECRET } }));

    expect(response.status).toBe(502);
    const rows = await adminAuditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ path: 'beers_fresh', status_code: 502 });
    expect(JSON.parse(rows[0]?.error ?? '{}')).toMatchObject({ outcome: 'failed' });
  });
});

async function rateLimitKeys(): Promise<readonly string[]> {
  return (await env.DB.prepare('SELECT client_identifier FROM rate_limits ORDER BY client_identifier')
    .all<{ client_identifier: string }>()).results.map((row) => row.client_identifier);
}

describe('a known path with the wrong method', () => {
  it.each([
    ['PUT', '/beers?sid=13879', 'GET'],
    ['POST', '/beers?sid=13879', 'GET'],
    ['GET', '/beers/batch', 'POST'],
    ['GET', '/beers/sync', 'POST'],
    ['GET', '/usage', 'POST'],
    ['PUT', '/usage', 'POST'],
    ['POST', '/reports/usage', 'GET'],
  ])('answers %s %s with 405 Allow: %s and spends only the pre-auth bucket', async (method, path, allow) => {
    const response = await invoke(path, { method, headers: { 'X-API-Key': API_KEY } });

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe(allow);
    expect(await response.json()).toMatchObject({ error: 'Method Not Allowed' });
    expect(await rateLimitKeys()).toEqual([`preauth:${CLIENT_IP}`]);
  });

  it.each([
    ['GET', '/admin/dlq/replay', 'POST'],
    ['GET', '/admin/dlq/acknowledge', 'POST'],
    ['GET', '/admin/enrich/trigger', 'POST'],
    ['GET', '/admin/cleanup/trigger', 'POST'],
    ['POST', '/admin/dlq', 'GET'],
    ['POST', '/admin/dlq/stats', 'GET'],
  ])('answers an admin %s %s with 405 Allow: %s once the admin secret is valid', async (method, path, allow) => {
    const response = await invoke(path, { method, headers: { 'X-API-Key': API_KEY, 'X-Admin-Secret': ADMIN_SECRET } });

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe(allow);
  });

  it('still answers 403 to a wrong-method admin request without the admin secret', async () => {
    const response = await quietly(() => invoke('/admin/dlq/replay', { headers: { 'X-API-Key': API_KEY } }));

    expect(response.status).toBe(403);
  });

  it('still answers 401 to a wrong-method request without an API key', async () => {
    const response = await invoke('/usage');

    expect(response.status).toBe(401);
  });

  it('still answers 404 to an unknown path', async () => {
    const response = await invoke('/no-such-route', { headers: { 'X-API-Key': API_KEY } });

    expect(response.status).toBe(404);
  });
});

describe('GET /beers?fresh=true after admin authorization', () => {
  const ADMIN_HEADERS = { 'X-API-Key': API_KEY, 'X-Admin-Secret': ADMIN_SECRET };
  const taplist = [{ id: 'beer-1', brew_name: 'Pecan Porter', brewer: '(512) Brewing Co.' }];

  const stubUpstream = (mode: 'taplist' | 'down'): void => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => mode === 'taplist'
      ? Response.json([{ store_info: 'x' }, { brewInStock: taplist }])
      : Response.json({ error: 'unavailable' }, { status: 503 }));
  };

  const freshRow = async (): Promise<{ readonly status_code: number; readonly outcome: unknown }> => {
    const rows = await adminAuditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ path: 'beers_fresh' });
    return { status_code: rows[0]?.status_code ?? 0, outcome: JSON.parse(rows[0]?.error ?? '{}').outcome };
  };

  const firstEtag = async (): Promise<string> => {
    stubUpstream('taplist');
    const response = await quietly(() => invoke('/beers?sid=13879&fresh=true', { headers: ADMIN_HEADERS }));
    vi.restoreAllMocks();
    await env.DB.prepare("DELETE FROM audit_log WHERE method = 'ADMIN'").run();
    return response.headers.get('ETag') ?? '';
  };

  it('records a missing sid as a failed 400', async () => {
    const response = await invoke('/beers?fresh=true', { headers: ADMIN_HEADERS });

    expect(response.status).toBe(400);
    expect(await freshRow()).toEqual({ status_code: 400, outcome: 'failed' });
  });

  it('records an invalid store as a failed 400', async () => {
    const response = await invoke('/beers?sid=99999&fresh=true', { headers: ADMIN_HEADERS });

    expect(response.status).toBe(400);
    expect(await freshRow()).toEqual({ status_code: 400, outcome: 'failed' });
  });

  it('records a rate-limited request as a failed 429', async () => {
    const limitedEnv: Env = { ...testEnv, RATE_LIMIT_RPM: '1' };
    const call = async (path: string): Promise<Response> => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request(`https://api.ufobeer.app${path}`, {
        headers: { 'CF-Connecting-IP': CLIENT_IP, ...ADMIN_HEADERS },
      }), limitedEnv, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    };
    await call('/beers');

    const response = await call('/beers?sid=13879&fresh=true');

    expect(response.status).toBe(429);
    expect(await freshRow()).toEqual({ status_code: 429, outcome: 'failed' });
  });

  it('records a failed refresh served from stale data as failed, with the 200 it returned', async () => {
    await firstEtag();
    stubUpstream('down');

    const response = await quietly(() => invoke('/beers?sid=13879&fresh=true', { headers: ADMIN_HEADERS }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ source: 'stale' });
    expect(await freshRow()).toEqual({ status_code: 200, outcome: 'failed' });
  });

  it('records a 304 produced by a successful refetch as success', async () => {
    const etag = await firstEtag();
    stubUpstream('taplist');

    const response = await quietly(() => invoke('/beers?sid=13879&fresh=true', { headers: { ...ADMIN_HEADERS, 'If-None-Match': etag } }));

    expect(response.status).toBe(304);
    expect(await freshRow()).toEqual({ status_code: 304, outcome: 'success' });
  });

  it('records a 304 served from stale data after a failed refetch as failed', async () => {
    const etag = await firstEtag();
    stubUpstream('down');

    const response = await quietly(() => invoke('/beers?sid=13879&fresh=true', { headers: { ...ADMIN_HEADERS, 'If-None-Match': etag } }));

    expect(response.status).toBe(304);
    expect(await freshRow()).toEqual({ status_code: 304, outcome: 'failed' });
  });

  it('records an uncaught handler failure as a failed 500 and still answers 500', async () => {
    await env.DB.prepare("INSERT INTO store_taplist_cache (store_id, response_json, cached_at) VALUES ('13879', '[]', 9000000000000000)").run();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('upstream down'));

    const response = await quietly(() => invoke('/beers?sid=13879&fresh=true', { headers: ADMIN_HEADERS }));

    expect(response.status).toBe(500);
    expect(await freshRow()).toEqual({ status_code: 500, outcome: 'failed' });
  });

  it('records a degraded rate limiter as a failed 503', async () => {
    const realPrepare = env.DB.prepare.bind(env.DB);
    const limiterCalls: string[] = [];
    const failingDb: D1Database = new Proxy(env.DB, {
      get: (target, property) => {
        if (property !== 'prepare') return Reflect.get(target, property, target);
        return (query: string) => {
          if (!query.includes('rate_limits')) return realPrepare(query);
          limiterCalls.push(query);
          if (limiterCalls.length < 2) return realPrepare(query);
          throw new Error('d1 unavailable');
        };
      },
    });
    const degradedEnv: Env = { ...testEnv, DB: failingDb };
    const ctx = createExecutionContext();

    const response = await quietly(() => worker.fetch(new Request('https://api.ufobeer.app/beers?sid=13879&fresh=true', {
      headers: { 'CF-Connecting-IP': CLIENT_IP, ...ADMIN_HEADERS },
    }), degradedEnv, ctx));
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(503);
    expect(await freshRow()).toEqual({ status_code: 503, outcome: 'failed' });
  });
});

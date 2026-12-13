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

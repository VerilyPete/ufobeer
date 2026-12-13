/**
 * Client-supplied strings that reach D1 or a decoder are bounded: the stored
 * audit_log.user_agent, and the GET /admin/dlq cursor (length and shape).
 */
import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';
import { dlqEntry, ENRICHMENT_BODY, seedDlqEntry } from './handlers/dlq-replay-harness';

const API_KEY = 'request-bounds-test-key';
const ADMIN_SECRET = 'request-bounds-admin-secret';
const MAX_USER_AGENT_LENGTH = 256;
const MAX_CURSOR_LENGTH = 256;

const testEnv: Env = { ...env, API_KEY, ADMIN_SECRET };

async function invoke(path: string, headers: Record<string, string> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://api.ufobeer.app${path}`, {
    headers: { 'CF-Connecting-IP': '203.0.113.30', 'X-API-Key': API_KEY, ...headers },
  }), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const listDlq = (cursor: string): Promise<Response> =>
  invoke(`/admin/dlq?status=all&limit=1&cursor=${encodeURIComponent(cursor)}`, { 'X-Admin-Secret': ADMIN_SECRET });

const encodeCursor = (value: unknown): string => btoa(JSON.stringify(value));

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  for (const table of ['audit_log', 'rate_limits', 'dlq_messages']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

describe('audit_log.user_agent', () => {
  it(`stores at most ${MAX_USER_AGENT_LENGTH} characters of the User-Agent`, async () => {
    const userAgent = `BeerSelector/1.0 ${'x'.repeat(16 * 1024)}`;

    await invoke('/no-such-route', { 'User-Agent': userAgent });

    const row = await env.DB.prepare('SELECT user_agent FROM audit_log').first<{ user_agent: string }>();
    expect(row?.user_agent).toBe(userAgent.slice(0, MAX_USER_AGENT_LENGTH));
  });

  it('stores a normal User-Agent unchanged', async () => {
    await invoke('/no-such-route', { 'User-Agent': 'BeerSelector/1.0 (iOS)' });

    const row = await env.DB.prepare('SELECT user_agent FROM audit_log').first<{ user_agent: string }>();
    expect(row?.user_agent).toBe('BeerSelector/1.0 (iOS)');
  });
});

describe('GET /admin/dlq cursor', () => {
  it.each([
    ['longer than the limit', `${encodeCursor({ id: 1, failed_at: 1 })}${' '.repeat(MAX_CURSOR_LENGTH)}`],
    ['carrying an extra key', encodeCursor({ id: 1, failed_at: 1, extra: 'x' })],
    ['with a fractional id', encodeCursor({ id: 1.5, failed_at: 1 })],
    ['with a fractional failed_at', encodeCursor({ id: 1, failed_at: 1.5 })],
  ])('rejects a cursor %s with 400 INVALID_CURSOR', async (_label, cursor) => {
    const response = await listDlq(cursor);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_CURSOR' } });
  });

  it('accepts the next_cursor it returned', async () => {
    const first = await seedDlqEntry('msg-1', 'beer-enrichment', ENRICHMENT_BODY);
    const second = await seedDlqEntry('msg-2', 'beer-enrichment', ENRICHMENT_BODY);
    expect(await dlqEntry(first)).not.toBeNull();
    expect(await dlqEntry(second)).not.toBeNull();
    const page = await invoke('/admin/dlq?status=all&limit=1', { 'X-Admin-Secret': ADMIN_SECRET });
    const { data } = await page.json<{ data: { next_cursor: string } }>();

    const response = await listDlq(data.next_cursor);

    expect(response.status).toBe(200);
  });
});

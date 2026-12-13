/**
 * Once a request has a valid API key, every respond()-built response records
 * the authenticated context: audit_log.api_key_hash is the key's hash and
 * Analytics Engine identifies the caller by that hash, never by raw IP.
 */
import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { hashApiKey } from '../src/auth';
import type { Env } from '../src/types';

const API_KEY = 'authed-respond-test-key';
const REPORT_TOKEN = 'authed-respond-report-token';
const CLIENT_IP = '203.0.113.77';

type DataPoint = { readonly indexes?: string[]; readonly blobs?: string[] };

function createAnalytics(): { readonly dataset: AnalyticsEngineDataset; readonly points: () => readonly DataPoint[] } {
  const writeDataPoint = vi.fn<(point: DataPoint) => void>();
  return {
    dataset: { writeDataPoint },
    points: () => writeDataPoint.mock.calls.map(([point]) => point),
  };
}

function buildEnv(analytics: AnalyticsEngineDataset): Env {
  return { ...env, API_KEY, USAGE_REPORT_TOKEN: REPORT_TOKEN, ANALYTICS: analytics };
}

async function invoke(path: string, workerEnv: Env, headers: Record<string, string> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://api.ufobeer.app${path}`, {
    headers: { 'CF-Connecting-IP': CLIENT_IP, 'X-API-Key': API_KEY, ...headers },
  }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function auditRow(path: string): Promise<{ api_key_hash: string | null } | null> {
  return env.DB.prepare('SELECT api_key_hash FROM audit_log WHERE path = ?').bind(path).first<{ api_key_hash: string | null }>();
}

const requestPoints = (points: readonly DataPoint[]): readonly DataPoint[] =>
  points.filter((point) => point.blobs?.[6] === 'request');

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  for (const table of ['audit_log', 'rate_limits']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

describe('respond() after authentication', () => {
  it.each([
    ['an unknown route (404)', '/no-such-route', 404, {}],
    ['GET /beers without sid (400)', '/beers', 400, {}],
    ['GET /reports/usage (200)', '/reports/usage?view=daily', 200, { Authorization: `Bearer ${REPORT_TOKEN}` }],
    ['GET /reports/usage with a wrong report token (401)', '/reports/usage?view=daily', 401, { Authorization: 'Bearer wrong' }],
  ])('records the API key hash, not the client IP, for %s', async (_label, path, status, headers) => {
    const analytics = createAnalytics();
    const keyHash = await hashApiKey(API_KEY);

    const response = await invoke(path, buildEnv(analytics.dataset), headers);

    expect(response.status).toBe(status);
    expect(await auditRow(new URL(path, 'https://x').pathname)).toEqual({ api_key_hash: keyHash });
    const points = requestPoints(analytics.points());
    expect(points).toHaveLength(1);
    expect(points[0]?.blobs?.[5]).toBe(keyHash);
    expect(points[0]?.indexes?.[0]).toBe(`${keyHash}:${new URL(path, 'https://x').pathname}`);
    expect(JSON.stringify(points)).not.toContain(CLIENT_IP);
  });

  it('still records the client IP for a request with no valid API key', async () => {
    const analytics = createAnalytics();

    const response = await invoke('/no-such-route', buildEnv(analytics.dataset), { 'X-API-Key': 'wrong-key' });

    expect(response.status).toBe(401);
    expect(await auditRow('/no-such-route')).toEqual({ api_key_hash: null });
    expect(requestPoints(analytics.points())[0]?.blobs?.[5]).toBe(CLIENT_IP);
  });
});

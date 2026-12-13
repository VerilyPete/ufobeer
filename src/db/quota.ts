/**
 * Enrichment quota tracking and circuit breaker logic.
 * Extracted from index.ts as part of Phase 6 refactoring.
 */

import type { Env, EnrichmentQuotaStatus } from '../types';
import { getToday, getMonthStart, getMonthEnd } from '../utils/date';

/**
 * Result of attempting to reserve one enrichment quota slot.
 */
export type EnrichmentReservation = {
  /** Whether a slot was actually consumed (false = daily limit reached) */
  readonly reserved: boolean;
  /** The day's request count after the reservation attempt */
  readonly requestCount: number;
};

/**
 * Atomically reserve one Perplexity API slot for today, BEFORE the API call.
 *
 * One D1 batch (a single transaction): seed the day's row, run a conditional
 * increment that only changes the row while it is below the limit, then read
 * the count. A slot is granted only when the increment itself returned a
 * row, so concurrent callers can never both take the last slot (the same
 * pattern as reserveAbvFallbackSlot). Correct at every boundary: the
 * limit-th call is granted, and a counter parked at the limit is not.
 */
export async function reserveEnrichmentSlot(
  db: D1Database,
  date: string,
  dailyLimit: number
): Promise<EnrichmentReservation> {
  const now = Date.now();
  const [, increment, current] = await db.batch<{ request_count: number }>([
    db.prepare(
      `INSERT OR IGNORE INTO enrichment_limits (date, request_count, last_updated) VALUES (?, 0, ?)`
    ).bind(date, now),
    db.prepare(
      `UPDATE enrichment_limits SET request_count = request_count + 1, last_updated = ?
       WHERE date = ? AND request_count < ? RETURNING request_count`
    ).bind(now, date, dailyLimit),
    db.prepare(`SELECT request_count FROM enrichment_limits WHERE date = ?`).bind(date),
  ]);
  return {
    reserved: (increment?.results.length ?? 0) > 0,
    requestCount: current?.results[0]?.request_count ?? 0,
  };
}

/**
 * Get enrichment quota status with circuit breaker checks.
 * Checks daily and monthly limits, plus global kill switch.
 *
 * Circuit breaker layers (checked in order):
 * - Layer 3: Kill switch (ENRICHMENT_ENABLED=false)
 * - Layer 2: Monthly limit
 * - Layer 1: Daily limit
 *
 * @returns Quota status indicating whether processing can continue
 */
export async function getEnrichmentQuotaStatus(
  db: D1Database,
  env: Env
): Promise<EnrichmentQuotaStatus> {
  const dailyLimit = parseInt(env.DAILY_ENRICHMENT_LIMIT || '500');
  const monthlyLimit = parseInt(env.MONTHLY_ENRICHMENT_LIMIT || '2000');
  const today = getToday();
  const monthStart = getMonthStart();
  const monthEnd = getMonthEnd();

  // Layer 3: Kill switch check
  if (env.ENRICHMENT_ENABLED === 'false') {
    return {
      canProcess: false,
      skipReason: 'kill_switch',
      daily: { used: 0, limit: dailyLimit, remaining: dailyLimit },
      monthly: { used: 0, limit: monthlyLimit, remaining: monthlyLimit }
    };
  }

  // Get current quota usage (read-only)
  let dailyUsed = 0;
  let monthlyUsed = 0;

  try {
    const dailyCount = await db.prepare(
      `SELECT request_count FROM enrichment_limits WHERE date = ?`
    ).bind(today).first<{ request_count: number }>();
    dailyUsed = dailyCount?.request_count || 0;

    const monthlyCount = await db.prepare(
      `SELECT SUM(request_count) as total FROM enrichment_limits
       WHERE date >= ? AND date <= ?`
    ).bind(monthStart, monthEnd).first<{ total: number }>();
    monthlyUsed = monthlyCount?.total || 0;
  } catch (dbError) {
    console.error(`[quota] D1 unavailable:`, dbError);
    // Fail closed if DB is down
    return {
      canProcess: false,
      skipReason: 'kill_switch', // Effectively a kill switch if DB is down
      daily: { used: 0, limit: dailyLimit, remaining: 0 },
      monthly: { used: 0, limit: monthlyLimit, remaining: 0 }
    };
  }

  // Layer 2: Monthly limit check
  if (monthlyUsed >= monthlyLimit) {
    return {
      canProcess: false,
      skipReason: 'monthly_limit',
      daily: { used: dailyUsed, limit: dailyLimit, remaining: Math.max(0, dailyLimit - dailyUsed) },
      monthly: { used: monthlyUsed, limit: monthlyLimit, remaining: 0 }
    };
  }

  // Layer 1: Daily limit check
  const dailyRemaining = dailyLimit - dailyUsed;
  if (dailyRemaining <= 0) {
    return {
      canProcess: false,
      skipReason: 'daily_limit',
      daily: { used: dailyUsed, limit: dailyLimit, remaining: 0 },
      monthly: { used: monthlyUsed, limit: monthlyLimit, remaining: Math.max(0, monthlyLimit - monthlyUsed) }
    };
  }

  return {
    canProcess: true,
    daily: { used: dailyUsed, limit: dailyLimit, remaining: dailyRemaining },
    monthly: { used: monthlyUsed, limit: monthlyLimit, remaining: Math.max(0, monthlyLimit - monthlyUsed) }
  };
}

/**
 * Atomically reserve one Exa fallback call for `date`, BEFORE the call.
 *
 * A slot is granted only when the conditional increment itself changes a
 * row, so concurrent callers can never both take the last slot. Throws on a D1 error; the caller
 * must then not call Exa.
 */
export async function reserveAbvFallbackSlot(
  db: D1Database,
  { date, limit }: { readonly date: string; readonly limit: number }
): Promise<boolean> {
  const now = Date.now();
  const [, increment] = await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO abv_fallback_limits (date, request_count, last_updated) VALUES (?, 0, ?)`
    ).bind(date, now),
    db.prepare(
      `UPDATE abv_fallback_limits SET request_count = request_count + 1, last_updated = ?
       WHERE date = ? AND request_count < ? RETURNING request_count`
    ).bind(now, date, limit),
  ]);
  return (increment?.results?.length ?? 0) > 0;
}

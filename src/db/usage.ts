/**
 * Budgeted, deduplicated usage write for POST /usage.
 *
 * Every statement runs in one db.batch(), which D1 executes as a single
 * transaction, so the caps hold under concurrent posts and a failure leaves
 * nothing behind. The admission decision is made once, by the usage_batches
 * insert, and carried through the batch by the request ID it records: the
 * event and budget writes only run when the batch row carries this
 * request's ID. The closing SELECT classifies the outcome from the same
 * transaction state, so the reported reason cannot race another post. The
 * drop counters on usage_ingest_daily are charged in the same batch from
 * the same outcome expression, so they always agree with the reason
 * returned, and roll back with everything else.
 *
 * See plans/usage-telemetry.md (Write: budgeted, deduplicated and atomic).
 */

import { z } from 'zod';
import type { UsageReport } from '../schemas/request';
import {
  USAGE_DAILY_ROW_ALERT,
  USAGE_HEALTH_CHECK_UTC_HOUR,
  USAGE_REAP_BACKLOG_ALERT_MS,
  USAGE_BATCH_RETENTION_DAYS,
  USAGE_DAILY_RETENTION_DAYS,
  USAGE_INGEST_RETENTION_DAYS,
  USAGE_NEW_INSTALL_DAILY_CAP,
  USAGE_POST_DAILY_CAP,
  USAGE_REAP_LIMIT,
  USAGE_REPORT_DEFAULT_DAYS,
  USAGE_REPORT_ROW_BUDGET,
  USAGE_REPORT_ROW_BUDGET_WARN_SHARE,
} from '../constants';
import { getToday } from '../utils/date';

export const USAGE_WRITE_OUTCOMES = ['admitted', 'duplicate', 'daily_post_cap', 'new_install_cap'] as const;

export type UsageWriteOutcome = (typeof USAGE_WRITE_OUTCOMES)[number];

export type RecordUsageReportOptions = Readonly<{
  report: UsageReport;
  /** UTC day (YYYY-MM-DD), computed once by the caller for every statement */
  day: string;
  requestId: string;
  /** Unix ms */
  now: number;
  installCap: number;
  postCap: number;
  /** Event entries validation dropped from this report, added to dropped_events if it is stored */
  droppedCount: number;
  /** Each drop counter stops at this value per UTC day */
  dropCounterCeiling: number;
}>;

const OutcomeRowSchema = z.object({ outcome: z.enum(USAGE_WRITE_OUTCOMES) });

const ADMIT_INSTALL_SQL = `
  INSERT INTO usage_installs (install_id, first_seen_day, last_seen_day)
  SELECT ?1, ?2, ?2
  WHERE NOT EXISTS (SELECT 1 FROM usage_batches WHERE install_id = ?1 AND batch_id = ?3)
    AND COALESCE((SELECT posts FROM usage_ingest_daily WHERE day = ?2), 0) < ?4
    AND (EXISTS (SELECT 1 FROM usage_installs WHERE install_id = ?1)
         OR (SELECT COUNT(*) FROM usage_installs WHERE first_seen_day = ?2) < ?5)
  ON CONFLICT (install_id) DO UPDATE SET last_seen_day = excluded.last_seen_day`;

const ADMIT_POST_SQL = `
  INSERT INTO usage_batches (install_id, batch_id, request_id, received_at)
  SELECT ?1, ?2, ?3, ?4
  WHERE EXISTS (SELECT 1 FROM usage_installs WHERE install_id = ?1)
    AND COALESCE((SELECT posts FROM usage_ingest_daily WHERE day = ?5), 0) < ?6
  ON CONFLICT (install_id, batch_id) DO NOTHING`;

const COUNT_EVENT_SQL = `
  INSERT INTO usage_daily (day, install_id, event, app_version, ai_status, os_major, count)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
  WHERE EXISTS (SELECT 1 FROM usage_batches
                WHERE install_id = ?2 AND batch_id = ?8 AND request_id = ?9)
  ON CONFLICT (day, install_id, event, app_version, ai_status, os_major)
  DO UPDATE SET count = count + excluded.count`;

const COUNT_DROPPED_EVENTS_SQL = `
  INSERT INTO usage_ingest_daily (day, posts, dropped_events)
  SELECT ?1, 0, MIN(?5, ?6)
  WHERE ?6 > 0
    AND EXISTS (SELECT 1 FROM usage_batches
                WHERE install_id = ?2 AND batch_id = ?3 AND request_id = ?4)
  ON CONFLICT (day) DO UPDATE SET dropped_events = MIN(?5, dropped_events + excluded.dropped_events)
  WHERE dropped_events < ?5`;

const CHARGE_BUDGET_SQL = `
  INSERT INTO usage_ingest_daily (day, posts)
  SELECT ?1, 1
  WHERE EXISTS (SELECT 1 FROM usage_batches
                WHERE install_id = ?2 AND batch_id = ?3 AND request_id = ?4)
  ON CONFLICT (day) DO UPDATE SET posts = posts + 1`;

const OUTCOME_SQL = `
  CASE
    WHEN EXISTS (SELECT 1 FROM usage_batches
                 WHERE install_id = ?1 AND batch_id = ?2 AND request_id = ?3) THEN 'admitted'
    WHEN EXISTS (SELECT 1 FROM usage_batches
                 WHERE install_id = ?1 AND batch_id = ?2) THEN 'duplicate'
    WHEN COALESCE((SELECT posts FROM usage_ingest_daily WHERE day = ?4), 0) >= ?5 THEN 'daily_post_cap'
    WHEN NOT EXISTS (SELECT 1 FROM usage_installs WHERE install_id = ?1) THEN 'new_install_cap'
  END`;

const COUNT_DROPPED_REPORT_SQL = `
  WITH decided AS (SELECT ${OUTCOME_SQL} AS outcome)
  INSERT INTO usage_ingest_daily (day, posts, duplicates, dropped_post_cap, dropped_new_install)
  SELECT ?4, 0, outcome = 'duplicate', outcome = 'daily_post_cap', outcome = 'new_install_cap'
  FROM decided
  WHERE outcome IN ('duplicate', 'daily_post_cap', 'new_install_cap')
  ON CONFLICT (day) DO UPDATE SET
    duplicates = MIN(?6, duplicates + excluded.duplicates),
    dropped_post_cap = MIN(?6, dropped_post_cap + excluded.dropped_post_cap),
    dropped_new_install = MIN(?6, dropped_new_install + excluded.dropped_new_install)
  WHERE (excluded.duplicates = 1 AND duplicates < ?6)
     OR (excluded.dropped_post_cap = 1 AND dropped_post_cap < ?6)
     OR (excluded.dropped_new_install = 1 AND dropped_new_install < ?6)`;

const CLASSIFY_SQL = `SELECT ${OUTCOME_SQL} AS outcome`;

const COUNT_ALL_DROPPED_SQL = `
  INSERT INTO usage_ingest_daily (day, posts, dropped_all_events) VALUES (?1, 0, 1)
  ON CONFLICT (day) DO UPDATE SET dropped_all_events = dropped_all_events + 1
  WHERE dropped_all_events < ?2`;

export async function recordUsageReport(
  db: D1Database,
  { report, day, requestId, now, installCap, postCap, droppedCount, dropCounterCeiling }: RecordUsageReportOptions,
): Promise<UsageWriteOutcome> {
  const { installId, batchId } = report;

  const results = await db.batch([
    db.prepare(ADMIT_INSTALL_SQL).bind(installId, day, batchId, postCap, installCap),
    db.prepare(ADMIT_POST_SQL).bind(installId, batchId, requestId, now, day, postCap),
    db.prepare(COUNT_DROPPED_EVENTS_SQL).bind(day, installId, batchId, requestId, dropCounterCeiling, droppedCount),
    ...report.events.map((event) =>
      db.prepare(COUNT_EVENT_SQL).bind(
        day, installId, event.name, report.appVersion, report.aiStatus, report.osMajor, event.count,
        batchId, requestId,
      )),
    db.prepare(CHARGE_BUDGET_SQL).bind(day, installId, batchId, requestId),
    db.prepare(COUNT_DROPPED_REPORT_SQL).bind(installId, batchId, requestId, day, postCap, dropCounterCeiling),
    db.prepare(CLASSIFY_SQL).bind(installId, batchId, requestId, day, postCap),
  ]);

  const classification = results.at(-1)?.results[0];
  const parsed = OutcomeRowSchema.safeParse(classification);
  if (!parsed.success) {
    throw new Error(`Unclassifiable usage write outcome: ${JSON.stringify(classification)}`);
  }
  return parsed.data.outcome;
}

/**
 * Count a parsed report that had no event this worker accepts. Nothing else
 * is written for it, so this single statement is its only write.
 */
export async function recordAllDroppedReport(
  db: D1Database,
  { day, dropCounterCeiling }: Readonly<{ day: string; dropCounterCeiling: number }>,
): Promise<void> {
  await db.prepare(COUNT_ALL_DROPPED_SQL).bind(day, dropCounterCeiling).run();
}

const DAY_MS = 24 * 60 * 60 * 1000;

type UsageTable = 'usage_daily' | 'usage_installs' | 'usage_batches' | 'usage_ingest_daily';

export type UsageReapResult = Readonly<Record<UsageTable, number | 'failed'>>;

const reapTable = async (
  db: D1Database,
  { table, sql, cutoff }: Readonly<{ table: UsageTable; sql: string; cutoff: string | number }>,
): Promise<number | 'failed'> => {
  try {
    const result = await db.prepare(sql).bind(cutoff, USAGE_REAP_LIMIT).run();
    return result.meta.changes;
  } catch (error) {
    console.error(`[cron] ${table} reap failed:`, error);
    return 'failed';
  }
};

/**
 * Delete usage rows past their retention window, at most USAGE_REAP_LIMIT
 * per table per call. Each table is reaped independently, so one failing
 * delete is reported as 'failed' without blocking the others.
 */
export async function reapExpiredUsage(db: D1Database, now: number = Date.now()): Promise<UsageReapResult> {
  const dailyCutoff = getToday(new Date(now - USAGE_DAILY_RETENTION_DAYS * DAY_MS));
  const [usageDaily, usageInstalls, usageBatches, usageIngestDaily] = await Promise.all([
    reapTable(db, { table: 'usage_daily', sql: 'DELETE FROM usage_daily WHERE day < ? LIMIT ?', cutoff: dailyCutoff }),
    reapTable(db, { table: 'usage_installs', sql: 'DELETE FROM usage_installs WHERE last_seen_day < ? LIMIT ?', cutoff: dailyCutoff }),
    reapTable(db, {
      table: 'usage_batches',
      sql: 'DELETE FROM usage_batches WHERE received_at < ? LIMIT ?',
      cutoff: now - USAGE_BATCH_RETENTION_DAYS * DAY_MS,
    }),
    reapTable(db, {
      table: 'usage_ingest_daily',
      sql: 'DELETE FROM usage_ingest_daily WHERE day < ? LIMIT ?',
      cutoff: getToday(new Date(now - USAGE_INGEST_RETENTION_DAYS * DAY_MS)),
    }),
  ]);
  return {
    usage_daily: usageDaily,
    usage_installs: usageInstalls,
    usage_batches: usageBatches,
    usage_ingest_daily: usageIngestDaily,
  };
}

const CRON_TICK_WINDOW_MS = 20 * 60 * 1000;

/** When rows keyed by this UTC day pass a retention window of `days` days. */
const dayExpiresAt = (day: string, days: number): number => Date.parse(`${day}T00:00:00Z`) + (days + 1) * DAY_MS;

const overdue = (expiresAt: number | null, now: number): number =>
  expiresAt === null ? 0 : Math.max(0, now - expiresAt);

export type UsageHealthCheckResult =
  | Readonly<{ checked: false }>
  | Readonly<{
      checked: true;
      usageDailyRows: number;
      /** How long each table's oldest expired row has been waiting for cleanup */
      overdueMs: Readonly<Record<UsageTable, number>>;
      alerts: readonly string[];
    }>;

const isHealthCheckTick = (now: number): boolean => {
  const date = new Date(now);
  return date.getUTCHours() === USAGE_HEALTH_CHECK_UTC_HOUR
    && now - Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), USAGE_HEALTH_CHECK_UTC_HOUR) < CRON_TICK_WINDOW_MS;
};

/**
 * Once a day (on the first cron tick of USAGE_HEALTH_CHECK_UTC_HOUR), log
 * the size of usage_daily and how far each usage table's oldest expired row
 * is past its retention window, and check whether the previous UTC day
 * reached either growth budget. Each alert is logged with console.error,
 * which the error-alerts tail worker emails: a large usage_daily points at
 * an invented-install flood or growth past the budgets, a backlog over a
 * day means cleanup is falling behind ingest, and a day at a cap means
 * posts were dropped. A capped post is still a 204 logged at info level,
 * so this is the only alert for it. It also warns when the default report
 * range is near the report row budget: a once-a-day sample of one range, so
 * it catches steady growth and can miss a burst or a longer range.
 */
export async function runUsageHealthCheck(
  db: D1Database,
  now: number = Date.now(),
  {
    usageDailyRowAlert = USAGE_DAILY_ROW_ALERT,
    reportRowBudget = USAGE_REPORT_ROW_BUDGET,
  }: Readonly<{ usageDailyRowAlert?: number; reportRowBudget?: number }> = {},
): Promise<UsageHealthCheckResult> {
  if (!isHealthCheckTick(now)) {
    return { checked: false };
  }

  const previousDay = getToday(new Date(now - DAY_MS));
  const row = await db.prepare(`
    SELECT
      (SELECT posts FROM usage_ingest_daily WHERE day = ?1) AS previous_day_posts,
      (SELECT COUNT(*) FROM usage_installs WHERE first_seen_day = ?1) AS previous_day_new_installs,
      (SELECT COUNT(*) FROM usage_daily) AS daily_rows,
      (SELECT MIN(day) FROM usage_daily) AS daily_oldest,
      (SELECT MIN(last_seen_day) FROM usage_installs) AS installs_oldest,
      (SELECT MIN(received_at) FROM usage_batches) AS batches_oldest,
      (SELECT MIN(day) FROM usage_ingest_daily) AS ingest_oldest,
      (SELECT COUNT(*) FROM (SELECT 1 FROM usage_daily WHERE day BETWEEN ?2 AND ?3 LIMIT ?4)) AS report_range_rows`)
    .bind(previousDay, getToday(new Date(now - (USAGE_REPORT_DEFAULT_DAYS - 1) * DAY_MS)), getToday(new Date(now)), reportRowBudget + 1)
    .first<{
      previous_day_posts: number | null;
      previous_day_new_installs: number;
      daily_rows: number;
      daily_oldest: string | null;
      installs_oldest: string | null;
      batches_oldest: number | null;
      ingest_oldest: string | null;
      report_range_rows?: number;
    }>();

  const usageDailyRows = row?.daily_rows ?? 0;
  const dailyOldest = row?.daily_oldest ?? null;
  const installsOldest = row?.installs_oldest ?? null;
  const batchesOldest = row?.batches_oldest ?? null;
  const ingestOldest = row?.ingest_oldest ?? null;
  const previousDayPosts = row?.previous_day_posts ?? 0;
  const previousDayNewInstalls = row?.previous_day_new_installs ?? 0;
  const reportRangeRows = row?.report_range_rows ?? 0;
  const overdueMs: Readonly<Record<UsageTable, number>> = {
    usage_daily: overdue(dailyOldest === null ? null : dayExpiresAt(dailyOldest, USAGE_DAILY_RETENTION_DAYS), now),
    usage_installs: overdue(installsOldest === null ? null : dayExpiresAt(installsOldest, USAGE_DAILY_RETENTION_DAYS), now),
    usage_batches: overdue(batchesOldest === null ? null : batchesOldest + USAGE_BATCH_RETENTION_DAYS * DAY_MS, now),
    usage_ingest_daily: overdue(ingestOldest === null ? null : dayExpiresAt(ingestOldest, USAGE_INGEST_RETENTION_DAYS), now),
  };

  const alerts = [
    ...(usageDailyRows > usageDailyRowAlert
      ? [`[usage-health] usage_daily has ${usageDailyRows} rows (alert above ${usageDailyRowAlert})`]
      : []),
    ...Object.entries(overdueMs)
      .filter(([, ms]) => ms > USAGE_REAP_BACKLOG_ALERT_MS)
      .map(([table, ms]) => `[usage-health] ${table} cleanup is behind: oldest expired row overdue by ${(ms / DAY_MS).toFixed(1)} days`),
    ...(previousDayPosts >= USAGE_POST_DAILY_CAP
      ? [`[usage-health] usage posts reached the daily cap (${USAGE_POST_DAILY_CAP}) on ${previousDay}; any later posts that day were dropped`]
      : []),
    ...(previousDayNewInstalls >= USAGE_NEW_INSTALL_DAILY_CAP
      ? [`[usage-health] new installs reached the daily cap (${USAGE_NEW_INSTALL_DAILY_CAP}) on ${previousDay}; posts from any further new installs that day were dropped`]
      : []),
    ...(reportRangeRows >= reportRowBudget * USAGE_REPORT_ROW_BUDGET_WARN_SHARE
      ? [`[usage-health] the default ${USAGE_REPORT_DEFAULT_DAYS}-day report range holds ${reportRangeRows > reportRowBudget ? `more than ${reportRowBudget}` : reportRangeRows} usage_daily rows, at or above ${USAGE_REPORT_ROW_BUDGET_WARN_SHARE * 100}% of the report row budget (${reportRowBudget}); retention and ratios reports are refused above the budget`]
      : []),
  ];

  console.log(JSON.stringify({ event: 'usage_health', usageDailyRows, overdueMs }));
  alerts.forEach((alert) => console.error(alert));

  return { checked: true, usageDailyRows, overdueMs, alerts };
}

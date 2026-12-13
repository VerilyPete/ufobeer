/**
 * Aggregate queries behind GET /reports/usage (plans/usage-dashboards.md,
 * Read endpoint). Every query selects fixed aggregate columns, never
 * install_id, and reads only days in [from, to].
 *
 * Each part (usage rows, installs, ingest counters) is aggregated on its
 * own and then joined on day, so a join never multiplies a count. Range
 * counts of installs are distinct over the whole range, never sums of daily
 * distinct counts.
 */

import {
  USAGE_DROP_COUNTERS_SINCE,
  USAGE_POSTS_SINCE,
  USAGE_RATIO_VERSION_SCOPES,
  USAGE_REPORT_ROW_BUDGET,
} from '../constants';
import type { UsageEvent } from '../schemas/request';
import { getToday } from '../utils/date';

/** `today` is the UTC day of the request, taken once so every reader agrees on it. */
export type UsageReportRange = Readonly<{ from: string; to: string; today: string }>;

export type DailyReportRow = Readonly<{
  day: string;
  active_installs: number;
  new_installs: number;
  sessions: number;
  posts: number | null;
  duplicates: number | null;
  dropped_post_cap: number | null;
  dropped_new_install: number | null;
  dropped_all_events: number | null;
  dropped_events: number | null;
}>;

export type EventsReportRow = Readonly<{ day: string; event: string; count: number; installs: number }>;

export type AdoptionReportRow = Readonly<{
  event: string;
  installs_using: number;
  active_installs: number;
  share: number;
  avg_per_session: number | null;
}>;

export type BreakdownReportRow = Readonly<{
  day: string;
  dimension: 'app_version' | 'ai_status' | 'os_major';
  value: string;
  active_installs: number;
}>;

export type RetentionReportRow = Readonly<{
  cohort_week: string;
  weeks_since: number;
  cohort_installs: number;
  eligible_installs: number;
  retained_installs: number;
  share: number;
}>;

export type RatiosReportRow = Readonly<{
  ratio: string;
  scope: string;
  numerator: number;
  denominator: number;
  value: number | null;
  installs: number;
  installs_with_numerator: number;
}>;

/** usage_daily rows each statement of a budgeted report read. */
export type BudgetedRowsRead = Readonly<{ count: number; report: number }>;

/**
 * A report that is served only while its range holds at most the row budget
 * (plans/usage-insights.md, Query budget).
 */
export type BudgetedReport<Row> =
  | Readonly<{ ok: true; rows: readonly Row[]; rowsRead: BudgetedRowsRead }>
  | Readonly<{ ok: false; reason: 'over_budget'; rowsRead: BudgetedRowsRead }>;

/**
 * The fields each view returns, in order. The committed Grafana dashboard is
 * checked against these, and the queries are checked to return exactly them.
 */
export const USAGE_REPORT_FIELDS = {
  daily: [
    'day', 'active_installs', 'new_installs', 'sessions', 'posts', 'duplicates',
    'dropped_post_cap', 'dropped_new_install', 'dropped_all_events', 'dropped_events',
  ],
  events: ['day', 'event', 'count', 'installs'],
  adoption: ['event', 'installs_using', 'active_installs', 'share', 'avg_per_session'],
  breakdown: ['day', 'dimension', 'value', 'active_installs'],
  retention: ['cohort_week', 'weeks_since', 'cohort_installs', 'eligible_installs', 'retained_installs', 'share'],
  ratios: ['ratio', 'scope', 'numerator', 'denominator', 'value', 'installs', 'installs_with_numerator'],
} as const satisfies Readonly<{
  daily: readonly (keyof DailyReportRow)[];
  events: readonly (keyof EventsReportRow)[];
  adoption: readonly (keyof AdoptionReportRow)[];
  breakdown: readonly (keyof BreakdownReportRow)[];
  retention: readonly (keyof RetentionReportRow)[];
  ratios: readonly (keyof RatiosReportRow)[];
}>;

const counterSince = (column: string, sinceParam: string): string =>
  `CASE WHEN d.day < ${sinceParam} THEN NULL ELSE COALESCE(ingest.${column}, 0) END AS ${column}`;

const DAILY_SQL = `
  WITH RECURSIVE days(day) AS (
    SELECT ?1
    UNION ALL
    SELECT date(day, '+1 day') FROM days WHERE day < ?2
  ),
  usage AS (
    SELECT day,
           COUNT(DISTINCT install_id) AS active_installs,
           SUM(CASE WHEN event = 'session_started' THEN count ELSE 0 END) AS sessions
    FROM usage_daily
    WHERE day BETWEEN ?1 AND ?2
    GROUP BY day
  ),
  installs AS (
    SELECT first_seen_day AS day, COUNT(*) AS new_installs
    FROM usage_installs
    WHERE first_seen_day BETWEEN ?1 AND ?2
    GROUP BY first_seen_day
  )
  SELECT d.day AS day,
         COALESCE(usage.active_installs, 0) AS active_installs,
         COALESCE(installs.new_installs, 0) AS new_installs,
         COALESCE(usage.sessions, 0) AS sessions,
         ${counterSince('posts', '?3')},
         ${counterSince('duplicates', '?4')},
         ${counterSince('dropped_post_cap', '?4')},
         ${counterSince('dropped_new_install', '?4')},
         ${counterSince('dropped_all_events', '?4')},
         ${counterSince('dropped_events', '?4')}
  FROM days d
  LEFT JOIN usage ON usage.day = d.day
  LEFT JOIN installs ON installs.day = d.day
  LEFT JOIN usage_ingest_daily ingest ON ingest.day = d.day
  ORDER BY d.day`;

const EVENTS_SQL = `
  SELECT day, event, SUM(count) AS count, COUNT(DISTINCT install_id) AS installs
  FROM usage_daily
  WHERE day BETWEEN ?1 AND ?2
  GROUP BY day, event
  ORDER BY day, event`;

const ADOPTION_SQL = `
  WITH per_install AS (
    SELECT install_id, event, SUM(count) AS total
    FROM usage_daily
    WHERE day BETWEEN ?1 AND ?2
    GROUP BY install_id, event
  ),
  sessions AS (
    SELECT install_id, total AS sessions FROM per_install WHERE event = 'session_started'
  ),
  active AS (
    SELECT COUNT(DISTINCT install_id) AS installs FROM per_install
  )
  SELECT p.event AS event,
         COUNT(*) AS installs_using,
         active.installs AS active_installs,
         CAST(COUNT(*) AS REAL) / active.installs AS share,
         CAST(SUM(p.total) AS REAL) / NULLIF(SUM(s.sessions), 0) AS avg_per_session
  FROM per_install p
  CROSS JOIN active
  LEFT JOIN sessions s ON s.install_id = p.install_id
  GROUP BY p.event
  ORDER BY p.event`;

/** One row per day in the range, zeros where nothing arrived; counters are null before they existed. */
export async function readDailyReport(db: D1Database, { from, to }: UsageReportRange): Promise<readonly DailyReportRow[]> {
  return (await db.prepare(DAILY_SQL).bind(from, to, USAGE_POSTS_SINCE, USAGE_DROP_COUNTERS_SINCE).all<DailyReportRow>()).results;
}

export async function readEventsReport(db: D1Database, { from, to }: UsageReportRange): Promise<readonly EventsReportRow[]> {
  return (await db.prepare(EVENTS_SQL).bind(from, to).all<EventsReportRow>()).results;
}

/**
 * One row per event over the whole range. avg_per_session divides the
 * event's total by the session_started total of the installs that used it,
 * and is null when those installs reported no sessions.
 */
export async function readAdoptionReport(db: D1Database, { from, to }: UsageReportRange): Promise<readonly AdoptionReportRow[]> {
  return (await db.prepare(ADOPTION_SQL).bind(from, to).all<AdoptionReportRow>()).results;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** ?1 from, ?2 to, ?3 the row budget: reads at most budget + 1 primary-key entries. */
const BOUNDED_COUNT_SQL = `
  SELECT COUNT(*) AS n FROM (
    SELECT 1 FROM usage_daily WHERE day BETWEEN ?1 AND ?2 LIMIT ?3 + 1
  )`;

/**
 * The same count as a CTE, and a LIMIT for a report's final SELECT that is 0
 * when the range is over the budget. A guard in a WHERE clause would not
 * stop SQLite scanning the range; the LIMIT does.
 */
const GUARD_CTE = `guard AS (${BOUNDED_COUNT_SQL})`;
const GUARD_LIMIT = 'LIMIT (SELECT CASE WHEN n > ?3 THEN 0 ELSE -1 END FROM guard)';

/** ?4 is the last complete day: the earlier of `to` and yesterday. */
const RETENTION_STAGES_SQL = `
  WITH RECURSIVE ${GUARD_CTE},
  cohort_days AS (
    SELECT first_seen_day,
           date(first_seen_day, 'weekday 0', '-6 days') AS cohort_week,
           COUNT(*) AS installs
    FROM usage_installs
    WHERE first_seen_day BETWEEN ?1 AND ?2
    GROUP BY first_seen_day
  ),
  cohort_totals AS (
    SELECT cohort_week, SUM(installs) AS cohort_installs FROM cohort_days GROUP BY cohort_week
  ),
  periods(k) AS (
    SELECT 0
    UNION ALL
    SELECT k + 1 FROM periods WHERE k < CAST(julianday(?4) - julianday(?1) AS INTEGER) / 7
  ),
  eligible AS (
    SELECT c.first_seen_day, c.cohort_week, c.installs, p.k
    FROM cohort_days c
    CROSS JOIN periods p
    WHERE date(c.first_seen_day, '+' || (7 * p.k + 6) || ' days') <= ?4
  ),
  reported AS (
    SELECT first_seen_day, k, COUNT(*) AS installs
    FROM (
      SELECT DISTINCT i.install_id, i.first_seen_day,
             CAST(julianday(d.day) - julianday(i.first_seen_day) AS INTEGER) / 7 AS k
      FROM usage_installs i
      JOIN usage_daily d ON d.install_id = i.install_id AND d.day BETWEEN i.first_seen_day AND ?4
      WHERE i.first_seen_day BETWEEN ?1 AND ?2
    )
    GROUP BY first_seen_day, k
  )`;

const RETENTION_SQL = `${RETENTION_STAGES_SQL}
  SELECT e.cohort_week AS cohort_week,
         e.k AS weeks_since,
         t.cohort_installs AS cohort_installs,
         SUM(e.installs) AS eligible_installs,
         COALESCE(SUM(r.installs), 0) AS retained_installs,
         CAST(COALESCE(SUM(r.installs), 0) AS REAL) / SUM(e.installs) AS share
  FROM eligible e
  JOIN cohort_totals t ON t.cohort_week = e.cohort_week
  LEFT JOIN reported r ON r.first_seen_day = e.first_seen_day AND r.k = e.k
  GROUP BY e.cohort_week, e.k
  ORDER BY e.cohort_week, e.k
  ${GUARD_LIMIT}`;

export type UsageRatio = Readonly<{
  name: string;
  numerator: readonly UsageEvent[];
  denominator: readonly UsageEvent[];
}>;

const FALLBACK_EVENTS = [
  'fallback_deadline_expired',
  'fallback_provider_failure',
  'fallback_invalid_output',
  'fallback_context_budget',
] as const satisfies readonly UsageEvent[];

/**
 * The ratios view's definitions (plans/usage-insights.md, Part B): each
 * divides the summed counts of its numerator events by those of its
 * denominator events, both as received in the range. Names say the units;
 * only the fallback share is bounded at 1, because its numerator events are
 * part of its denominator.
 */
export const USAGE_RATIOS: readonly UsageRatio[] = [
  { name: 'checkins_per_session_start', numerator: ['checkin_queued'], denominator: ['session_started'] },
  { name: 'suggested_checkins_per_suggestions_open', numerator: ['checkin_from_suggestion'], denominator: ['suggestions_opened'] },
  { name: 'suggested_checkins_per_checkin', numerator: ['checkin_from_suggestion'], denominator: ['checkin_queued'] },
  { name: 'retry_actions_per_checkin', numerator: ['operation_retried'], denominator: ['checkin_queued'] },
  { name: 'queue_deletes_per_session_start', numerator: ['queue_entry_deleted'], denominator: ['session_started'] },
  { name: 'pending_views_per_session_start', numerator: ['view_pending_operations'], denominator: ['session_started'] },
  { name: 'missed_credit_views_per_session_start', numerator: ['view_missed_credit'], denominator: ['session_started'] },
  {
    name: 'ai_fallback_share_of_published',
    numerator: FALLBACK_EVENTS,
    denominator: ['apple_intelligence_used', ...FALLBACK_EVENTS],
  },
  // Both sides of the next five are events only newer builds send (Parts C
  // and D), so older builds add nothing to either side. None is bounded.
  { name: 'checkin_flags_per_tracked_session', numerator: ['session_with_checkin'], denominator: ['session_tracked'] },
  { name: 'suggestions_flags_per_tracked_session', numerator: ['session_with_suggestions'], denominator: ['session_tracked'] },
  { name: 'delivered_per_tracked_checkin', numerator: ['checkin_delivered'], denominator: ['checkin_tracked'] },
  { name: 'failed_attempts_per_tracked_checkin', numerator: ['checkin_attempt_failed'], denominator: ['checkin_tracked'] },
  { name: 'review_endings_per_tracked_checkin', numerator: ['checkin_needs_review'], denominator: ['checkin_tracked'] },
];

const eventList = (events: readonly UsageEvent[]): string => events.map((event) => `'${event}'`).join(', ');

const sumOf = (events: readonly UsageEvent[]): string =>
  `SUM(CASE WHEN event IN (${eventList(events)}) THEN total ELSE 0 END)`;

/**
 * One numerator and one denominator column per ratio (n0, d0, n1, d1…) for
 * each install. Event names come from USAGE_RATIOS and the USAGE_EVENTS
 * union, never from a request.
 */
const PER_INSTALL_SUMS = USAGE_RATIOS
  .map(({ numerator, denominator }, i) => `${sumOf(numerator)} AS n${i}, ${sumOf(denominator)} AS d${i}`)
  .join(', ');

/** Per scope: each ratio's totals, installs with a denominator (i), and of those, installs with a numerator (w). */
const PER_SCOPE_SUMS = USAGE_RATIOS
  .map((_ratio, i) => `SUM(n${i}) AS n${i}, SUM(d${i}) AS d${i}, SUM(d${i} > 0) AS i${i}, SUM(d${i} > 0 AND n${i} > 0) AS w${i}`)
  .join(', ');

/** Every event some ratio uses. Rows of other events are left out before the per-install grouping. */
const RATIO_EVENTS = eventList([...new Set(USAGE_RATIOS.flatMap(({ numerator, denominator }) => [...numerator, ...denominator]))]);

const RATIO_NAME_VALUES = USAGE_RATIOS.map(({ name }, ord) => `(${ord}, '${name}')`).join(', ');

const columnFor = (prefix: string): string =>
  `CASE r.ord ${USAGE_RATIOS.map((_ratio, i) => `WHEN ${i} THEN s.${prefix}${i}`).join(' ')} END`;

const versionPart = (rest: string): string => `CAST(${rest} AS INTEGER)`;
const afterDot = (text: string): string => `CASE WHEN instr(${text}, '.') = 0 THEN '' ELSE substr(${text}, instr(${text}, '.') + 1) END`;

/**
 * ?4 is the most app versions that get their own scope. Each install's
 * counts are summed into one row (per version, and across versions for
 * "all"), then each scope into one row, so the usage rows are grouped a
 * fixed number of times however many ratios there are. Scopes carry
 * is_all, so a version that is itself called "all" stays apart from the
 * overall rows.
 */
const RATIOS_STAGES_SQL = `
  WITH ${GUARD_CTE},
  ratio_names(ord, ratio) AS (VALUES ${RATIO_NAME_VALUES}),
  per AS MATERIALIZED (
    SELECT install_id, app_version, event, SUM(count) AS total
    FROM usage_daily
    WHERE day BETWEEN ?1 AND ?2
    GROUP BY install_id, app_version, event
  ),
  version_installs AS (
    SELECT app_version, COUNT(DISTINCT install_id) AS installs FROM per GROUP BY app_version
  ),
  top_versions AS MATERIALIZED (
    SELECT app_version,
           ROW_NUMBER() OVER (
             ORDER BY installs DESC,
                      ${versionPart('app_version')} DESC,
                      ${versionPart(afterDot('app_version'))} DESC,
                      ${versionPart(afterDot(`(${afterDot('app_version')})`))} DESC,
                      app_version DESC
           ) AS rank
    FROM version_installs
    ORDER BY rank
    LIMIT ?4
  ),
  scopes AS (
    SELECT 1 AS is_all, 'all' AS scope, 0 AS rank
    UNION ALL
    SELECT 0, app_version, rank FROM top_versions
  ),
  per_install_version AS (
    SELECT app_version, install_id, ${PER_INSTALL_SUMS}
    FROM per
    WHERE app_version IN (SELECT app_version FROM top_versions) AND event IN (${RATIO_EVENTS})
    GROUP BY app_version, install_id
  ),
  per_install_all AS (
    SELECT install_id, ${PER_INSTALL_SUMS} FROM per WHERE event IN (${RATIO_EVENTS}) GROUP BY install_id
  ),
  per_scope AS (
    SELECT 0 AS is_all, app_version AS scope, ${PER_SCOPE_SUMS} FROM per_install_version GROUP BY app_version
    UNION ALL
    SELECT 1, 'all', ${PER_SCOPE_SUMS} FROM per_install_all
  )`;

const RATIOS_SQL = `${RATIOS_STAGES_SQL}
  SELECT r.ratio AS ratio,
         k.scope AS scope,
         COALESCE(${columnFor('n')}, 0) AS numerator,
         COALESCE(${columnFor('d')}, 0) AS denominator,
         CAST(${columnFor('n')} AS REAL) / NULLIF(${columnFor('d')}, 0) AS value,
         COALESCE(${columnFor('i')}, 0) AS installs,
         COALESCE(${columnFor('w')}, 0) AS installs_with_numerator
  FROM ratio_names r
  CROSS JOIN scopes k
  LEFT JOIN per_scope s ON s.is_all = k.is_all AND s.scope = k.scope
  ORDER BY r.ord, k.rank
  ${GUARD_LIMIT}`;

/** ?1 from, ?2 to, ?3 the row budget. */
const BREAKDOWN_SQL = `
  WITH ${GUARD_CTE}
  SELECT day, 'app_version' AS dimension, app_version AS value, COUNT(DISTINCT install_id) AS active_installs
  FROM usage_daily WHERE day BETWEEN ?1 AND ?2 GROUP BY day, app_version
  UNION ALL
  SELECT day, 'ai_status', ai_status, COUNT(DISTINCT install_id)
  FROM usage_daily WHERE day BETWEEN ?1 AND ?2 GROUP BY day, ai_status
  UNION ALL
  SELECT day, 'os_major', CAST(os_major AS TEXT), COUNT(DISTINCT install_id)
  FROM usage_daily WHERE day BETWEEN ?1 AND ?2 GROUP BY day, os_major
  ORDER BY day, dimension, value
  ${GUARD_LIMIT}`;

/**
 * The SQL of the budgeted reports, for the query-plan checks and the
 * benchmark (plans/usage-insights.md, Query budget). `stages` is a report's
 * CTEs without its final SELECT. Parameters: ?1 from, ?2 to, ?3 the row
 * budget, and ?4 the last complete day (retention) or the most version
 * scopes (ratios); breakdown takes no ?4.
 */
export const USAGE_BUDGETED_REPORT_SQL = {
  count: BOUNDED_COUNT_SQL,
  breakdown: { report: BREAKDOWN_SQL },
  retention: { stages: RETENTION_STAGES_SQL, report: RETENTION_SQL },
  ratios: { stages: RATIOS_STAGES_SQL, report: RATIOS_SQL },
} as const;

/**
 * Run the bounded count and a guarded report in one transaction, so both
 * see the same rows, and refuse when the count is over the budget.
 */
const readBudgeted = async <Row extends object>(
  db: D1Database,
  report: D1PreparedStatement,
  { from, to }: UsageReportRange,
  rowBudget: number,
): Promise<BudgetedReport<Row>> => {
  const [count, rows] = await db.batch<{ n: number } | Row>([
    db.prepare(BOUNDED_COUNT_SQL).bind(from, to, rowBudget),
    report,
  ]);
  const counted = count?.results[0];
  const rowsRead = { count: count?.meta.rows_read ?? 0, report: rows?.meta.rows_read ?? 0 };
  if (counted === undefined || !('n' in counted) || rows === undefined) {
    throw new Error('usage report batch returned no count');
  }
  return counted.n > rowBudget
    ? { ok: false, reason: 'over_budget', rowsRead }
    : { ok: true, rows: rows.results.filter((row): row is Row => !('n' in row)), rowsRead };
};

/**
 * Repeat reporting by weekly cohort (plans/usage-insights.md, Part A): for
 * installs first seen in [from, to], how many reported again in each 7-day
 * period after their own first day. A period counts only once it is
 * complete, so nothing after `to` or from today is read.
 */
export async function readRetentionReport(
  db: D1Database,
  range: UsageReportRange,
  rowBudget: number = USAGE_REPORT_ROW_BUDGET,
): Promise<BudgetedReport<RetentionReportRow>> {
  const yesterday = getToday(new Date(Date.parse(`${range.today}T00:00:00Z`) - DAY_MS));
  const lastCompleteDay = range.to < yesterday ? range.to : yesterday;
  return readBudgeted<RetentionReportRow>(
    db,
    db.prepare(RETENTION_SQL).bind(range.from, range.to, rowBudget, lastCompleteDay),
    range,
    rowBudget,
  );
}

/**
 * Named ratios of received totals (plans/usage-insights.md, Part B), one
 * row for every ratio under "all" and under each of the app versions with
 * the most installs, whether or not any of the ratio's events arrived.
 */
export async function readRatiosReport(
  db: D1Database,
  range: UsageReportRange,
  rowBudget: number = USAGE_REPORT_ROW_BUDGET,
): Promise<BudgetedReport<RatiosReportRow>> {
  return readBudgeted<RatiosReportRow>(
    db,
    db.prepare(RATIOS_SQL).bind(range.from, range.to, rowBudget, USAGE_RATIO_VERSION_SCOPES),
    range,
    rowBudget,
  );
}

/**
 * Distinct installs per day for each dimension value. An install that
 * changed value during a day counts under each, so a day's values can sum
 * to more than its active installs. Refused when the range holds more than
 * the row budget, since it scans the range three times.
 */
export async function readBreakdownReport(
  db: D1Database,
  range: UsageReportRange,
  rowBudget: number = USAGE_REPORT_ROW_BUDGET,
): Promise<BudgetedReport<BreakdownReportRow>> {
  return readBudgeted<BreakdownReportRow>(
    db,
    db.prepare(BREAKDOWN_SQL).bind(range.from, range.to, rowBudget),
    range,
    rowBudget,
  );
}

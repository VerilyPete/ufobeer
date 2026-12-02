/**
 * Benchmark fixtures for the budgeted usage reports (plans/usage-insights.md,
 * Query budget). Each holds exactly USAGE_REPORT_ROW_BUDGET usage_daily rows
 * in its range and pushes different stages of the queries to the most those
 * rows allow. Every fixture has its own pinned `today`, and the ranges do
 * not overlap, so all four can sit in one database.
 *
 * The seed is plain SQL (recursive series, no bound parameters), so the same
 * statements run on local D1 in the test runner and on a hosted database
 * through `wrangler d1 execute --remote`. Each fixture respects the ingest
 * caps: at most 100 new installs and 500 posts on any day.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The 25 events of slice 1 plus the seven planned in Part E, in USAGE_EVENTS order. */
export const FIXTURE_EVENTS = [
  'session_started', 'view_home', 'view_all_beers', 'view_beerfinder', 'view_tasted', 'view_rewards',
  'view_queue', 'view_pending_operations', 'view_missed_credit', 'checkin_queued', 'checkin_from_suggestion',
  'queue_entry_deleted', 'operation_retried', 'reward_queued', 'rewards_refreshed_manual', 'beer_rated',
  'missed_credit_resolved', 'untappd_opened', 'suggestions_opened', 'apple_intelligence_used',
  'local_matching_used', 'fallback_deadline_expired', 'fallback_provider_failure', 'fallback_invalid_output',
  'fallback_context_budget', 'session_tracked', 'session_with_checkin', 'session_with_suggestions',
  'checkin_tracked', 'checkin_delivered', 'checkin_attempt_failed', 'checkin_needs_review',
] as const;

type Report = Readonly<{ label: number; rows: number }>;

/** `count` installs first seen on label `first` that all send the same reports. */
type InstallGroup = Readonly<{ count: number; first: number; reports: readonly Report[] }>;

export type FixtureFigures = Readonly<{
  rowsInRange: number;
  rowsThroughLastCompleteDay: number;
  cohortInstalls: number;
  cohortDays: number;
  eligiblePairs: number;
  installPeriodsReported: number;
  versions: number;
  retentionRows: number;
}>;

/**
 * What the ratios query has to group: one row per install and version among
 * the returned versions, and one row per install overall. `rows` depends on
 * how many ratios there are.
 */
export type RatioFigures = Readonly<{
  installVersionRowsInReturnedVersions: number;
  installRowsInAll: number;
  scopes: number;
  rows: number;
}>;

type RatioDefinition = Readonly<{ name: string }>;

export type UsageReportFixture = Readonly<{
  name: string;
  from: string;
  to: string;
  today: string;
  seed: readonly string[];
  expected: FixtureFigures;
  ratioFigures: (ratios: readonly RatioDefinition[]) => RatioFigures;
}>;

const RETURNED_SCOPES = 11;

const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

const mondayOf = (day: string): string => {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
};

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

const series = (name: string, column: string, from: number, to: number): string =>
  `${name}(${column}) AS (SELECT ${from} UNION ALL SELECT ${column} + 1 FROM ${name} WHERE ${column} < ${to})`;

const caseOf = (column: string, values: readonly number[]): string =>
  `CASE ${column} ${values.map((value, i) => `WHEN ${i} THEN ${value}`).join(' ')} END`;

const DAILY_COLUMNS = '(day, install_id, event, app_version, ai_status, os_major, count)';
const INSTALL_COLUMNS = '(install_id, first_seen_day, last_seen_day)';

const figures = (
  { from, labels, versions }: Readonly<{ from: string; labels: number; versions: number }>,
  groups: readonly InstallGroup[],
): FixtureFigures => {
  const lastComplete = labels - 2;
  const firstDays = [...new Set(groups.map((group) => group.first))];
  const eligible = firstDays.flatMap((first) =>
    Array.from({ length: Math.max(0, Math.floor((lastComplete - 6 - first) / 7) + 1) }, (_, k) => ({ first, k })));
  return {
    rowsInRange: sum(groups.map((group) => group.count * sum(group.reports.map((report) => report.rows)))),
    rowsThroughLastCompleteDay: sum(groups.map((group) =>
      group.count * sum(group.reports.filter((report) => report.label <= lastComplete).map((report) => report.rows)))),
    cohortInstalls: sum(groups.map((group) => group.count)),
    cohortDays: firstDays.length,
    eligiblePairs: eligible.length,
    installPeriodsReported: sum(groups.map((group) => group.count * new Set(
      group.reports.filter((report) => report.label <= lastComplete).map((report) => Math.floor((report.label - group.first) / 7)),
    ).size)),
    versions,
    retentionRows: new Set(eligible.map(({ first, k }) => `${mondayOf(addDays(from, first))}|${k}`)).size,
  };
};

const weeklyReports = (first: number, lastLabel: number, rows: number): readonly Report[] =>
  Array.from({ length: Math.floor((lastLabel - first) / 7) + 1 }, (_, week) => ({ label: first + 7 * week, rows }));

type FixtureShape = Readonly<{ name: string; today: string; labels: number; versions: number }>;

const fixture = (
  { name, today, labels, versions }: FixtureShape,
  build: (from: string) => Readonly<{ seed: readonly string[]; groups: readonly InstallGroup[] }>,
  ratioRows: Readonly<{ inReturnedVersions: number; inAll: number }>,
): UsageReportFixture => {
  const from = addDays(today, -(labels - 1));
  const { seed, groups } = build(from);
  return {
    name,
    from,
    to: today,
    today,
    seed,
    expected: figures({ from, labels, versions }, groups),
    ratioFigures: (ratios) => {
      const { inReturnedVersions, inAll } = ratioRows;
      return {
        installVersionRowsInReturnedVersions: inReturnedVersions,
        installRowsInAll: inAll,
        scopes: RETURNED_SCOPES,
        rows: RETURNED_SCOPES * ratios.length,
      };
    },
  };
};

/**
 * Dense: 31 labels, 1,562 posts of all 32 events and one post of the first
 * 16, about 50 posts a day. Installs enter on every label and report every
 * seventh day after, moving to the next of ten versions on each report.
 * 18 enter a day, with 6 more on the first label and 3 more on the 25th,
 * which brings the posts to 1,563.
 */
const DENSE_ENTRANTS: readonly number[] = Array.from({ length: 31 }, (_, label) => 18 + (label === 0 ? 6 : 0) + (label === 24 ? 3 : 0));

const dense = fixture({ name: 'dense', today: '2040-06-30', labels: 31, versions: 10 }, (from) => {
  const lastLabel = 30;
  const events = FIXTURE_EVENTS.map((event, i) => `(${i + 1}, '${event}')`).join(', ');
  const installs = `${series('f', 'i', 0, lastLabel)}, ${series('j', 'n', 1, Math.max(...DENSE_ENTRANTS))}`;
  const entrant = `n <= ${caseOf('i', DENSE_ENTRANTS)}`;
  return {
    seed: [
      `WITH RECURSIVE ${installs}, ${series('r', 'w', 0, 4)}, e(ord, event) AS (VALUES ${events})
       INSERT INTO usage_daily ${DAILY_COLUMNS}
       SELECT date('${from}', '+' || (i + 7 * w) || ' days'), 'bench-dense-' || i || '-' || n, event,
              '2.' || ((n + w) % 10) || '.0', 'other', 26, 1
       FROM f, j, r, e
       WHERE ${entrant} AND i + 7 * w <= ${lastLabel} AND NOT (i = 0 AND n = 1 AND w = 4 AND ord > 16)`,
      `WITH RECURSIVE ${installs}
       INSERT INTO usage_installs ${INSTALL_COLUMNS}
       SELECT 'bench-dense-' || i || '-' || n, date('${from}', '+' || i || ' days'),
              date('${from}', '+' || (i + 7 * ((${lastLabel} - i) / 7)) || ' days')
       FROM f, j WHERE ${entrant}`,
    ],
    groups: DENSE_ENTRANTS.flatMap((count, first) => {
      const reports = weeklyReports(first, lastLabel, FIXTURE_EVENTS.length);
      return first === 0
        ? [
            { count: count - 1, first, reports },
            { count: 1, first, reports: reports.map((report, week) => (week === 4 ? { ...report, rows: 16 } : report)) },
          ]
        : [{ count, first, reports }];
    }),
  };
// Every report is under a version the install has not used before, so each of the 1,563 posts is its own row.
}, { inReturnedVersions: 1_563, inAll: sum(DENSE_ENTRANTS) });

/**
 * Singletons, unique versions: the full 731-label window, one install per
 * row, each reporting once under a version no other row uses.
 */
const singletonsUniqueVersions = fixture(
  { name: 'singletons-unique-versions', today: '2036-12-31', labels: 731, versions: 50_000 },
  (from) => {
    const rows = `${series('d', 'i', 0, 730)}, ${series('j', 'n', 1, 69)}`;
    const entrant = 'n <= CASE WHEN i < 292 THEN 69 ELSE 68 END';
    return {
      seed: [
        `WITH RECURSIVE ${rows}
         INSERT INTO usage_daily ${DAILY_COLUMNS}
         SELECT date('${from}', '+' || i || ' days'), 'bench-unique-' || i || '-' || n, 'session_started',
                '7.' || i || '.' || n, 'other', 26, 1
         FROM d, j WHERE ${entrant}`,
        `WITH RECURSIVE ${rows}
         INSERT INTO usage_installs ${INSTALL_COLUMNS}
         SELECT 'bench-unique-' || i || '-' || n, date('${from}', '+' || i || ' days'), date('${from}', '+' || i || ' days')
         FROM d, j WHERE ${entrant}`,
      ],
      groups: Array.from({ length: 731 }, (_, first) => ({
        count: first < 292 ? 69 : 68,
        first,
        reports: [{ label: first, rows: 1 }],
      })),
    };
  },
  // Each returned version has one install.
  { inReturnedVersions: 10, inAll: 50_000 },
);

/**
 * Singletons, ten versions: 500 labels, 100 new installs a day, each
 * reporting once, split evenly over ten versions.
 */
const singletonsTenVersions = fixture(
  { name: 'singletons-ten-versions', today: '2033-12-31', labels: 500, versions: 10 },
  (from) => {
    const rows = `${series('d', 'i', 0, 499)}, ${series('j', 'n', 1, 100)}`;
    return {
      seed: [
        `WITH RECURSIVE ${rows}
         INSERT INTO usage_daily ${DAILY_COLUMNS}
         SELECT date('${from}', '+' || i || ' days'), 'bench-ten-' || i || '-' || n, 'session_started',
                '3.' || (n % 10) || '.0', 'other', 26, 1
         FROM d, j`,
        `WITH RECURSIVE ${rows}
         INSERT INTO usage_installs ${INSTALL_COLUMNS}
         SELECT 'bench-ten-' || i || '-' || n, date('${from}', '+' || i || ' days'), date('${from}', '+' || i || ' days')
         FROM d, j`,
      ],
      groups: Array.from({ length: 500 }, (_, first) => ({ count: 100, first, reports: [{ label: first, rows: 1 }] })),
    };
  },
  { inReturnedVersions: 50_000, inAll: 50_000 },
);

/**
 * Weekly repeaters: the full window, installs first seen on the first seven
 * labels, each sending one row every seventh day under one fixed version.
 */
const WEEKLY_ENTRANTS = [27, 27, 26, 100, 100, 100, 100] as const;

const weeklyRepeaters = fixture({ name: 'weekly-repeaters', today: '2030-12-31', labels: 731, versions: 10 }, (from) => {
  const lastLabel = 730;
  const installs = `${series('f', 'i', 0, 6)}, ${series('j', 'n', 1, 100)}`;
  const entrant = `n <= ${caseOf('i', WEEKLY_ENTRANTS)}`;
  return {
    seed: [
      `WITH RECURSIVE ${installs}, ${series('r', 'w', 0, 104)}
       INSERT INTO usage_daily ${DAILY_COLUMNS}
       SELECT date('${from}', '+' || (i + 7 * w) || ' days'), 'bench-weekly-' || i || '-' || n, 'session_started',
              '4.' || (n % 10) || '.0', 'other', 26, 1
       FROM f, j, r WHERE ${entrant} AND i + 7 * w <= ${lastLabel}`,
      `WITH RECURSIVE ${installs}
       INSERT INTO usage_installs ${INSTALL_COLUMNS}
       SELECT 'bench-weekly-' || i || '-' || n, date('${from}', '+' || i || ' days'),
              date('${from}', '+' || (i + 7 * ((${lastLabel} - i) / 7)) || ' days')
       FROM f, j WHERE ${entrant}`,
    ],
    groups: WEEKLY_ENTRANTS.map((count, first) => ({ count, first, reports: weeklyReports(first, lastLabel, 1) })),
  };
// Repeat reports by one install under its one version collapse to one row.
}, { inReturnedVersions: sum(WEEKLY_ENTRANTS), inAll: sum(WEEKLY_ENTRANTS) });

export const USAGE_REPORT_FIXTURES: readonly UsageReportFixture[] = [
  dense,
  singletonsUniqueVersions,
  singletonsTenVersions,
  weeklyRepeaters,
];

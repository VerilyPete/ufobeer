/**
 * The SQL for the hosted half of the query budget benchmark
 * (plans/usage-insights.md, Query budget, "Where it is measured"): the seed
 * statements, and for each fixture the count and the report exactly as the
 * reader sends them, with the parameters written in, ready for
 * `wrangler d1 execute --remote --command`. D1 runs one --command as one
 * transaction, as the reader's db.batch() does.
 *
 * Written to disk by writeUsageBenchmarkSql.mts.
 */

import { USAGE_RATIO_VERSION_SCOPES, USAGE_REPORT_ROW_BUDGET } from '../../src/constants';
import { USAGE_BUDGETED_REPORT_SQL, USAGE_RATIOS } from '../../src/db/usage-report';
import { USAGE_REPORT_FIXTURES, type FixtureFigures, type RatioFigures, type UsageReportFixture } from './usageReportFixtures';

const DAY_MS = 24 * 60 * 60 * 1000;

export type HostedBenchmark = Readonly<{
  seeds: readonly Readonly<{ file: string; sql: string }>[];
  bench: readonly Readonly<{
    fixture: string;
    expected: FixtureFigures;
    expectedRatios: RatioFigures;
    retention: Readonly<{ served: string; refused: string }>;
    ratios: Readonly<{ served: string; refused: string }>;
    breakdown: Readonly<{ served: string; refused: string }>;
  }>[];
}>;

const quoted = (value: string | number): string => (typeof value === 'number' ? String(value) : `'${value}'`);

const oneLine = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

/** The statement with ?1, ?2… replaced by literals. Values are fixture days and integers, never input. */
const inline = (sql: string, params: readonly (string | number)[]): string =>
  oneLine(sql.replace(/\?(\d+)/g, (_match, index: string) => quoted(params[Number(index) - 1] ?? 'missing')));

const lastCompleteDay = ({ today }: UsageReportFixture): string =>
  new Date(Date.parse(`${today}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

const retentionBatch = (fixture: UsageReportFixture, rowBudget: number): string => {
  const params = [fixture.from, fixture.to, rowBudget, lastCompleteDay(fixture)];
  return `${inline(USAGE_BUDGETED_REPORT_SQL.count, params)}; ${inline(USAGE_BUDGETED_REPORT_SQL.retention.report, params)};`;
};

const ratiosBatch = (fixture: UsageReportFixture, rowBudget: number): string => {
  const params = [fixture.from, fixture.to, rowBudget, USAGE_RATIO_VERSION_SCOPES];
  return `${inline(USAGE_BUDGETED_REPORT_SQL.count, params)}; ${inline(USAGE_BUDGETED_REPORT_SQL.ratios.report, params)};`;
};

const breakdownBatch = (fixture: UsageReportFixture, rowBudget: number): string => {
  const params = [fixture.from, fixture.to, rowBudget];
  return `${inline(USAGE_BUDGETED_REPORT_SQL.count, params)}; ${inline(USAGE_BUDGETED_REPORT_SQL.breakdown.report, params)};`;
};

export const hostedBenchmark = (): HostedBenchmark => ({
  seeds: USAGE_REPORT_FIXTURES.flatMap((fixture) =>
    fixture.seed.map((sql, i) => ({ file: `seed-${fixture.name}-${i + 1}.sql`, sql: `${oneLine(sql)};\n` }))),
  bench: USAGE_REPORT_FIXTURES.map((fixture) => ({
    fixture: fixture.name,
    expected: fixture.expected,
    expectedRatios: fixture.ratioFigures(USAGE_RATIOS),
    ratios: {
      served: ratiosBatch(fixture, USAGE_REPORT_ROW_BUDGET),
      refused: ratiosBatch(fixture, USAGE_REPORT_ROW_BUDGET - 1),
    },
    retention: {
      served: retentionBatch(fixture, USAGE_REPORT_ROW_BUDGET),
      refused: retentionBatch(fixture, USAGE_REPORT_ROW_BUDGET - 1),
    },
    breakdown: {
      served: breakdownBatch(fixture, USAGE_REPORT_ROW_BUDGET),
      refused: breakdownBatch(fixture, USAGE_REPORT_ROW_BUDGET - 1),
    },
  })),
});

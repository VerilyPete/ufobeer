/**
 * Query budget benchmark for the budgeted usage reports (retention, ratios, breakdown)
 * (plans/usage-insights.md, Query budget). Skipped unless USAGE_BENCH=1:
 *
 *   USAGE_BENCH=1 npx vitest run test/benchmarks
 *
 * Seeds the four 50,000-row fixtures into local D1, checks each against the
 * figures its generator computed (from the database and from the report's
 * own intermediate stages, so a fixture that got easier by accident fails),
 * then times the real reader and checks its plan.
 */

import { describe, it, expect, beforeAll, inject } from 'vitest';
import { applyD1Migrations, env } from 'cloudflare:test';
import { USAGE_RATIO_VERSION_SCOPES, USAGE_REPORT_ROW_BUDGET } from '../../src/constants';
import { readBreakdownReport, readRatiosReport, readRetentionReport, USAGE_BUDGETED_REPORT_SQL, USAGE_RATIOS } from '../../src/db/usage-report';
import { USAGE_REPORT_FIXTURES, type UsageReportFixture } from '../support/usageReportFixtures';

const MAX_BATCH_MS = 5_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const lastCompleteDay = ({ today }: UsageReportFixture): string =>
  new Date(Date.parse(`${today}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

const FIXTURES = USAGE_REPORT_FIXTURES.map((fixture) => [fixture.name, fixture] as const);

describe.skipIf(!inject('usageBench'))('usage report query budget (local D1)', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
    await env.DB.batch(['usage_daily', 'usage_installs'].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
    await USAGE_REPORT_FIXTURES.flatMap((fixture) => fixture.seed).reduce(
      async (previous, sql) => {
        await previous;
        await env.DB.prepare(sql).run();
      },
      Promise.resolve(),
    );
  }, 120_000);

  describe.each(FIXTURES)('%s', (_name, fixture) => {
    const { from, to, expected } = fixture;

    it('holds the rows, installs and versions its generator computed', async () => {
      const seeded = await env.DB.prepare(`
        SELECT (SELECT COUNT(*) FROM usage_daily WHERE day BETWEEN ?1 AND ?2) AS rows_in_range,
               (SELECT COUNT(*) FROM usage_daily WHERE day BETWEEN ?1 AND ?3) AS rows_through_last_complete_day,
               (SELECT COUNT(DISTINCT app_version) FROM usage_daily WHERE day BETWEEN ?1 AND ?2) AS versions,
               (SELECT MAX(posts) FROM (SELECT COUNT(DISTINCT install_id) AS posts FROM usage_daily WHERE day BETWEEN ?1 AND ?2 GROUP BY day)) AS most_posts_in_a_day,
               (SELECT MAX(installs) FROM (SELECT COUNT(*) AS installs FROM usage_installs WHERE first_seen_day BETWEEN ?1 AND ?2 GROUP BY first_seen_day)) AS most_new_installs_in_a_day`)
        .bind(from, to, lastCompleteDay(fixture)).first();

      expect(seeded).toMatchObject({
        rows_in_range: USAGE_REPORT_ROW_BUDGET,
        rows_through_last_complete_day: expected.rowsThroughLastCompleteDay,
        versions: expected.versions,
      });
      expect(seeded?.['most_posts_in_a_day']).toBeLessThanOrEqual(500);
      expect(seeded?.['most_new_installs_in_a_day']).toBeLessThanOrEqual(100);
    });

    it('pushes the retention stages as far as its generator computed', async () => {
      const stages = await env.DB.prepare(`${USAGE_BUDGETED_REPORT_SQL.retention.stages}
        SELECT (SELECT n FROM guard) AS budget_count,
               (SELECT SUM(installs) FROM cohort_days) AS cohort_installs,
               (SELECT COUNT(*) FROM cohort_days) AS cohort_days,
               (SELECT COUNT(*) FROM eligible) AS eligible_pairs,
               (SELECT SUM(installs) FROM reported) AS install_periods_reported`)
        .bind(from, to, USAGE_REPORT_ROW_BUDGET, lastCompleteDay(fixture)).first();

      expect(stages).toEqual({
        budget_count: USAGE_REPORT_ROW_BUDGET,
        cohort_installs: expected.cohortInstalls,
        cohort_days: expected.cohortDays,
        eligible_pairs: expected.eligiblePairs,
        install_periods_reported: expected.installPeriodsReported,
      });
    });

    it('serves retention inside the budget: the whole batch under 5 s and the response under 1 MB', async () => {
      const started = Date.now();
      const result = await readRetentionReport(env.DB, fixture);
      const batchMs = Date.now() - started;

      if (!result.ok) {
        throw new Error('the benchmark timed a refusal');
      }
      const bytes = JSON.stringify(result.rows).length;
      console.log(JSON.stringify({
        fixture: fixture.name, view: 'retention', batchMs, bytes, rows: result.rows.length, rowsRead: result.rowsRead, expected,
      }));
      expect(result.rows).toHaveLength(expected.retentionRows);
      expect(batchMs).toBeLessThan(MAX_BATCH_MS);
      expect(bytes).toBeLessThan(MAX_RESPONSE_BYTES);
    });

    it('refuses retention at one row under the range\'s size without doing the report work', async () => {
      const result = await readRetentionReport(env.DB, fixture, USAGE_REPORT_ROW_BUDGET - 1);

      expect(result.ok).toBe(false);
      expect(result.rowsRead.count).toBe(USAGE_REPORT_ROW_BUDGET);
      expect(result.rowsRead.report).toBe(result.rowsRead.count);
    });

    const expectedRatios = fixture.ratioFigures(USAGE_RATIOS);

    it('pushes the ratios stages as far as its generator computed', async () => {
      const stages = await env.DB.prepare(`${USAGE_BUDGETED_REPORT_SQL.ratios.stages}
        SELECT (SELECT n FROM guard) AS budget_count,
               (SELECT COUNT(*) FROM per_install_version) AS install_version_rows_in_returned_versions,
               (SELECT COUNT(*) FROM per_install_all) AS install_rows_in_all,
               (SELECT COUNT(*) FROM scopes) AS scopes`)
        .bind(from, to, USAGE_REPORT_ROW_BUDGET, USAGE_RATIO_VERSION_SCOPES).first();

      expect(stages).toEqual({
        budget_count: USAGE_REPORT_ROW_BUDGET,
        install_version_rows_in_returned_versions: expectedRatios.installVersionRowsInReturnedVersions,
        install_rows_in_all: expectedRatios.installRowsInAll,
        scopes: expectedRatios.scopes,
      });
    });

    it('serves ratios inside the budget: the whole batch under 5 s and the response under 1 MB', async () => {
      const started = Date.now();
      const result = await readRatiosReport(env.DB, fixture);
      const batchMs = Date.now() - started;

      if (!result.ok) {
        throw new Error('the benchmark timed a refusal');
      }
      const bytes = JSON.stringify(result.rows).length;
      console.log(JSON.stringify({
        fixture: fixture.name, view: 'ratios', batchMs, bytes, rows: result.rows.length, rowsRead: result.rowsRead, expectedRatios,
      }));
      expect(result.rows).toHaveLength(expectedRatios.rows);
      expect(new Set(result.rows.map((row) => row.scope)).size).toBe(expectedRatios.scopes);
      expect(batchMs).toBeLessThan(MAX_BATCH_MS);
      expect(bytes).toBeLessThan(MAX_RESPONSE_BYTES);
    });

    it('refuses ratios at one row under the range\'s size without doing the report work', async () => {
      const result = await readRatiosReport(env.DB, fixture, USAGE_REPORT_ROW_BUDGET - 1);

      expect(result.ok).toBe(false);
      expect(result.rowsRead.count).toBe(USAGE_REPORT_ROW_BUDGET);
      expect(result.rowsRead.report).toBe(result.rowsRead.count);
    });

    it('serves breakdown inside the budget: the whole batch under 5 s', async () => {
      const started = Date.now();
      const result = await readBreakdownReport(env.DB, fixture);
      const batchMs = Date.now() - started;

      expect(result.ok).toBe(true);
      expect(batchMs).toBeLessThan(MAX_BATCH_MS);
    });

    const breakdownResponseFits = fixture.name !== 'singletons-unique-versions';

    (breakdownResponseFits ? it : it.fails)('serves breakdown inside the budget with a response under 1 MB', async () => {
      const started = Date.now();
      const result = await readBreakdownReport(env.DB, fixture);
      const batchMs = Date.now() - started;

      if (!result.ok) {
        throw new Error('the benchmark timed a refusal');
      }
      const bytes = JSON.stringify(result.rows).length;
      console.log(JSON.stringify({
        fixture: fixture.name, view: 'breakdown', batchMs, bytes, rows: result.rows.length, rowsRead: result.rowsRead,
      }));
      expect(batchMs).toBeLessThan(MAX_BATCH_MS);
      expect(bytes).toBeLessThan(MAX_RESPONSE_BYTES);
    });

    it('refuses breakdown at one row under the range\'s size without doing the report work', async () => {
      const result = await readBreakdownReport(env.DB, fixture, USAGE_REPORT_ROW_BUDGET - 1);

      expect(result.ok).toBe(false);
      expect(result.rowsRead.count).toBe(USAGE_REPORT_ROW_BUDGET);
      expect(result.rowsRead.report).toBe(result.rowsRead.count);
    });
  });
});

describe('retention query plan', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  });

  const plan = async (): Promise<readonly string[]> =>
    (await env.DB.prepare(`EXPLAIN QUERY PLAN ${USAGE_BUDGETED_REPORT_SQL.retention.report}`)
      .bind('2026-11-02', '2026-11-15', USAGE_REPORT_ROW_BUDGET, '2026-11-15').all<{ detail: string }>())
      .results.map((step) => step.detail);

  it('finds the cohort through the first-seen index', async () => {
    expect((await plan()).some((detail) => /usage_installs.*idx_usage_installs_first_seen \(first_seen_day>\? AND first_seen_day<\?\)/.test(detail))).toBe(true);
  });

  it('joins usage rows through the install index with both the install and the day range constrained', async () => {
    expect((await plan()).some((detail) => /idx_usage_daily_install \(install_id=\? AND day>\? AND day<\?\)/.test(detail))).toBe(true);
  });

  it('never scans a whole table', async () => {
    expect((await plan()).filter((detail) => /^SCAN (usage_daily|usage_installs|i|d)\b(?!.*USING)/.test(detail))).toEqual([]);
  });
});

describe('breakdown query plan', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  });

  it('reads usage_daily only by a day range on its primary key', async () => {
    const steps = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${USAGE_BUDGETED_REPORT_SQL.breakdown.report}`)
      .bind('2026-11-02', '2026-11-15', USAGE_REPORT_ROW_BUDGET).all<{ detail: string }>())
      .results.map((step) => step.detail)
      .filter((detail) => /\busage_daily\b/.test(detail));

    expect(steps.length).toBeGreaterThan(0);
    steps.forEach((detail) => expect(detail).toMatch(/^SEARCH usage_daily USING (COVERING )?INDEX sqlite_autoindex_usage_daily_1 \(day>\? AND day<\?\)$/));
  });
});

describe('ratios query plan', () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  });

  const plan = async (): Promise<readonly string[]> =>
    (await env.DB.prepare(`EXPLAIN QUERY PLAN ${USAGE_BUDGETED_REPORT_SQL.ratios.report}`)
      .bind('2026-11-02', '2026-11-15', USAGE_REPORT_ROW_BUDGET, USAGE_RATIO_VERSION_SCOPES).all<{ detail: string }>())
      .results.map((step) => step.detail);

  const usageDailySteps = async () => (await plan()).filter((detail) => /\busage_daily\b/.test(detail));

  it('reads usage_daily only by a day range on its primary key', async () => {
    const steps = await usageDailySteps();

    expect(steps.length).toBeGreaterThan(0);
    steps.forEach((detail) => expect(detail).toMatch(/^SEARCH usage_daily USING (COVERING )?INDEX sqlite_autoindex_usage_daily_1 \(day>\? AND day<\?\)$/));
  });

  it('never reads usage_installs', async () => {
    expect((await plan()).filter((detail) => /usage_installs/.test(detail))).toEqual([]);
  });
});

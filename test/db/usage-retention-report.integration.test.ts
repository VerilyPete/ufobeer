/**
 * Real-D1 tests for GET /reports/usage?view=retention
 * (plans/usage-insights.md, Part A and Query budget). Periods are 7 days
 * counted from each install's own first day, a period counts only once it
 * is complete, and a range holding more usage rows than the budget is
 * refused before the report does any work.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { applyD1Migrations, env } from 'cloudflare:test';
import { readUsageReport } from '../../src/handlers/reports';
import { readRetentionReport, USAGE_REPORT_FIELDS } from '../../src/db/usage-report';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';

// 2026-11-02 is a Monday.
const MONDAY = '2026-11-02';
const WEDNESDAY = '2026-11-04';
const SUNDAY = '2026-11-08';

type Report = readonly [installId: string, day: string, appVersion?: string];

const seed = async (reports: readonly Report[]): Promise<void> => {
  const firstDays = reports.reduce<Readonly<Record<string, string>>>(
    (days, [installId, day]) => ({ ...days, [installId]: day < (days[installId] ?? '9999') ? day : days[installId] ?? day }),
    {},
  );
  const lastDays = reports.reduce<Readonly<Record<string, string>>>(
    (days, [installId, day]) => ({ ...days, [installId]: day > (days[installId] ?? '') ? day : days[installId] ?? day }),
    {},
  );
  await env.DB.batch([
    ...reports.map(([installId, day, appVersion = '2.5.0']) => env.DB.prepare(
      "INSERT INTO usage_daily (day, install_id, event, app_version, ai_status, os_major, count) VALUES (?, ?, 'session_started', ?, 'other', 26, 1)",
    ).bind(day, installId, appVersion)),
    ...Object.entries(firstDays).map(([installId, first]) => env.DB.prepare(
      'INSERT INTO usage_installs (install_id, first_seen_day, last_seen_day) VALUES (?, ?, ?)',
    ).bind(installId, first, lastDays[installId] ?? first)),
  ]);
};

type Range = Readonly<{ from: string; to: string; today: string }>;

const retention = async (range: Range, rowBudget?: number) => {
  const result = await readUsageReport(env.DB, { ok: true, view: 'retention', ...range }, rowBudget);
  if (!result.ok) {
    throw new Error(`refused: ${result.reason}`);
  }
  return result.rows;
};

const row = (cohortWeek: string, weeksSince: number, cohort: number, eligible: number, retained: number) => ({
  cohort_week: cohortWeek,
  weeks_since: weeksSince,
  cohort_installs: cohort,
  eligible_installs: eligible,
  retained_installs: retained,
  share: retained / eligible,
});

describe('retention view (real D1)', () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
    await env.DB.batch(['usage_daily', 'usage_installs', 'usage_batches', 'usage_ingest_daily']
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  });

  describe('periods', () => {
    it('counts an install in the periods it reported in, and gives 0 for a complete period it skipped', async () => {
      await seed([[A, MONDAY], [A, '2026-11-17']]);

      expect(await retention({ from: MONDAY, to: '2026-12-01', today: '2026-12-02' })).toEqual([
        row(MONDAY, 0, 1, 1, 1),
        row(MONDAY, 1, 1, 1, 0),
        row(MONDAY, 2, 1, 1, 1),
        row(MONDAY, 3, 1, 1, 0),
      ]);
    });

    it('measures periods from each install\'s own first day: a Sunday entrant reporting on Monday is still in week 0', async () => {
      await seed([[A, SUNDAY], [A, '2026-11-09']]);

      expect(await retention({ from: MONDAY, to: '2026-11-21', today: '2026-11-22' })).toEqual([
        row(MONDAY, 0, 1, 1, 1),
        row(MONDAY, 1, 1, 1, 0),
      ]);
    });

    it('puts day 7 and day 8 in period 1 and counts the install once', async () => {
      await seed([[A, MONDAY], [A, '2026-11-09'], [A, '2026-11-10']]);

      expect(await retention({ from: MONDAY, to: '2026-11-15', today: '2026-11-16' })).toEqual([
        row(MONDAY, 0, 1, 1, 1),
        row(MONDAY, 1, 1, 1, 1),
      ]);
    });

    it('counts an install once when it reported under two app versions in one period', async () => {
      await seed([[A, MONDAY], [A, '2026-11-09', '2.5.0'], [A, '2026-11-09', '2.6.0']]);

      expect(await retention({ from: MONDAY, to: '2026-11-15', today: '2026-11-16' })).toEqual([
        row(MONDAY, 0, 1, 1, 1),
        row(MONDAY, 1, 1, 1, 1),
      ]);
    });
  });

  describe('eligibility', () => {
    it('includes a period whose last day is yesterday', async () => {
      await seed([[A, MONDAY]]);

      expect(await retention({ from: MONDAY, to: '2026-11-09', today: '2026-11-09' })).toEqual([row(MONDAY, 0, 1, 1, 1)]);
    });

    it('returns no rows for a cohort whose week 0 ends today', async () => {
      await seed([[A, MONDAY]]);

      expect(await retention({ from: MONDAY, to: SUNDAY, today: SUNDAY })).toEqual([]);
    });

    it('never counts a period the range ends inside, even when the install reported in it', async () => {
      await seed([[A, MONDAY], [A, '2026-11-10']]);

      expect(await retention({ from: MONDAY, to: SUNDAY, today: '2026-12-02' })).toEqual([row(MONDAY, 0, 1, 1, 1)]);
    });

    it('does not count a report received today', async () => {
      await seed([[A, MONDAY], [A, '2026-11-16']]);

      expect(await retention({ from: MONDAY, to: '2026-11-16', today: '2026-11-16' })).toEqual([
        row(MONDAY, 0, 1, 1, 1),
        row(MONDAY, 1, 1, 1, 0),
      ]);
    });

    it('keeps the whole cohort size while only the Monday entrant has a complete week 0', async () => {
      await seed([[A, MONDAY], [B, SUNDAY]]);

      expect(await retention({ from: MONDAY, to: '2026-11-10', today: '2026-11-10' })).toEqual([row(MONDAY, 0, 2, 1, 1)]);
    });

    it('adds installs with different first days in one cohort week, each by its own periods', async () => {
      await seed([[A, MONDAY], [A, '2026-11-09'], [B, WEDNESDAY], [B, '2026-11-10']]);

      expect(await retention({ from: MONDAY, to: '2026-11-17', today: '2026-11-18' })).toEqual([
        row(MONDAY, 0, 2, 2, 2),
        row(MONDAY, 1, 2, 2, 1),
      ]);
    });
  });

  describe('range', () => {
    it('selects cohorts by first day: a range starting mid-week leaves earlier entrants out of that week', async () => {
      await seed([[A, MONDAY], [B, WEDNESDAY]]);

      expect(await retention({ from: WEDNESDAY, to: '2026-11-15', today: '2026-12-02' })).toEqual([row(MONDAY, 0, 1, 1, 1)]);
    });

    it('labels each cohort with the Monday of its week', async () => {
      await seed([[A, SUNDAY], [B, '2026-11-09']]);

      expect(await retention({ from: MONDAY, to: '2026-11-15', today: '2026-11-16' })).toEqual([
        row(MONDAY, 0, 1, 1, 1),
        row('2026-11-09', 0, 1, 1, 1),
      ]);
    });

    it('returns no rows for a range with no new installs', async () => {
      await seed([[A, MONDAY]]);

      expect(await retention({ from: '2026-11-20', to: '2026-11-30', today: '2026-12-02' })).toEqual([]);
    });
  });

  describe('response shape', () => {
    it('returns exactly the fields USAGE_REPORT_FIELDS lists, in order', async () => {
      await seed([[A, MONDAY]]);

      const rows = await retention({ from: MONDAY, to: '2026-11-15', today: '2026-11-16' });

      expect(rows.length).toBeGreaterThan(0);
      rows.forEach((reportRow) => expect(Object.keys(reportRow)).toEqual([...USAGE_REPORT_FIELDS.retention]));
    });

    it('never returns an install ID', async () => {
      await seed([[A, MONDAY], [B, WEDNESDAY]]);

      const body = JSON.stringify(await retention({ from: MONDAY, to: '2026-11-15', today: '2026-11-16' }));

      expect(body).not.toContain(A);
      expect(body).not.toContain(B);
      expect(body).not.toMatch(/install_id/);
    });
  });

  describe('row budget', () => {
    const RANGE = { from: MONDAY, to: '2026-11-15', today: '2026-11-16' };

    it('serves a range holding exactly the budget', async () => {
      await seed([[A, MONDAY], [A, '2026-11-09'], [B, WEDNESDAY]]);

      expect(await readUsageReport(env.DB, { ok: true, view: 'retention', ...RANGE }, 3)).toMatchObject({
        ok: true,
        rows: [row(MONDAY, 0, 2, 2, 2), row(MONDAY, 1, 2, 1, 1)],
      });
    });

    it('refuses a range holding one row more than the budget', async () => {
      await seed([[A, MONDAY], [A, '2026-11-09'], [B, WEDNESDAY]]);

      expect(await readUsageReport(env.DB, { ok: true, view: 'retention', ...RANGE }, 2)).toMatchObject({
        ok: false,
        reason: 'over_budget',
      });
    });

    it('does no report work when it refuses: the report reads only what the count read', async () => {
      await seed([[A, MONDAY], [A, '2026-11-09'], [A, '2026-11-10'], [A, '2026-11-11'], [B, WEDNESDAY], [B, '2026-11-12']]);

      const result = await readRetentionReport(env.DB, RANGE, 2);

      expect(result.ok).toBe(false);
      expect(result.rowsRead.count).toBe(3);
      expect(result.rowsRead.report).toBe(result.rowsRead.count);
    });

    it('does not count rows outside the range', async () => {
      await seed([[A, MONDAY], [B, '2026-10-20'], [B, '2026-11-16'], [B, '2026-11-17']]);

      expect(await readUsageReport(env.DB, { ok: true, view: 'retention', ...RANGE }, 1)).toMatchObject({
        ok: true,
        rows: [row(MONDAY, 0, 1, 1, 1), row(MONDAY, 1, 1, 1, 0)],
      });
    });

    it('reads no more for a past week when the same installs kept reporting for a year afterwards', async () => {
      const cohortMonday = '2025-11-03';
      const range = { from: cohortMonday, to: '2025-11-16', today: '2026-12-02' };
      const insertLater = (weeks: readonly number[]) => env.DB.batch([A, B].flatMap((installId) => weeks.map((week) => env.DB.prepare(
        "INSERT INTO usage_daily (day, install_id, event, app_version, ai_status, os_major, count) VALUES (?, ?, 'session_started', '2.5.0', 'other', 26, 1)",
      ).bind(new Date(Date.parse(`${cohortMonday}T00:00:00Z`) + week * 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10), installId))));
      await seed([[A, cohortMonday], [B, cohortMonday]]);
      // One later report each, so both reads end their index lookup on a later row.
      await insertLater([2]);
      const before = await readRetentionReport(env.DB, range, 100);

      await insertLater(Array.from({ length: 51 }, (_, i) => i + 3));
      const after = await readRetentionReport(env.DB, range, 100);

      expect(after.ok).toBe(true);
      expect(after.rowsRead.report).toBe(before.rowsRead.report);
    });
  });
});

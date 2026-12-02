/**
 * Real-D1 tests for GET /reports/usage?view=ratios (plans/usage-insights.md,
 * Part B and Query budget). Each ratio divides two totals received in the
 * range, pooled over every install, and is returned for every scope whether
 * or not any of its events arrived.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { applyD1Migrations, env } from 'cloudflare:test';
import { readUsageReport } from '../../src/handlers/reports';
import { readRatiosReport, USAGE_RATIOS, USAGE_REPORT_FIELDS } from '../../src/db/usage-report';
import { USAGE_EVENTS } from '../../src/schemas/request';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

const DAY = '2026-11-12';
const RANGE = { from: '2026-11-10', to: '2026-11-14', today: '2026-11-20' };

const EXISTING_EVENT_RATIOS = [
  'checkins_per_session_start',
  'suggested_checkins_per_suggestions_open',
  'suggested_checkins_per_checkin',
  'retry_actions_per_checkin',
  'queue_deletes_per_session_start',
  'pending_views_per_session_start',
  'missed_credit_views_per_session_start',
  'ai_fallback_share_of_published',
] as const;

const NEW_EVENT_RATIOS = [
  'checkin_flags_per_tracked_session',
  'suggestions_flags_per_tracked_session',
  'delivered_per_tracked_checkin',
  'failed_attempts_per_tracked_checkin',
  'review_endings_per_tracked_checkin',
] as const;

const ALL_RATIOS = [...EXISTING_EVENT_RATIOS, ...NEW_EVENT_RATIOS] as const;

type Count = readonly [installId: string, event: string, count: number, appVersion?: string, day?: string];

const seed = (counts: readonly Count[]) => env.DB.batch(counts.map(([installId, event, count, appVersion = '2.5.0', day = DAY]) =>
  env.DB.prepare(
    "INSERT INTO usage_daily (day, install_id, event, app_version, ai_status, os_major, count) VALUES (?, ?, ?, ?, 'other', 26, ?)",
  ).bind(day, installId, event, appVersion, count)));

const ratios = async (range = RANGE, rowBudget?: number) => {
  const result = await readUsageReport(env.DB, { ok: true, view: 'ratios', ...range }, rowBudget);
  if (!result.ok) {
    throw new Error(`refused: ${result.reason}`);
  }
  return result.rows;
};

const rowFor = async (ratio: string, scope = 'all', range = RANGE) =>
  (await ratios(range)).find((row) => row['ratio'] === ratio && row['scope'] === scope);

const scopes = async () => [...new Set((await ratios()).map((row) => row['scope']))];

const installsOn = (appVersion: string, installs: number): readonly Count[] =>
  Array.from({ length: installs }, (_, i) => [`${appVersion}-install-${i}`, 'view_home', 1, appVersion] as const);

describe('ratios view (real D1)', () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
    await env.DB.batch(['usage_daily', 'usage_installs', 'usage_batches', 'usage_ingest_daily']
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  });

  describe('definitions', () => {
    const ONE_INSTALL: readonly Count[] = [
      [A, 'session_started', 4],
      [A, 'checkin_queued', 3],
      [A, 'checkin_from_suggestion', 2],
      [A, 'suggestions_opened', 5],
      [A, 'operation_retried', 1],
      [A, 'queue_entry_deleted', 3],
      [A, 'view_pending_operations', 1],
      [A, 'view_missed_credit', 2],
      [A, 'apple_intelligence_used', 3],
      [A, 'fallback_deadline_expired', 1],
      [A, 'fallback_provider_failure', 1],
      [A, 'fallback_invalid_output', 1],
      [A, 'fallback_context_budget', 1],
    ];

    it.each([
      ['checkins_per_session_start', 3, 4],
      ['suggested_checkins_per_suggestions_open', 2, 5],
      ['suggested_checkins_per_checkin', 2, 3],
      ['retry_actions_per_checkin', 1, 3],
      ['queue_deletes_per_session_start', 3, 4],
      ['pending_views_per_session_start', 1, 4],
      ['missed_credit_views_per_session_start', 2, 4],
      ['ai_fallback_share_of_published', 4, 7],
    ] as const)('%s divides its numerator events by its denominator events (%d / %d)', async (ratio, numerator, denominator) => {
      await seed(ONE_INSTALL);

      expect(await rowFor(ratio)).toEqual({
        ratio,
        scope: 'all',
        numerator,
        denominator,
        value: expect.closeTo(numerator / denominator, 10),
        installs: 1,
        installs_with_numerator: 1,
      });
    });

    it('lists the eight ratios over existing events, in this order', () => {
      expect(USAGE_RATIOS.map((ratio) => ratio.name).slice(0, 8)).toEqual(EXISTING_EVENT_RATIOS);
    });

    it('lists the five ratios over the newer events after them, in this order', () => {
      expect(USAGE_RATIOS.map((ratio) => ratio.name).slice(8)).toEqual(NEW_EVENT_RATIOS);
    });

    it('builds its SQL only from known event names made of lowercase letters and underscores', () => {
      const names = USAGE_RATIOS.flatMap((ratio) => [ratio.name, ...ratio.numerator, ...ratio.denominator]);
      const events: readonly string[] = USAGE_EVENTS;

      names.forEach((name) => expect(name).toMatch(/^[a-z_]+$/));
      USAGE_RATIOS.flatMap((ratio) => [...ratio.numerator, ...ratio.denominator])
        .forEach((event) => expect(events).toContain(event));
    });
  });

  describe('ratios over the events only newer builds send', () => {
    const NEW_BUILD: readonly Count[] = [
      [A, 'session_tracked', 8],
      [A, 'session_with_checkin', 3],
      [A, 'session_with_suggestions', 5],
      [A, 'checkin_tracked', 7],
      [A, 'checkin_delivered', 4],
      [A, 'checkin_attempt_failed', 9],
      [A, 'checkin_needs_review', 2],
    ];

    it.each([
      ['checkin_flags_per_tracked_session', 3, 8],
      ['suggestions_flags_per_tracked_session', 5, 8],
      ['delivered_per_tracked_checkin', 4, 7],
      ['failed_attempts_per_tracked_checkin', 9, 7],
      ['review_endings_per_tracked_checkin', 2, 7],
    ] as const)('%s divides its numerator event by its denominator event (%d / %d)', async (ratio, numerator, denominator) => {
      await seed(NEW_BUILD);

      expect(await rowFor(ratio)).toEqual({
        ratio,
        scope: 'all',
        numerator,
        denominator,
        value: expect.closeTo(numerator / denominator, 10),
        installs: 1,
        installs_with_numerator: 1,
      });
    });

    it('takes nothing on either side from an install that sends only the older events', async () => {
      await seed([
        ...NEW_BUILD,
        [B, 'session_started', 40], [B, 'checkin_queued', 30], [B, 'suggestions_opened', 20], [B, 'operation_retried', 10],
      ]);

      expect(await rowFor('checkin_flags_per_tracked_session')).toMatchObject({ numerator: 3, denominator: 8, installs: 1 });
      expect(await rowFor('delivered_per_tracked_checkin')).toMatchObject({ numerator: 4, denominator: 7, installs: 1 });
    });

    it('gives 1 for one flag in one tracked session, however many sessions the install had on an older build', async () => {
      await seed([
        [A, 'session_started', 9, '2.4.0'],
        [A, 'session_started', 1, '2.5.0'],
        [A, 'session_tracked', 1, '2.5.0'],
        [A, 'session_with_checkin', 1, '2.5.0'],
      ]);

      expect(await rowFor('checkin_flags_per_tracked_session')).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    });

    it('returns all five with zeros and a null value before any build sends their events', async () => {
      await seed([[A, 'session_started', 4], [A, 'checkin_queued', 3]]);

      expect((await ratios()).filter((row) => row['scope'] === 'all').slice(8)).toEqual(NEW_EVENT_RATIOS.map((ratio) => ({
        ratio, scope: 'all', numerator: 0, denominator: 0, value: null, installs: 0, installs_with_numerator: 0,
      })));
    });
  });

  describe('pooled totals and install counts', () => {
    const THREE_INSTALLS: readonly Count[] = [
      [A, 'checkin_queued', 2, '2.5.0'],
      [B, 'session_started', 3, '2.5.0'],
      [C, 'checkin_queued', 1, '2.4.0'],
      [C, 'session_started', 2, '2.5.0'],
    ];

    it('pools every install into the totals and counts an install across its versions for "all"', async () => {
      await seed(THREE_INSTALLS);

      expect(await rowFor('checkins_per_session_start')).toEqual({
        ratio: 'checkins_per_session_start',
        scope: 'all',
        numerator: 3,
        denominator: 5,
        value: expect.closeTo(0.6, 10),
        installs: 2,
        installs_with_numerator: 1,
      });
    });

    it('counts only what was received under a version in that version\'s scope', async () => {
      await seed(THREE_INSTALLS);

      expect(await rowFor('checkins_per_session_start', '2.5.0')).toMatchObject({
        numerator: 2, denominator: 5, value: expect.closeTo(0.4, 10), installs: 2, installs_with_numerator: 0,
      });
    });

    it('returns a null value and no installs when the denominator is 0', async () => {
      await seed(THREE_INSTALLS);

      expect(await rowFor('checkins_per_session_start', '2.4.0')).toMatchObject({
        numerator: 1, denominator: 0, value: null, installs: 0, installs_with_numerator: 0,
      });
    });

    it('leaves a value above 1 as it is: suggested check-ins of 2 against 1 queued', async () => {
      await seed([[A, 'checkin_from_suggestion', 2], [A, 'checkin_queued', 1]]);

      expect(await rowFor('suggested_checkins_per_checkin')).toMatchObject({ numerator: 2, denominator: 1, value: 2 });
    });

    it('divides what was received in the range: two check-ins from sessions that started before it give 2', async () => {
      await seed([
        [A, 'session_started', 2, '2.5.0', '2026-11-09'],
        [A, 'session_started', 1],
        [A, 'checkin_queued', 2],
      ]);

      expect(await rowFor('checkins_per_session_start')).toMatchObject({ numerator: 2, denominator: 1, value: 2 });
    });
  });

  describe('the fallback share', () => {
    it('is 1 when only fallbacks were published', async () => {
      await seed([[A, 'fallback_deadline_expired', 2], [B, 'fallback_invalid_output', 1]]);

      expect(await rowFor('ai_fallback_share_of_published')).toMatchObject({
        numerator: 3, denominator: 3, value: 1, installs: 2, installs_with_numerator: 2,
      });
    });

    it('is below 1 when Apple Intelligence answers were published too', async () => {
      await seed([[A, 'fallback_deadline_expired', 1], [A, 'apple_intelligence_used', 3]]);

      expect(await rowFor('ai_fallback_share_of_published')).toMatchObject({ numerator: 1, denominator: 4, value: 0.25 });
    });

    it('is null when neither was published', async () => {
      await seed([[A, 'view_home', 1]]);

      expect(await rowFor('ai_fallback_share_of_published')).toMatchObject({ numerator: 0, denominator: 0, value: null });
    });
  });

  describe('rows returned', () => {
    it('returns every ratio for "all", with zeros and a null value, when the range is empty', async () => {
      expect(await ratios()).toEqual(ALL_RATIOS.map((ratio) => ({
        ratio, scope: 'all', numerator: 0, denominator: 0, value: null, installs: 0, installs_with_numerator: 0,
      })));
    });

    it('returns every ratio for a version that sent none of their events', async () => {
      await seed([[A, 'view_home', 1, '2.6.0']]);

      const rows = await ratios();

      expect(rows.map((row) => [row['ratio'], row['scope']])).toEqual(
        ALL_RATIOS.flatMap((ratio) => [[ratio, 'all'], [ratio, '2.6.0']]),
      );
      expect(rows.every((row) => row['numerator'] === 0 && row['value'] === null)).toBe(true);
    });

    it('returns four scopes for three versions: all, then versions by installs', async () => {
      await seed([...installsOn('2.4.0', 1), ...installsOn('2.5.0', 3), ...installsOn('2.6.0', 2)]);

      expect(await scopes()).toEqual(['all', '2.5.0', '2.6.0', '2.4.0']);
      expect(await ratios()).toHaveLength(ALL_RATIOS.length * 4);
    });

    it('ranks a version by distinct installs, not by rows or counts', async () => {
      await seed([
        [A, 'view_home', 50, '2.4.0'], [A, 'view_queue', 50, '2.4.0'], [A, 'view_tasted', 50, '2.4.0'],
        ...installsOn('2.5.0', 2),
      ]);

      expect(await scopes()).toEqual(['all', '2.5.0', '2.4.0']);
    });

    const NINE_VERSIONS = Array.from({ length: 9 }, (_, i) => `3.${i}.0`);

    it('keeps the ten versions with the most installs, and breaks a tie at tenth place by the higher version number', async () => {
      await seed([
        ...NINE_VERSIONS.flatMap((version) => installsOn(version, 2)),
        ...installsOn('1.9.0', 1), ...installsOn('1.10.0', 1), ...installsOn('0.5.0', 1),
      ]);

      expect(await scopes()).toEqual(['all', ...[...NINE_VERSIONS].reverse(), '1.10.0']);
    });

    it('keeps a version outside the top ten in the overall totals, though it gets no scope of its own', async () => {
      const elevenVersions = Array.from({ length: 11 }, (_, i) => `1.${i + 1}.0`);
      await seed([
        ...elevenVersions.map((version) => [A, 'session_started', 1, version] as const),
        [A, 'checkin_queued', 7, '1.1.0'],
      ]);

      const rows = (await ratios()).filter((row) => row['ratio'] === 'checkins_per_session_start');

      expect(rows.map((row) => row['scope'])).not.toContain('1.1.0');
      expect(rows[0]).toMatchObject({ scope: 'all', numerator: 7, denominator: 11, installs: 1, installs_with_numerator: 1 });
      expect(rows.slice(1).map((row) => [row['numerator'], row['denominator']])).toEqual(Array(10).fill([0, 1]));
    });

    it('breaks a tie between versions with the same numbers by the raw string: 1.1.0 over 1.01.0', async () => {
      await seed([
        ...NINE_VERSIONS.flatMap((version) => installsOn(version, 2)),
        ...installsOn('1.01.0', 1), ...installsOn('1.1.0', 1),
      ]);

      expect((await scopes()).at(-1)).toBe('1.1.0');
      expect(await scopes()).toHaveLength(11);
    });

    it('compares minor and patch as numbers: 2.10.0 over 2.9.0, and 2.9.10 over 2.9.9', async () => {
      await seed([...installsOn('2.9.0', 1), ...installsOn('2.10.0', 1), ...installsOn('2.9.10', 1), ...installsOn('2.9.9', 1)]);

      expect(await scopes()).toEqual(['all', '2.10.0', '2.9.10', '2.9.9', '2.9.0']);
    });

    it('keeps a version that is itself called "all" apart from the overall scope', async () => {
      await seed([[A, 'session_started', 1, 'all'], [A, 'checkin_queued', 1, 'all'], [B, 'session_started', 3, '2.5.0']]);

      const rows = (await ratios()).filter((row) => row['ratio'] === 'checkins_per_session_start');

      expect(rows.map((row) => [row['scope'], row['denominator']])).toEqual([['all', 4], ['2.5.0', 3], ['all', 1]]);
    });

    it('leaves out counts received outside the range', async () => {
      await seed([
        [A, 'session_started', 1],
        [A, 'session_started', 5, '2.5.0', '2026-11-09'],
        [A, 'checkin_queued', 7, '2.5.0', '2026-11-15'],
      ]);

      expect(await rowFor('checkins_per_session_start')).toMatchObject({ numerator: 0, denominator: 1, value: 0 });
    });
  });

  describe('response shape', () => {
    it('returns exactly the fields USAGE_REPORT_FIELDS lists, in order', async () => {
      await seed([[A, 'session_started', 1]]);

      (await ratios()).forEach((row) => expect(Object.keys(row)).toEqual([...USAGE_REPORT_FIELDS.ratios]));
    });

    it('never returns an install ID', async () => {
      await seed([[A, 'session_started', 1], [B, 'checkin_queued', 1]]);

      const body = JSON.stringify(await ratios());

      expect(body).not.toContain(A);
      expect(body).not.toContain(B);
      expect(body).not.toMatch(/install_id/);
    });
  });

  describe('row budget', () => {
    const THREE_ROWS: readonly Count[] = [[A, 'session_started', 1], [A, 'checkin_queued', 1], [B, 'session_started', 1]];

    it('serves a range holding exactly the budget', async () => {
      await seed(THREE_ROWS);

      const result = await readUsageReport(env.DB, { ok: true, view: 'ratios', ...RANGE }, 3);

      expect(result).toMatchObject({ ok: true });
      expect(result.ok && result.rows).toHaveLength(ALL_RATIOS.length * 2);
    });

    it('refuses a range holding one row more than the budget', async () => {
      await seed(THREE_ROWS);

      expect(await readUsageReport(env.DB, { ok: true, view: 'ratios', ...RANGE }, 2)).toMatchObject({
        ok: false,
        reason: 'over_budget',
      });
    });

    it('does no report work when it refuses: the report reads only what the count read', async () => {
      await seed([...THREE_ROWS, [B, 'checkin_queued', 1], [C, 'session_started', 1], [C, 'view_home', 1]]);

      const result = await readRatiosReport(env.DB, RANGE, 2);

      expect(result.ok).toBe(false);
      expect(result.rowsRead.count).toBe(3);
      expect(result.rowsRead.report).toBe(result.rowsRead.count);
    });

    it('does not count rows outside the range', async () => {
      await seed([[A, 'session_started', 1], [A, 'view_home', 1, '2.5.0', '2026-11-09'], [A, 'view_home', 1, '2.5.0', '2026-11-15']]);

      expect(await readUsageReport(env.DB, { ok: true, view: 'ratios', ...RANGE }, 1)).toMatchObject({ ok: true });
    });

    it('still returns every overall row for an empty range it admits', async () => {
      const result = await readRatiosReport(env.DB, RANGE, 0);

      expect(result.ok && result.rows.map((row) => row.ratio)).toEqual(ALL_RATIOS);
    });
  });
});

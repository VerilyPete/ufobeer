/**
 * The benchmark fixtures' own arithmetic (plans/usage-insights.md, Query
 * budget, Fixtures): every fixture is exactly the row budget, and the
 * figures the plan fixes are what the generator computes.
 */

import { describe, it, expect } from 'vitest';
import { USAGE_REPORT_ROW_BUDGET } from '../../src/constants';
import { USAGE_RATIOS } from '../../src/db/usage-report';
import { FIXTURE_EVENTS, USAGE_REPORT_FIXTURES } from './usageReportFixtures';

const fixtureNamed = (name: string) => {
  const found = USAGE_REPORT_FIXTURES.find((fixture) => fixture.name === name);
  if (found === undefined) {
    throw new Error(`no fixture named ${name}`);
  }
  return found;
};

describe('usage report benchmark fixtures', () => {
  it.each(USAGE_REPORT_FIXTURES.map((fixture) => [fixture.name, fixture] as const))(
    'holds exactly the row budget in its range (%s)',
    (_name, fixture) => {
      expect(fixture.expected.rowsInRange).toBe(USAGE_REPORT_ROW_BUDGET);
    },
  );

  it('covers the planned day labels, ending on each pinned today', () => {
    expect(USAGE_REPORT_FIXTURES.map(({ name, from, to, today }) => ({ name, from, to, today }))).toEqual([
      { name: 'dense', from: '2040-05-31', to: '2040-06-30', today: '2040-06-30' },
      { name: 'singletons-unique-versions', from: '2035-01-01', to: '2036-12-31', today: '2036-12-31' },
      { name: 'singletons-ten-versions', from: '2032-08-19', to: '2033-12-31', today: '2033-12-31' },
      { name: 'weekly-repeaters', from: '2028-12-31', to: '2030-12-31', today: '2030-12-31' },
    ]);
  });

  it('keeps the ranges apart, so all four can share one database', () => {
    const byStart = [...USAGE_REPORT_FIXTURES].sort((a, b) => a.from.localeCompare(b.from));

    byStart.slice(1).forEach((fixture, i) => expect(fixture.from > (byStart[i]?.to ?? '')).toBe(true));
  });

  it('gives the singletons with unique versions the figures the plan fixes', () => {
    expect(fixtureNamed('singletons-unique-versions').expected).toMatchObject({
      rowsThroughLastCompleteDay: 49_932,
      cohortInstalls: 50_000,
      cohortDays: 731,
      eligiblePairs: 37_804,
      installPeriodsReported: 49_932,
      versions: 50_000,
    });
  });

  it('gives the singletons over ten versions the figures the plan fixes', () => {
    expect(fixtureNamed('singletons-ten-versions').expected).toMatchObject({
      rowsThroughLastCompleteDay: 49_900,
      cohortInstalls: 50_000,
      cohortDays: 500,
      installPeriodsReported: 49_900,
      versions: 10,
    });
  });

  it('gives the dense and weekly fixtures their cohort days', () => {
    expect(fixtureNamed('dense').expected).toMatchObject({ cohortDays: 31, versions: 10 });
    expect(fixtureNamed('weekly-repeaters').expected).toMatchObject({ cohortDays: 7, cohortInstalls: 480, versions: 10 });
  });

  it('computes the install rows the ratios query groups, and 143 output rows for thirteen ratios', () => {
    expect(USAGE_RATIOS).toHaveLength(13);
    expect(Object.fromEntries(USAGE_REPORT_FIXTURES.map((fixture) => [fixture.name, fixture.ratioFigures(USAGE_RATIOS)]))).toEqual({
      dense: { installVersionRowsInReturnedVersions: 1_563, installRowsInAll: 567, scopes: 11, rows: 143 },
      'singletons-unique-versions': { installVersionRowsInReturnedVersions: 10, installRowsInAll: 50_000, scopes: 11, rows: 143 },
      'singletons-ten-versions': { installVersionRowsInReturnedVersions: 50_000, installRowsInAll: 50_000, scopes: 11, rows: 143 },
      'weekly-repeaters': { installVersionRowsInReturnedVersions: 480, installRowsInAll: 480, scopes: 11, rows: 143 },
    });
  });

  it('seeds all 32 events: the 25 the worker accepts today and the seven planned', () => {
    expect(FIXTURE_EVENTS).toHaveLength(32);
    expect(new Set(FIXTURE_EVENTS).size).toBe(32);
  });
});

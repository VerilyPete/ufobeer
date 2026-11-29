import { applyD1Migrations, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { shouldSkipEnrichment } from '../../src/config';

const CORRECTION = '0016_clear_non_beer_abv.sql';

type Stored = {
  readonly id: string;
  readonly brew_name: string;
  readonly brewer: string;
  readonly abv: number | null;
  readonly confidence: number | null;
  readonly enrichment_source: string | null;
  readonly enrichment_status: string | null;
  readonly is_verified: number;
};

const lookedUp = (row: Pick<Stored, 'id' | 'brew_name' | 'brewer' | 'abv'> & Partial<Stored>): Stored => ({
  confidence: 0.7,
  enrichment_source: 'perplexity',
  enrichment_status: 'enriched',
  is_verified: 0,
  ...row,
});

const NON_BEERS: readonly Stored[] = [
  lookedUp({ id: '7234111', brew_name: 'Hummingbird Water', brewer: '', abv: 5 }),
  lookedUp({ id: '22208747', brew_name: 'Black & Tan', brewer: 'unassigned', abv: 4.6 }),
  lookedUp({ id: '7227960', brew_name: 'Snake Bite', brewer: 'unassigned', abv: 4.6 }),
  lookedUp({ id: '22211937', brew_name: 'Oktoberfest Class SL 3', brewer: 'Flights', abv: 5.5 }),
  lookedUp({ id: '21642006', brew_name: '$5 Mystery Can (CAN)', brewer: 'various', abv: 6.6 }),
  lookedUp({ id: '7229407', brew_name: 'Mystery Beer (CAN/BTL)', brewer: 'unassigned', abv: 5.3 }),
];

const SKIPPED = { abv: null, confidence: 0.5, enrichment_source: null, enrichment_status: 'skipped' };

async function store(rows: readonly Stored[]): Promise<void> {
  await env.DB.batch(rows.map(row => env.DB.prepare(
    `INSERT INTO enriched_beers
       (id, brew_name, brewer, abv, confidence, enrichment_source, enrichment_status, is_verified, updated_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1000, 1000)`
  ).bind(row.id, row.brew_name, row.brewer, row.abv, row.confidence, row.enrichment_source, row.enrichment_status, row.is_verified)));
}

async function applyCorrection(): Promise<void> {
  const correction = env.REAL_MIGRATIONS.find(migration => migration.name === CORRECTION);
  expect(correction?.name).toBe(CORRECTION);
  for (const query of correction?.queries ?? []) {
    await env.DB.prepare(query).run();
  }
}

async function stored(): Promise<Record<string, Omit<Stored, 'id' | 'brew_name' | 'brewer'>>> {
  const { results } = await env.DB.prepare(
    'SELECT id, abv, confidence, enrichment_source, enrichment_status, is_verified FROM enriched_beers ORDER BY id'
  ).all<Omit<Stored, 'brew_name' | 'brewer'>>();
  return Object.fromEntries(results.map(({ id, ...rest }) => [id, rest]));
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
  await env.DB.prepare('DELETE FROM enriched_beers').run();
});

describe('correction of non-beers that were looked up before their skip rule existed', () => {
  it('clears the looked-up ABV from each known non-beer and marks it skipped', async () => {
    await store(NON_BEERS);

    await applyCorrection();

    expect(await stored()).toEqual(Object.fromEntries(NON_BEERS.map(row => [row.id, { ...SKIPPED, is_verified: 0 }])));
  });

  it('leaves every corrected row matching a skip rule, so skip recovery does not reopen it', () => {
    expect(NON_BEERS.filter(row => !shouldSkipEnrichment({ brewName: row.brew_name, brewer: row.brewer }))).toEqual([]);
  });

  it('keeps a hand-verified ABV', async () => {
    const verified = lookedUp({ id: '7227960', brew_name: 'Snake Bite', brewer: 'unassigned', abv: 4.6, is_verified: 1 });
    await store([verified]);

    await applyCorrection();

    expect(await stored()).toEqual({ '7227960': { abv: 4.6, confidence: 0.7, enrichment_source: 'perplexity', enrichment_status: 'enriched', is_verified: 1 } });
  });

  it('leaves a listed ID alone once it names a different beer', async () => {
    const reused = lookedUp({ id: '7227960', brew_name: 'Rogue Dead Guy Ale', brewer: 'Rogue Ales', abv: 6.8 });
    await store([reused]);

    await applyCorrection();

    expect((await stored())['7227960']).toMatchObject({ abv: 6.8, enrichment_status: 'enriched' });
  });

  it('leaves real beers alone, including ones a skip pattern happens to match', async () => {
    const beers = [
      lookedUp({ id: '19892672', brew_name: 'Yuengling Flight (CAN)', brewer: 'Yuengling & Son Brewery', abv: 4.2, confidence: 0.9, enrichment_source: 'description' }),
      lookedUp({ id: '22208884', brew_name: '1911 Black Cherry Cider', brewer: '1911 Cidery', abv: 6.9 }),
    ];
    await store(beers);

    await applyCorrection();

    expect(await stored()).toEqual(Object.fromEntries(beers.map(({ id, brew_name, brewer, ...rest }) => [id, rest])));
  });

  it('does not touch an already corrected row when run a second time', async () => {
    await store(NON_BEERS);
    await applyCorrection();
    await env.DB.prepare('UPDATE enriched_beers SET updated_at = 1000').run();

    await applyCorrection();

    const { results } = await env.DB.prepare('SELECT DISTINCT updated_at FROM enriched_beers').all();
    expect(results).toEqual([{ updated_at: 1000 }]);
  });
});

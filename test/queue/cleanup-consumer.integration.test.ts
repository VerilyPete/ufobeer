import { applyD1Migrations, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleCleanupBatch } from '../../src/queue/cleanup';
import type { CleanupMessage, Env } from '../../src/types';
import { CLEANUP_VERSION } from '../../src/constants';

type Beer = { readonly beerName?: string; readonly brewer?: string };

async function seedBeer(id: string, description: string, beer: Beer = {}): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO enriched_beers (id, brew_name, brewer, brew_description_original, description_hash) VALUES (?, ?, ?, ?, ?)'
  ).bind(id, beer.beerName ?? 'Valley Lager', beer.brewer ?? 'Valley Brewing', description, `hash-${id}`).run();
}

function createBatch(id: string, description: string, beer: Beer = {}) {
  const message = {
    body: {
      beerId: id,
      beerName: beer.beerName ?? 'Valley Lager',
      brewer: beer.brewer ?? 'Valley Brewing',
      brewDescription: description,
      descriptionHash: `hash-${id}`,
    },
    ack: vi.fn(),
    retry: vi.fn(),
  };
  return { message, batch: { messages: [message] } as unknown as MessageBatch<CleanupMessage> };
}

function createWorker() {
  const sendBatch = vi.fn().mockResolvedValue(undefined);
  return { sendBatch, worker: { ...env, ENRICHMENT_QUEUE: { sendBatch } } as unknown as Env };
}

async function cleanedRow(id: string) {
  return env.DB.prepare('SELECT brew_description_cleaned, cleanup_source, abv FROM enriched_beers WHERE id = ?')
    .bind(id).first();
}

async function clean(description: string, beer: Beer = {}) {
  await seedBeer('beer-1', description, beer);
  const { message, batch } = createBatch('beer-1', description, beer);
  const { worker, sendBatch } = createWorker();
  await handleCleanupBatch(batch, worker);
  return { row: await cleanedRow('beer-1'), message, sendBatch };
}

describe('description cleanup consumer (real D1)', () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
    await env.DB.prepare('DELETE FROM enriched_beers').run();
  });

  it('applies every permitted fix, records the ABV and acks the message', async () => {
    const { row, message, sendBatch } = await clean('<p>A pleasent ale with Citra,Mosaic hops at 9.2%ABV</p>');
    expect(row).toEqual({
      brew_description_cleaned: 'A pleasant ale with Citra, Mosaic hops at 9.2% ABV.',
      cleanup_source: 'deterministic',
      abv: 9.2,
    });
    expect(message.ack).toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('records an ABV read from the description as enriched from the description with confidence 0.9', async () => {
    await clean('A crisp lager. 4.9% ABV');
    expect(await env.DB.prepare(
      'SELECT abv, confidence, enrichment_source, enrichment_status FROM enriched_beers WHERE id = ?'
    ).bind('beer-1').first()).toEqual({ abv: 4.9, confidence: 0.9, enrichment_source: 'description', enrichment_status: 'enriched' });
  });

  it('stores the description text of a tag whose quoted attribute holds a less-than sign', async () => {
    const { row } = await clean('<a title="IBU < 20">Smooth lager, 5% ABV.</a>');
    expect(row).toEqual({ brew_description_cleaned: 'Smooth lager, 5% ABV.', cleanup_source: 'deterministic', abv: 5 });
  });

  it('stores the text after a tag whose unmatched attribute quote meets an apostrophe', async () => {
    const { row } = await clean("<a title='oops>It's a lager, 5% ABV.</a>");
    expect(row).toEqual({ brew_description_cleaned: "It's a lager, 5% ABV.", cleanup_source: 'deterministic', abv: 5 });
  });

  it('stores a broken-heart emoticon and the ABV after it', async () => {
    const { row } = await clean('A </3 smooth lager, 5% ABV.');
    expect(row).toEqual({ brew_description_cleaned: 'A </3 smooth lager, 5% ABV.', cleanup_source: 'deterministic', abv: 5 });
  });

  it('stores no attribute text when an encoded quote sits inside a quoted attribute', async () => {
    const { row } = await clean('<a title="&quot;Light&quot; < 5% ABV">Smooth lager, 5% ABV.</a>');
    expect(row).toEqual({ brew_description_cleaned: 'Smooth lager, 5% ABV.', cleanup_source: 'deterministic', abv: 5 });
  });

  it('stores both comparison signs of a description that contains no markup', async () => {
    const { row } = await clean('Pours at IBU < 20 and ABV > 5%');
    expect(row?.brew_description_cleaned).toBe('Pours at IBU < 20 and ABV > 5%.');
  });

  it.each([
    ['raw', 'Malt<Hops. Dry hopped with Citra, 6.5% ABV.', 'Malt<Hops. Dry hopped with Citra, 6.5% ABV.'],
    ['encoded', 'Malt &lt;Hops. Dry hopped with Citra, 6.5% ABV.', 'Malt <Hops. Dry hopped with Citra, 6.5% ABV.'],
  ])('stores the whole description and its ABV when a less-than sign, %s, comes before a word that names no element', async (_case, description, cleaned) => {
    const { row } = await clean(description);
    expect(row).toEqual({ brew_description_cleaned: cleaned, cleanup_source: 'deterministic', abv: 6.5 });
  });

  it.each([
    ['Malt<Hops. Dry hopped with Citra, 6.5% ABV. IBU=45.', 'Malt<Hops. Dry hopped with Citra, 6.5% ABV. IBU=45.'],
    ['Malt<Hops. 6.5% ABV, IBU=40.', 'Malt<Hops. 6.5% ABV, IBU=40.'],
    ['Malt<Hops. Dry hopped with Citra. ABV=6.5%', 'Malt<Hops. Dry hopped with Citra. ABV=6.5%.'],
  ])('stores the whole description %j and its ABV when an assignment follows in a later sentence', async (description, cleaned) => {
    const { row } = await clean(description);
    expect(row).toEqual({ brew_description_cleaned: cleaned, cleanup_source: 'deterministic', abv: 6.5 });
  });

  it('stores the whole description and the unqualified ABV when a comparison precedes another percentage', async () => {
    const { row } = await clean('Session IPA (<5% ABV) with <b>Citra</b> hops. 4.2% ABV.');
    expect(row).toEqual({
      brew_description_cleaned: 'Session IPA (<5% ABV) with Citra hops. 4.2% ABV.',
      cleanup_source: 'deterministic',
      abv: 4.2,
    });
  });

  it('stores the ABV after an arrow rather than a later beer\'s ABV', async () => {
    const { row } = await clean('Our IPA -> 6.5% ABV. Try the double at 9% ABV.');
    expect(row).toEqual({
      brew_description_cleaned: 'Our IPA -> 6.5% ABV. Try the double at 9% ABV.',
      cleanup_source: 'deterministic',
      abv: 6.5,
    });
  });

  it('stores no tag opening when a control character hid the tag from the scanner', async () => {
    const { row } = await clean('A hazy IPA <&#1;img src=x onerror=alert(1)');
    expect(row?.brew_description_cleaned).toBe('A hazy IPA.');
  });

  it('queues a beer whose description has no ABV for Perplexity', async () => {
    const { row, sendBatch } = await clean('A crisp, clean pour');
    expect(row).toEqual({ brew_description_cleaned: 'A crisp, clean pour.', cleanup_source: 'deterministic', abv: null });
    expect(sendBatch).toHaveBeenCalledWith([{
      body: { beerId: 'beer-1', beerName: 'Valley Lager', brewer: 'Valley Brewing', descriptionHash: 'hash-beer-1' },
    }]);
  });

  it('never queues a blocklisted beer for Perplexity', async () => {
    const { row, sendBatch } = await clean('Four tasters of our lagers', { beerName: 'Texas Flight' });
    expect(row).toMatchObject({ cleanup_source: 'deterministic' });
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('never queues a Flying Saucer house blend, judged by its brewer, for Perplexity', async () => {
    const { sendBatch } = await clean('Guinness layered on top of a pale ale', { beerName: 'Black & Pale', brewer: 'Brewfusion' });
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('logs every applied fix with the beer ID and never the description', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    await clean('A pleasent ale with Citra,Mosaic hops');
    const entries = info.mock.calls
      .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null))
      .filter(Boolean);
    expect(entries).toContainEqual(expect.objectContaining({
      event: 'cleanup.fixes.applied',
      beerId: 'beer-1',
      edits: [
        { from: 'pleasent', to: 'pleasant' },
        { from: 'Citra,Mosaic', to: 'Citra, Mosaic' },
        { from: 'hops', to: 'hops.' },
      ],
    }));
    expect(JSON.stringify(info.mock.calls)).not.toContain('A pleasent ale');
    info.mockRestore();
  });

  it('never alters the beer name or brewer', async () => {
    const { row } = await clean('Brewed by Pleasent Valley.', { brewer: 'Pleasent Valley Brewing' });
    expect(row).toMatchObject({ brew_description_cleaned: 'Brewed by Pleasent Valley.' });
  });

  it.each([
    ['with an ABV', 'A crisp lager. 4.9% ABV'],
    ['without an ABV', 'A crisp lager'],
  ])('records the cleanup version that produced the text, %s', async (_case, description) => {
    await clean(description);
    const row = await env.DB.prepare('SELECT cleanup_version FROM enriched_beers WHERE id = ?').bind('beer-1').first();
    expect(row).toEqual({ cleanup_version: CLEANUP_VERSION });
  });

  it.each([
    ['with an ABV', 'An old lager. 4.9% ABV'],
    ['without an ABV', 'An old pleasent lager'],
  ])('leaves a row alone when its description changed after the message was sent, %s', async (_case, staleDescription) => {
    await seedBeer('beer-1', 'A newer description');
    await env.DB.prepare('UPDATE enriched_beers SET description_hash = ? WHERE id = ?').bind('hash-newer', 'beer-1').run();
    const { message, batch } = createBatch('beer-1', staleDescription);
    const { worker, sendBatch } = createWorker();

    await handleCleanupBatch(batch, worker);

    expect(await env.DB.prepare(
      'SELECT brew_description_cleaned, cleanup_source, abv, enrichment_status, description_hash FROM enriched_beers WHERE id = ?'
    ).bind('beer-1').first()).toEqual({
      brew_description_cleaned: null,
      cleanup_source: null,
      abv: null,
      enrichment_status: 'pending',
      description_hash: 'hash-newer',
    });
    expect(message.ack).toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it('cleans only the first 3,000 characters of a description', async () => {
    const { row } = await clean(`${'x'.repeat(3000)}y`);
    expect(row).toMatchObject({ brew_description_cleaned: `${'x'.repeat(3000)}.` });
  });

  it('stores the sanitized source unchanged when nothing needs fixing', async () => {
    const { row } = await clean('A crisp &amp; dry finish!');
    expect(row).toMatchObject({ brew_description_cleaned: 'A crisp & dry finish!' });
  });
});

describe('cleanup of a hand-verified row (real D1)', () => {
  beforeEach(async () => {
    await applyD1Migrations(env.DB, env.REAL_MIGRATIONS);
    await env.DB.prepare('DELETE FROM enriched_beers').run();
  });

  const VERIFIED = { abv: 5.1, confidence: 1, enrichment_source: 'manual', enrichment_status: 'skipped' };

  async function seedVerified(id: string, description: string): Promise<void> {
    await seedBeer(id, description);
    await env.DB.prepare(
      'UPDATE enriched_beers SET is_verified = 1, abv = ?, confidence = ?, enrichment_source = ?, enrichment_status = ? WHERE id = ?'
    ).bind(VERIFIED.abv, VERIFIED.confidence, VERIFIED.enrichment_source, VERIFIED.enrichment_status, id).run();
  }

  it.each([
    ['with an ABV', 'A pleasent lager. 4.9% ABV', 'A pleasant lager. 4.9% ABV.'],
    ['without an ABV', 'A pleasent lager', 'A pleasant lager'],
  ])('re-cleans the description %s and keeps the protected fields', async (_case, description, cleaned) => {
    await seedVerified('beer-1', description);
    const { message, batch } = createBatch('beer-1', description);
    const { worker } = createWorker();

    await handleCleanupBatch(batch, worker);

    const row = await env.DB.prepare(
      'SELECT brew_description_cleaned, abv, confidence, enrichment_source, enrichment_status FROM enriched_beers WHERE id = ?'
    ).bind('beer-1').first();
    expect(row).toEqual({ brew_description_cleaned: cleaned, ...VERIFIED });
    expect(message.ack).toHaveBeenCalled();
  });

  it('still records a description ABV on an unverified row with is_verified NULL', async () => {
    await seedBeer('beer-1', 'A lager. 4.9% ABV');
    await env.DB.prepare('UPDATE enriched_beers SET is_verified = NULL WHERE id = ?').bind('beer-1').run();
    const { batch } = createBatch('beer-1', 'A lager. 4.9% ABV');
    const { worker } = createWorker();

    await handleCleanupBatch(batch, worker);

    expect(await env.DB.prepare('SELECT abv, enrichment_source, enrichment_status FROM enriched_beers WHERE id = ?').bind('beer-1').first())
      .toEqual({ abv: 4.9, enrichment_source: 'description', enrichment_status: 'enriched' });
  });
});

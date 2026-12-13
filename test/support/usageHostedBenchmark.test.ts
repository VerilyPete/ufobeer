import { describe, it, expect } from 'vitest';
import { hostedBenchmark } from './usageHostedBenchmark';

describe('hosted benchmark SQL', () => {
  const { seeds, bench } = hostedBenchmark();

  it('has two seed statements for each of the four fixtures', () => {
    expect(seeds.map(({ file }) => file)).toEqual([
      'seed-dense-1.sql', 'seed-dense-2.sql',
      'seed-singletons-unique-versions-1.sql', 'seed-singletons-unique-versions-2.sql',
      'seed-singletons-ten-versions-1.sql', 'seed-singletons-ten-versions-2.sql',
      'seed-weekly-repeaters-1.sql', 'seed-weekly-repeaters-2.sql',
    ]);
  });

  it('leaves no unbound parameter in any batch', () => {
    bench.forEach(({ retention, ratios, breakdown }) =>
      expect(retention.served + retention.refused + ratios.served + ratios.refused + breakdown.served + breakdown.refused).not.toMatch(/\?\d/));
  });

  it('writes the served batch at the row budget and the refused one a row under it, ending yesterday', () => {
    const dense = bench.find(({ fixture }) => fixture === 'dense')?.retention;

    expect(dense?.served).toContain("WHERE day BETWEEN '2040-05-31' AND '2040-06-30' LIMIT 50000 + 1");
    expect(dense?.served).toContain("<= '2040-06-29'");
    expect(dense?.refused).toContain('WHEN n > 49999 THEN 0');
  });

  it('writes the breakdown batch guarded by the row budget', () => {
    const dense = bench.find(({ fixture }) => fixture === 'dense')?.breakdown;

    expect(dense?.served).toContain("WHERE day BETWEEN '2040-05-31' AND '2040-06-30' LIMIT 50000 + 1");
    expect(dense?.refused).toContain('WHEN n > 49999 THEN 0');
  });

  it('writes the ratios batch with ten version scopes', () => {
    expect(bench[0]?.ratios.served).toContain('ORDER BY rank LIMIT 10');
  });

  it('sends each batch as two statements: the count, then the report', () => {
    bench.flatMap(({ retention, ratios, breakdown }) => [retention.served, ratios.served, breakdown.served])
      .forEach((batch) => expect(batch.split(';').filter((sql) => sql.trim() !== '')).toHaveLength(2));
  });
});

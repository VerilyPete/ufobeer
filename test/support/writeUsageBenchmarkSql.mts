import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostedBenchmark } from './usageHostedBenchmark.ts';

/**
 * Vitest global setup for the unit runner. When USAGE_BENCH_SQL_DIR names a
 * directory, writes the hosted benchmark's seed files and bench.json there:
 *
 *   USAGE_BENCH_SQL_DIR=/tmp/bench npm run test:unit -- --run test/support/usageHostedBenchmark.test.ts
 *
 * Does nothing otherwise.
 */
export default function writeUsageBenchmarkSql(): void {
	const dir = process.env.USAGE_BENCH_SQL_DIR;
	if (dir === undefined) {
		return;
	}
	const { seeds, bench } = hostedBenchmark();
	mkdirSync(dir, { recursive: true });
	seeds.forEach(({ file, sql }) => writeFileSync(join(dir, file), sql));
	writeFileSync(join(dir, 'bench.json'), JSON.stringify({ seeds: seeds.map(({ file }) => file), bench }, null, 2));
}

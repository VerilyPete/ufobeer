import type { D1Migration } from 'cloudflare:test';
import type { Env as WorkerEnv } from '../src/types';
import type { QueueConsumerSettings } from './support/queueConsumerSettings';

declare global {
	namespace Cloudflare {
		interface Env extends WorkerEnv {
			/** Full ./migrations chain, available in the non-golden workers-pool run */
			REAL_MIGRATIONS: D1Migration[];
		}
	}
}

declare module 'vitest' {
	interface ProvidedContext {
		/** Every queue consumer's retry settings, from wrangler.jsonc */
		queueConsumers: QueueConsumerSettings[];
		/** Contents of ./schema.sql, compared with the migration chain */
		schemaSql: string;
		/** True when USAGE_BENCH=1: run the 50,000-row usage report benchmark */
		usageBench: boolean;
	}
}

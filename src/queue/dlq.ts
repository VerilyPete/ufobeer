/**
 * DLQ (Dead Letter Queue) consumer for failed enrichment messages.
 *
 * This module handles messages that failed processing in the main enrichment queue
 * and stores them in D1 for admin inspection and replay.
 *
 * @module queue/dlq
 */

import { STILL_CURRENT_SQL, stillCurrentArgs } from '../db/identity';
import type { Env, EnrichmentMessage, CleanupMessage } from '../types';
import { trackDlqConsumer } from '../analytics';
import { MAX_DLQ_CONSUMER_ATTEMPTS } from '../constants';

// MAX_DLQ_CONSUMER_ATTEMPTS now lives in src/constants.ts (imported above)
// as part of the constants consolidation; see its doc comment there for the
// wrangler.jsonc max_retries sync note.

/**
 * Handle a DLQ consumer's terminal failure to store a message: log a loud,
 * distinctly-shaped error when this was the final allowed attempt (so Tail
 * Worker alerting can pick it up), and decide ack vs retry accordingly.
 */
export function handleDlqStoreFailure(
  message: { readonly id: string; readonly attempts: number },
  beerId: string,
  sourceQueue: string,
  requestId: string,
  error: unknown
): 'ack' | 'retry' {
  if (message.attempts < MAX_DLQ_CONSUMER_ATTEMPTS) {
    return 'retry';
  }

  console.error(JSON.stringify({
    level: 'error',
    event: 'dlq.consumer.exhausted',
    messageId: message.id,
    beerId,
    attempts: message.attempts,
    sourceQueue,
    requestId,
    error: error instanceof Error ? error.message : String(error),
    note: 'DLQ consumer exhausted retries storing this message to D1; the platform will drop it with no further dead-letter destination configured.',
    timestamp: Date.now(),
  }));
  return 'ack';
}

/**
 * Truncate a value for logging to avoid bloating log output.
 * @param value - Value to truncate (will be stringified if not a string)
 * @param maxLength - Maximum length before truncation (default 500)
 */
function truncateForLog(value: unknown, maxLength = 500): string {
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (str.length <= maxLength) {
    return str;
  }
  return str.substring(0, maxLength) + '... [truncated]';
}

/**
 * Handle a batch of messages from the beer-enrichment-dlq queue.
 *
 * Each message represents a failed enrichment attempt that exhausted retries
 * in the main enrichment queue. Messages are stored to D1 for admin inspection.
 *
 * @param batch - The batch of messages from the DLQ
 * @param env - Cloudflare Worker environment bindings
 * @param requestId - Request ID for logging correlation
 */
export async function handleDlqBatch(
  batch: MessageBatch<EnrichmentMessage>,
  env: Env,
  requestId: string
): Promise<void> {
  for (const message of batch.messages) {
    const storeStartTime = Date.now();

    try {
      await storeDlqMessage(env.DB, message, batch.queue);
      message.ack();

      // Analytics tracking for DLQ storage
      trackDlqConsumer(env.ANALYTICS, {
        beerId: message.body?.beerId || 'unknown',
        attempts: message.attempts,
        sourceQueue: 'beer-enrichment', // The source queue that sent to DLQ
        success: true,
        durationMs: Date.now() - storeStartTime,
      });

      console.log(JSON.stringify({
        level: 'info',
        event: 'dlq.message.stored',
        messageId: message.id,
        beerId: message.body?.beerId,
        attempts: message.attempts,
        requestId,
        body: truncateForLog(message.body),
        timestamp: Date.now(),
      }));
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'dlq.message.store.failed',
        messageId: message.id,
        beerId: message.body?.beerId,
        error: error instanceof Error ? error.message : String(error),
        requestId,
        timestamp: Date.now(),
      }));

      // Track failed storage attempt
      trackDlqConsumer(env.ANALYTICS, {
        beerId: message.body?.beerId || 'unknown',
        attempts: message.attempts,
        sourceQueue: 'beer-enrichment',
        success: false,
        durationMs: Date.now() - storeStartTime,
        errorType: 'db_write_error',
      });

      // With max_retries: DLQ_CONSUMER_MAX_RETRIES, retry() will requeue
      // the message. On the final allowed attempt, log loudly instead of
      // retrying into what the platform will drop anyway (see
      // handleDlqStoreFailure / MAX_DLQ_CONSUMER_ATTEMPTS above).
      const disposition = handleDlqStoreFailure(
        message,
        message.body?.beerId ?? 'unknown',
        'beer-enrichment-dlq',
        requestId,
        error
      );
      if (disposition === 'ack') {
        message.ack();
      } else {
        message.retry();
      }
    }
  }

  console.log(JSON.stringify({
    level: 'info',
    event: 'dlq.batch.processed',
    processedCount: batch.messages.length,
    requestId,
    timestamp: Date.now(),
  }));
}

/**
 * Store a DLQ message to D1 for admin inspection.
 *
 * Uses UPSERT to handle duplicate message IDs (in case of redelivery).
 *
 * @param db - D1 database binding
 * @param message - The queue message to store
 * @param sourceQueue - The queue name the message came from
 * @param failureReason - Optional reason shown by GET /admin/dlq
 */
export async function storeDlqMessage(
  db: D1Database,
  message: Message<EnrichmentMessage>,
  sourceQueue: string,
  failureReason?: string
): Promise<void> {
  const body = message.body;
  const now = Date.now();

  // Note: failure_count comes from message.attempts
  // This is the number of delivery attempts Cloudflare made before sending to DLQ
  await db.prepare(`
    INSERT INTO dlq_messages (
      message_id, beer_id, beer_name, brewer,
      failed_at, failure_count, source_queue, raw_message, failure_reason, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    ON CONFLICT(message_id) DO UPDATE SET
      failed_at = excluded.failed_at,
      failure_count = excluded.failure_count,
      raw_message = excluded.raw_message,
      failure_reason = COALESCE(excluded.failure_reason, failure_reason),
      status = 'pending'
  `).bind(
    message.id,
    body.beerId,
    body.beerName || null,
    body.brewer || null,
    now,
    message.attempts,
    sourceQueue,
    JSON.stringify(body),
    failureReason ?? null
  ).run();

  // Park the beer as 'failed' so taplist syncs and the cron sweep stop
  // re-queueing it — every requeue of a deterministically-failing beer
  // re-reserves quota and re-calls Perplexity before failing again. Admin
  // replay (handlers/dlq.ts) or a description change (recordSeenBeers)
  // resets it to 'pending'. Parked only while the message still describes
  // the row (pending, not verified, same hash, name and brewer): a late DLQ
  // delivery for an old description must not fail the newer one. The abv
  // guard means a redelivered DLQ message can never clobber a beer that was
  // replayed and successfully enriched. Missing beer rows are a harmless no-op.
  await db.prepare(`
    UPDATE enriched_beers
    SET enrichment_status = 'failed', updated_at = ?
    WHERE ${STILL_CURRENT_SQL} AND abv IS NULL
  `).bind(now, ...stillCurrentArgs(body)).run();
}

/**
 * Handle a batch of messages from the description-cleanup-dlq queue.
 *
 * Each message represents a failed cleanup attempt that exhausted retries.
 * Messages are stored to D1 for admin inspection using the same dlq_messages table.
 *
 * @param batch - The batch of messages from the cleanup DLQ
 * @param env - Cloudflare Worker environment bindings
 * @param requestId - Request ID for logging correlation
 */
export async function handleCleanupDlqBatch(
  batch: MessageBatch<CleanupMessage>,
  env: Env,
  requestId: string
): Promise<void> {
  for (const message of batch.messages) {
    const storeStartTime = Date.now();

    try {
      await storeCleanupDlqMessage(env.DB, message);
      message.ack();

      // Analytics tracking for DLQ storage
      trackDlqConsumer(env.ANALYTICS, {
        beerId: message.body?.beerId || 'unknown',
        attempts: message.attempts,
        sourceQueue: 'description-cleanup',
        success: true,
        durationMs: Date.now() - storeStartTime,
      });

      console.log(JSON.stringify({
        level: 'info',
        event: 'cleanup.dlq.message.stored',
        messageId: message.id,
        beerId: message.body?.beerId,
        attempts: message.attempts,
        requestId,
        body: truncateForLog(message.body),
        timestamp: Date.now(),
      }));
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'cleanup.dlq.message.store.failed',
        messageId: message.id,
        beerId: message.body?.beerId,
        error: error instanceof Error ? error.message : String(error),
        requestId,
        timestamp: Date.now(),
      }));

      trackDlqConsumer(env.ANALYTICS, {
        beerId: message.body?.beerId || 'unknown',
        attempts: message.attempts,
        sourceQueue: 'description-cleanup',
        success: false,
        durationMs: Date.now() - storeStartTime,
        errorType: 'db_write_error',
      });

      const disposition = handleDlqStoreFailure(
        message,
        message.body?.beerId ?? 'unknown',
        'description-cleanup-dlq',
        requestId,
        error
      );
      if (disposition === 'ack') {
        message.ack();
      } else {
        message.retry();
      }
    }
  }

  console.log(JSON.stringify({
    level: 'info',
    event: 'cleanup.dlq.batch.processed',
    processedCount: batch.messages.length,
    requestId,
    timestamp: Date.now(),
  }));
}

/**
 * Store a cleanup DLQ message to D1 for admin inspection.
 */
async function storeCleanupDlqMessage(
  db: D1Database,
  message: Message<CleanupMessage>
): Promise<void> {
  const body = message.body;
  const now = Date.now();

  await db.prepare(`
    INSERT INTO dlq_messages (
      message_id, beer_id, beer_name, brewer,
      failed_at, failure_count, source_queue, raw_message, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    ON CONFLICT(message_id) DO UPDATE SET
      failed_at = excluded.failed_at,
      failure_count = excluded.failure_count,
      raw_message = excluded.raw_message,
      status = 'pending'
  `).bind(
    message.id,
    body.beerId,
    body.beerName || null,
    body.brewer || null,
    now,
    message.attempts,
    'description-cleanup',
    JSON.stringify(body)
  ).run();
}

/**
 * Cleanup Trigger Handler
 *
 * Handles manual cleanup trigger requests from admin endpoints.
 * POST /admin/cleanup/trigger
 *
 * Allows triggering description cleanup for:
 * - Historical beers not on current taplist (mode: 'missing')
 * - Beers cleaned by an older CLEANUP_VERSION, for re-processing (mode: 'all')
 */

import type {
  Env,
  RequestContext,
  TriggerCleanupData,
  CleanupPreview,
  CleanupTriggerValidationResult,
} from '../types';
import { CLEANUP_TRIGGER_CONSTANTS } from '../types';
import { errorResponse } from '../context';
import { queueBeersForCleanup } from '../queue';
import { hashDescription } from '../utils/hash';
import { readBoundedJson, boundedJsonErrorResponse } from '../utils/body';
import { CLEANUP_VERSION, SMALL_JSON_BODY_MAX_BYTES } from '../constants';
import { TriggerCleanupRequestSchema } from '../schemas/request';
import { mapZodIssueToErrorCode, extractZodErrorMessage } from '../schemas/errors';

// ============================================================================
// Types
// ============================================================================

/** Beers never cleaned and not already waiting in the queue. */
const NEVER_CLEANED = `
  brew_description_original IS NOT NULL
  AND brew_description_original != ''
  AND brew_description_cleaned IS NULL
  AND queued_for_cleanup_at IS NULL
`;

/**
 * Beers whose cleaned description came from legacy cleanup (NULL version)
 * or an older version of the rules. Binds CLEANUP_VERSION. A re-cleaned
 * beer stops matching, so repeated limited runs work through the table.
 */
const OUTDATED_CLEANUP = `
  brew_description_original IS NOT NULL
  AND brew_description_original != ''
  AND (cleanup_version IS NULL OR cleanup_version < ?)
`;

type BeerRow = {
  readonly id: string;
  readonly brew_name: string;
  readonly brewer: string | null;
  readonly brew_description_original: string;
};

// ============================================================================
// Request Validation
// ============================================================================

/**
 * Validate cleanup trigger request using TriggerCleanupRequestSchema.
 * Preserves backwards-compatible error codes via mapZodIssueToErrorCode.
 */
export function validateCleanupTriggerRequest(body: unknown): CleanupTriggerValidationResult {
  if (body === null || body === undefined || typeof body !== 'object') {
    return {
      valid: false,
      error: 'Request body must be a JSON object',
      errorCode: 'INVALID_BODY',
    };
  }

  const result = TriggerCleanupRequestSchema.safeParse(body);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    if (!firstIssue) {
      return { valid: false, error: 'Invalid request', errorCode: 'INVALID_REQUEST' };
    }
    const errorCode = mapZodIssueToErrorCode(firstIssue);
    const errorMessage = extractZodErrorMessage(firstIssue);
    return {
      valid: false,
      error: errorMessage,
      errorCode,
    };
  }
  return { valid: true };
}

// ============================================================================
// Helper Functions
// ============================================================================

function cooldownResponse(
  lastRun: number,
  now: number,
  headers: Record<string, string>,
  requestId: string
): Response {
  const retryAfter = Math.max(1, Math.ceil((CLEANUP_TRIGGER_CONSTANTS.COOLDOWN_MS - (now - lastRun)) / 1000));
  // Manual response to put retry_after_seconds inside error object
  // (errorResponse() puts extra fields at root level due to design limitation)
  return Response.json({
    success: false,
    error: {
      message: 'Another cleanup trigger operation is in progress. Please wait.',
      code: 'OPERATION_IN_PROGRESS',
      retry_after_seconds: retryAfter,
    },
    requestId,
  }, { status: 429, headers: { ...headers, 'Retry-After': String(retryAfter) } });
}

async function readLastRun(db: D1Database): Promise<number | null> {
  const current = await db.prepare(
    `SELECT CAST(value AS INTEGER) as last_run FROM system_state WHERE key = ?`
  ).bind(CLEANUP_TRIGGER_CONSTANTS.COOLDOWN_KEY).first<{ last_run: number }>();
  return current?.last_run ?? null;
}

/**
 * Check cooldown and return error response if within window.
 * Returns null if cooldown check passes.
 */
async function checkCooldown(
  db: D1Database,
  headers: Record<string, string>,
  requestId: string
): Promise<Response | null> {
  const now = Date.now();
  const lastRun = await readLastRun(db);
  if (lastRun === null || (now - lastRun) >= CLEANUP_TRIGGER_CONSTANTS.COOLDOWN_MS) {
    return null;
  }
  return cooldownResponse(lastRun, now, headers, requestId);
}

async function claimCooldown(
  db: D1Database,
  headers: Record<string, string>,
  requestId: string
): Promise<Response | null> {
  const now = Date.now();
  const { COOLDOWN_MS, COOLDOWN_KEY } = CLEANUP_TRIGGER_CONSTANTS;
  const claim = await db.prepare(`
    INSERT INTO system_state (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
    WHERE CAST(system_state.value AS INTEGER) <= ?
    RETURNING value
  `).bind(COOLDOWN_KEY, String(now), now, now - COOLDOWN_MS).first<{ value: string }>();
  if (claim !== null) return null;
  return cooldownResponse((await readLastRun(db)) ?? now, now, headers, requestId);
}

/**
 * Get preview counts for mode: 'all' without confirm.
 */
async function getPreviewCounts(db: D1Database): Promise<CleanupPreview> {
  const result = await db.prepare(`
    SELECT COUNT(*) as count FROM enriched_beers
    WHERE ${OUTDATED_CLEANUP}
  `).bind(CLEANUP_VERSION).first<{ count: number }>();

  const total = result?.count ?? 0;

  return {
    beers_would_reset: total,
    beers_total: total,
  };
}

/**
 * Query eligible beers based on mode.
 */
async function queryEligibleBeers(
  db: D1Database,
  mode: 'all' | 'missing',
  limit: number
): Promise<{ beers: BeerRow[]; totalCount: number }> {
  const [where, params] = mode === 'missing'
    ? [NEVER_CLEANED, []]
    : [OUTDATED_CLEANUP, [CLEANUP_VERSION]];

  const [beersResult, countResult] = await Promise.all([
    db.prepare(`
      SELECT id, brew_name, brewer, brew_description_original
      FROM enriched_beers
      WHERE ${where}
      LIMIT ?
    `).bind(...params, limit).all<BeerRow>(),
    db.prepare(`SELECT COUNT(*) as count FROM enriched_beers WHERE ${where}`)
      .bind(...params).first<{ count: number }>(),
  ]);

  return {
    beers: beersResult.results ?? [],
    totalCount: countResult?.count ?? 0,
  };
}

/**
 * Beer with computed description hash for database updates.
 */
type BeerWithHash = {
  readonly id: string;
  readonly brew_description_original: string;
  readonly descriptionHash: string;
};

/**
 * Prepare: store each beer's hash only while its description is still the
 * text this run read, so an obsolete hash never lands over a newer
 * description. Returns the beers whose row matched; only they are sent.
 */
async function prepareHashes(
  db: D1Database,
  beers: readonly BeerWithHash[],
  batchSize: number
): Promise<readonly BeerWithHash[]> {
  const prepared: BeerWithHash[] = [];
  for (let i = 0; i < beers.length; i += batchSize) {
    const chunk = beers.slice(i, i + batchSize);
    const results = await db.batch(chunk.map(beer =>
      db.prepare(
        'UPDATE enriched_beers SET description_hash = ? WHERE id = ? AND brew_description_original IS ?'
      ).bind(beer.descriptionHash, beer.id, beer.brew_description_original)
    ));
    prepared.push(...chunk.filter((_, index) => results[index]?.meta?.changes === 1));
  }
  return prepared;
}

/**
 * Mark sent beers as queued. Guarded on the hash that was sent and on the
 * row still being uncleaned, and never moves the marker backwards: a
 * consumer that already cleaned the row, or a newer description, wins.
 */
function buildMarkStatements(
  db: D1Database,
  beers: readonly BeerWithHash[],
  now: number
): D1PreparedStatement[] {
  return beers.map(beer =>
    db.prepare(`
      UPDATE enriched_beers SET
        queued_for_cleanup_at = MAX(COALESCE(queued_for_cleanup_at, 0), ?)
      WHERE id = ? AND description_hash IS ? AND description_cleaned_at IS NULL
    `).bind(now, beer.id, beer.descriptionHash)
  );
}

// ============================================================================
// Main Handler
// ============================================================================

/**
 * POST /admin/cleanup/trigger - Manually trigger description cleanup
 *
 * Request body:
 * - mode: 'all' | 'missing' (required)
 * - limit: number (1-500, default 500)
 * - dry_run: boolean (default false)
 * - confirm: boolean (required for mode: 'all')
 *
 * Returns stats on beers queued, skipped, and reset.
 */
export async function handleCleanupTrigger(
  request: Request,
  env: Env,
  headers: Record<string, string>,
  reqCtx: RequestContext
): Promise<Response> {
  const operationId = `cleanup-trigger-${Date.now()}`;
  const { MAX_LIMIT, DEFAULT_LIMIT, D1_BATCH_SIZE } = CLEANUP_TRIGGER_CONSTANTS;

  try {
    // 1. Read and parse the bounded request body
    const bodyResult = await readBoundedJson(request, SMALL_JSON_BODY_MAX_BYTES);
    if (!bodyResult.ok) {
      return boundedJsonErrorResponse(bodyResult, reqCtx.requestId, headers);
    }
    const body: unknown = bodyResult.data;

    // 2. Validate request body
    const validation = validateCleanupTriggerRequest(body);
    if (!validation.valid) {
      return errorResponse(
        validation.error!,
        validation.errorCode ?? 'INVALID_PARAMS',
        { requestId: reqCtx.requestId, headers, status: 400 }
      );
    }

    // Parse with schema to get typed data (validation already passed above)
    const request_ = TriggerCleanupRequestSchema.parse(body);
    const limit = Math.min(Math.max(request_.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const dryRun = request_.dry_run ?? false;
    const mode = request_.mode;

    // 3. Check cooldown (skip for dry run)
    if (!dryRun) {
      const cooldownError = await checkCooldown(env.DB, headers, reqCtx.requestId);
      if (cooldownError) return cooldownError;
    }

    // 4. For mode='all' without confirm: return preview (unless dry_run which is safe)
    if (mode === 'all' && !request_.confirm && !dryRun) {
      const preview = await getPreviewCounts(env.DB);
      return Response.json({
        success: false,
        error: {
          message: "mode: 'all' requires confirm: true to prevent accidental data reset",
          code: 'CONFIRMATION_REQUIRED',
        },
        preview,
        requestId: reqCtx.requestId,
      }, { status: 400, headers });
    }

    // 6. Query eligible beers
    let beers: BeerRow[];
    let totalCount: number;
    try {
      const result = await queryEligibleBeers(env.DB, mode, limit);
      beers = result.beers;
      totalCount = result.totalCount;
    } catch (dbError) {
      console.error(`[cleanup-trigger] D1 unavailable:`, dbError);
      return errorResponse(
        'Database temporarily unavailable',
        'DB_UNAVAILABLE',
        { requestId: reqCtx.requestId, headers, status: 503 }
      );
    }

    if (beers.length === 0) {
      const data: TriggerCleanupData = {
        operation_id: operationId,
        beers_queued: 0,
        ...(mode === 'all' ? { beers_reset: 0 } : {}),
        beers_remaining: 0,
        mode,
        dry_run: dryRun,
        skip_reason: 'no_eligible_beers',
      };
      return Response.json({ success: true, data, requestId: reqCtx.requestId }, { headers });
    }

    const remainingCount = Math.max(0, totalCount - beers.length);

    // 8. Dry run - return what would happen without making changes
    if (dryRun) {
      const data: TriggerCleanupData = {
        operation_id: operationId,
        beers_queued: beers.length,
        ...(mode === 'all' ? { beers_reset: beers.length } : {}),
        beers_remaining: remainingCount,
        mode,
        dry_run: true,
      };
      return Response.json({ success: true, data, requestId: reqCtx.requestId }, { headers });
    }

    const claimError = await claimCooldown(env.DB, headers, reqCtx.requestId);
    if (claimError) return claimError;

    // 9. Compute hashes for all beers
    const beersWithHashes: readonly BeerWithHash[] = await Promise.all(
      beers.map(async (beer) => ({
        id: beer.id,
        brew_description_original: beer.brew_description_original,
        descriptionHash: await hashDescription(beer.brew_description_original),
      }))
    );

    // 10. Prepare, send, mark. A row is sent only if its hash was prepared
    // against the description read above, and marked only after its send.
    // A failed send or mark leaves the row eligible for the same mode: a
    // never-cleaned row keeps queued_for_cleanup_at NULL for 'missing', and an
    // outdated row keeps its cleanup_version for 'all'. A duplicate message is
    // harmless because the consumer's write is guarded on the hash.
    const now = Date.now();
    let prepared: readonly BeerWithHash[];
    try {
      prepared = await prepareHashes(env.DB, beersWithHashes, D1_BATCH_SIZE);
    } catch (dbError) {
      console.error(`[cleanup-trigger] D1 unavailable for hash preparation:`, dbError);
      return errorResponse(
        'Database temporarily unavailable',
        'DB_UNAVAILABLE',
        { requestId: reqCtx.requestId, headers, status: 503 }
      );
    }

    const beerById = new Map(beers.map(beer => [beer.id, beer]));
    const beersToQueue = prepared.flatMap(({ id, descriptionHash }) => {
      const beer = beerById.get(id);
      return beer === undefined ? [] : [{
        id,
        brew_name: beer.brew_name,
        brewer: beer.brewer || '',
        brew_description: beer.brew_description_original,
        descriptionHash,
      }];
    });

    const queueResult = await queueBeersForCleanup(env, beersToQueue, reqCtx.requestId);
    const sentSet = new Set(queueResult.queuedIds);
    const statements = buildMarkStatements(env.DB, prepared.filter(beer => sentSet.has(beer.id)), now);

    // Execute in batches (D1 limit)
    try {
      for (let i = 0; i < statements.length; i += D1_BATCH_SIZE) {
        const batch = statements.slice(i, i + D1_BATCH_SIZE);
        await env.DB.batch(batch);
      }
    } catch (dbError) {
      console.error(`[cleanup-trigger] D1 unavailable for batch update:`, dbError);
      return errorResponse(
        'Database temporarily unavailable',
        'DB_UNAVAILABLE',
        { requestId: reqCtx.requestId, headers, status: 503 }
      );
    }

    // 13. Build and return response
    const data: TriggerCleanupData = {
      operation_id: operationId,
      beers_queued: queueResult.queued,
      ...(mode === 'all' ? { beers_reset: queueResult.queued } : {}),
      beers_remaining: remainingCount,
      mode,
      dry_run: false,
    };

    console.log(JSON.stringify({
      event: 'cleanup_trigger_complete',
      operation_id: operationId,
      mode,
      beers_queued: queueResult.queued,
      beers_reset: mode === 'all' ? queueResult.queued : 0,
      request_id: reqCtx.requestId,
    }));

    return Response.json({ success: true, data, requestId: reqCtx.requestId }, { headers });

  } catch (error) {
    console.error('[cleanup-trigger] Error:', error);
    return errorResponse(
      'Failed to trigger cleanup',
      'TRIGGER_ERROR',
      { requestId: reqCtx.requestId, headers, status: 500 }
    );
  }
}

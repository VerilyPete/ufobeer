# Type Safety Hardening: Follow-Up Items

One item remains (blocked on Cloudflare). TDD remediation and cache resilience are complete.

## ~~1. Re-enable `exactOptionalPropertyTypes` in test tsconfig~~

**Status**: Done (f4011ab)

Only 1 violation existed (not ~90 as estimated — that count was
`noUncheckedIndexedAccess` errors). Fixed by omitting
`queued_for_cleanup_at` instead of assigning `undefined` in
`test/handlers/cleanupTrigger.test.ts`. Flag now enabled in
`test/tsconfig.json`, aligned with production config.

`noUncheckedIndexedAccess` remains disabled in test tsconfig (line 7).
Low priority — test code accessing known-length arrays is safe in practice.

---

## 2. Replace `withTimeout` with `AbortSignal.timeout` when CF adds support

**Status**: Blocked on Cloudflare
**File**: `src/queue/cleanupHelpers.ts:31-43`
**Current code**:

```typescript
export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('AI call timeout')), ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}
```

### Problem

`Promise.race` resolves when the timeout fires, but the underlying
`ai.run()` call continues executing in the Workers isolate, burning CPU
time until it completes or the isolate is evicted. There is no way to
cancel the in-flight AI inference.

### Ideal fix

Pass `AbortSignal.timeout(ms)` to `ai.run()`:

```typescript
const result = await env.AI.run(model, inputs, {
  signal: AbortSignal.timeout(AI_TIMEOUT_MS),
});
```

This would cancel the inference server-side, freeing resources immediately.

### Why it's blocked

The CF Workers `AiOptions` type (in `worker-configuration.d.ts`) does not
include a `signal` property. Adding it would cause a compile error under
strict mode. The runtime does not support it either — confirmed by research
(Feb 2026).

### Research findings (Feb 2026)

- `env.AI.run()` still does NOT accept `AbortSignal`. The binding API only
  supports `stream` as an option. This accurately reflects runtime behavior.
- The `workers-ai-provider@3.0.5` (Feb 2025) fixed AbortSignal passthrough,
  but only for the Vercel AI SDK provider (REST API path), not the native
  `env.AI` binding.
- Even if you abort the HTTP connection, the GPU inference likely runs to
  completion. HTTP has no mechanism to tell the server to stop processing.
- **Worker CPU time is NOT consumed while awaiting I/O.** CF bills CPU time,
  not wall-clock time. The current `Promise.race` approach does not actually
  burn CPU budget while waiting on the hanging `ai.run()` promise.

### Workarounds available now

1. **AI Gateway + `cf-aig-request-timeout` header** (best option):
   Infrastructure-level timeout, no code changes needed. Added Feb 2025.
2. **REST API via `fetch()` + `AbortController`**: Properly closes connection
   but requires managing an API token instead of using implicit binding auth.
3. **Vercel AI SDK provider** (v3.0.5+): Passes signal to fetch. Only useful
   if adopting the Vercel AI SDK.

### Current assessment

The current `withTimeout` + `Promise.race` approach is acceptable:
- It returns a timeout response to the caller promptly
- Worker CPU is not consumed during the I/O wait
- The only cost is the GPU inference running to completion server-side,
  which no client-side approach can prevent

Consider AI Gateway if infrastructure-level timeout enforcement is needed.

---

## ~~3. Make cache lookup resilient to D1 failures~~

**Status**: Done (e6c4472)

Implemented in Step 0b of the CI/CD deployment plan. Cache lookup
wrapped in try/catch with `cacheReadSucceeded` guard. Stale fallback
re-calls extracted to `resolveStaleRow` helper. Top-level fetch handler
also wrapped in try/catch (Step 0a). Two tests added.

### Problem

`getCachedTaplist()` is called in the critical path of `handleBeerList` with
no try/catch. If D1 throws (missing table, connection failure, schema
mismatch), the error propagates through the top-level handler and returns a
Cloudflare 1101 error to the client — even though the handler could have
fallen through to a live Flying Saucer fetch.

### Fix

Wrap the cache lookup in try/catch and fall through to live fetch on failure:

```typescript
if (!freshRequested) {
  try {
    cachedRow = await getCachedTaplist(env.DB, storeId);
  } catch (err) {
    logError('cache.read.failed', err, { requestId: reqCtx.requestId, storeId });
    // Fall through to live fetch
  }
  // ... existing TTL check and cache hit logic
}
```

TDD approach: write a test that mocks `getCachedTaplist` to throw, assert
the handler returns a 200 with `source: 'live'` from upstream.

---

### How to check for native support

Periodically run `wrangler types` and check `worker-configuration.d.ts`
for an `AiOptions` type that includes `signal?: AbortSignal`.

### When unblocked

1. Remove `withTimeout` from `cleanupHelpers.ts`
2. Remove `withTimeout` import from `cleanup.ts`
3. Pass `{ signal: AbortSignal.timeout(AI_TIMEOUT_MS) }` to `ai.run()`
4. Delete `test/cleanupHelpers.test.ts` `withTimeout` describe block (no longer needed)
5. Verify all cleanup tests still pass

---

## 4. Maximum stale cache age

**Status**: Future consideration

Consider adding a maximum stale age (e.g., 24 hours) to the stale fallback in
`handleBeerList`. Currently `resolveStaleRow` serves cached data regardless of
age. With the hourly cron, worst-case staleness under normal conditions is ~1
hour, so a 24-hour max would be a safety net for prolonged FS outages.

---

## 5. Mixed drinks and other non-beers stored with an ABV

**Status**: Done 2026-11-29 (found the same day while enabling Charlotte).
`Hummingbird Water` is on the exact-match blocklist, and migration
`0016_clear_non_beer_abv.sql` corrects the six rows below by ID and name.
The one-off correction was chosen over skipping by rule (option 2 below)
because the skip patterns also match real beers that have an ABV
(`Yuengling Flight (CAN)`, `True Anomaly Go Flight IPA`), and a rule-driven
clear would have blanked them. The underlying gap remains: a non-beer looked
up before its rule exists needs the same kind of correction.

A sighting marks a row `skipped` only while it has no ABV
(`src/db/seenBeers.ts`, `planSeen`), so a non-beer that was looked up before
its skip rule existed keeps the ABV and is served with it. Production rows
on 2026-11-29, none hand-verified:

| ID | Name | Brewer | ABV | Source | Last seen | Skip rule today |
|---|---|---|---|---|---|---|
| `7234111` | Hummingbird Water | (blank) | 5 | perplexity | 2026-11-29, both stores | none |
| `22208747` | Black & Tan | unassigned | 4.6 | perplexity | 2026-11-29, Charlotte | placeholder brewer |
| `7227960` | Snake Bite | unassigned | 4.6 | perplexity | 2026-11-29, Charlotte | placeholder brewer |
| `22211937` | Oktoberfest Class SL 3 | Flights | 5.5 | perplexity | 2026-09-25 | placeholder brewer, class pattern |
| `21642006` | $5 Mystery Can (CAN) | various | 6.6 | perplexity | 2026-08-30 | placeholder brewer, mystery pattern |
| `7229407` | Mystery Beer (CAN/BTL) | unassigned | 5.3 | perplexity | 2026-08-30 | placeholder brewer, mystery pattern |

The first three are on a live taplist now, so the app shows an ABV for them.

To fix:

1. Add a rule for `Hummingbird Water`. It has a blank brewer, which is never a
   skip signal, and Sugar Land's other spelling, `Hummingbird H20`, is already
   on the exact-match blocklist.
2. Decide how a row that already has an ABV becomes `skipped` once a rule
   matches it: either a one-off correction of these rows (clear `abv`,
   `confidence` and `enrichment_source`, set `skipped`), or a change so the
   sighting or sweep does it, still leaving hand-verified rows alone. The
   second also covers the next rule added after a lookup.

Found by: unverified rows with an ABV whose brewer is a placeholder or
`Brewfusion`. Rerun it before fixing, since the list will have moved.

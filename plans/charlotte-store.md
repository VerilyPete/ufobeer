# Plan: Enable the Charlotte store (`13888`)

## Goal

A BeerSelector user signed in at the Charlotte, NC Flying Saucer gets the
enriched taplist from `GET /beers?sid=13888`, with ABV on most of the list
before a beta tester visits on 2026-11-30.

## Acceptance criteria

Counts are for the 2026-11-29 snapshot: 179 distinct IDs, of which 10 are
skipped by the rules and 169 are eligible. Recompute both sets at deploy and
keep every saved ID in the denominator, including one that has since left the
list.

- [ ] `GET /beers?sid=13888` with a valid key returns 200 and `storeId: "13888"`.
- [ ] A store that is still not enabled (Raleigh, `13877`) still returns 400
      `Invalid store ID` without calling upstream.
- [ ] A scheduled run refreshes both `13879` and `13888` with a plausible,
      non-zero count each.
- [ ] All 179 Charlotte IDs have a row in production `enriched_beers`.
- [ ] At least 153 of the 169 eligible IDs (90%) are `enriched` or
      `not_found`, and no Charlotte ID has a pending or replaying DLQ entry.
- [ ] An ordinary keyed `GET /beers?sid=13888` returns a numeric
      `enriched_abv` for at least 136 of the 169 eligible IDs (80%). This is
      what the tester sees.
- [ ] The Exa fallback is on in production, so an eligible Charlotte beer is
      `not_found` only when Perplexity and Exa both miss.
- [ ] No BeerSelector release is needed.

The two coverage figures are separate on purpose: a `not_found` counts as
processed but shows the tester nothing.

## What was checked (2026-11-29)

| Fact | Evidence |
|---|---|
| `ENABLED_STORE_IDS` is the only store allowlist | `src/config.ts:19`; read at `src/index.ts:419` (router 400) and `src/handlers/scheduled.ts:196` (cron loop). The handler separately requires digits. Two Codex reviews found no other store gate in `src/`, `wrangler.jsonc` or `contract-test/`. |
| Upstream serves Charlotte in the same shape | `https://fsbs.beerknurd.com/bk-store-json.php?sid=13888` returned 200, 87,621 bytes, `[_, { brewInStock: [...] }]`, same ten fields per beer as `13879`. |
| Size of the list | 179 distinct IDs. 25 are also on Sugar Land's list today, and all 25 match on name, brewer and description. |
| Rows already in production | 70 of the 179 IDs already have a row: 65 `enriched` with an ABV and 5 `skipped`. So 109 rows are new. |
| Most new beers need no Perplexity call | The cleanup consumer reads ABV out of the description (`extractABV`, `src/queue/cleanup.ts:167`) and forwards only the misses to enrichment. Codex ran the consumer locally on today's list and got an ABV for 130 of the 169 eligible beers, leaving about 39 for Perplexity. An estimate, not a ceiling. |
| Quota has room | Production: 0 Perplexity calls today (limit 500), 169 this month (limit 2,000), 0 rows `pending`. Recheck at deploy. |
| Beer rows are shared; only the cache is per-store | `enriched_beers` is keyed by beer ID; `store_taplist_cache` is keyed by `store_id`. No migration. |
| The wire field is `enriched_abv` | `src/handlers/beers.ts:354`. The D1 column is `abv`. The response `source` is `live`, `cache` or `stale`. |
| The app has no store list | `native-ios/Core/AppModel.swift:526` sends the session's `storeId` as `sid` and checks the echoed store on 200. Today a Charlotte session gets the 400 and falls back to the direct Flying Saucer fetch (`AppModel.swift:533-538`). |
| Charlotte's non-beers are already skipped | Ten items carry a placeholder brewer or match the `flight` pattern. |
| The Exa fallback has never run in production | The code is deployed, but `ABV_FALLBACK_ENABLED` is `"false"` in `wrangler.jsonc`, `wrangler secret list` shows no `EXA_API_KEY`, and production holds 0 rows with source `exa`. Either gap alone makes the fallback return a miss (`src/queue/enrichment.ts:221`). |
| The app accepts the `exa` source | BeerSelector `main` advertises it on every request (`EnrichmentService.swift:49,165`). A build without that still gets the ABV; only `enrichment_source` is sent as `null`. |
| Step 1's tests go red then green | Codex ran the three assertions in an isolated copy, before and after the one-line change. |

## Out of scope

- The other ten commented-out stores.
- The cron operating window. It stays noon to 11pm Central, which is 1pm to
  midnight in Charlotte.
- Charlotte-specific promo-glass or beer-class patterns. Today's list has none.
- `Hummingbird Water` (ID `7234111`). It is on both stores' lists with a blank
  brewer, and production already holds it as `enriched`, 5%, source
  `perplexity`. A blocklist entry would not change a row that already has an
  ABV (`src/db/seenBeers.ts:177-184`), so fixing it means a data correction as
  well as a rule. It predates this work and goes to `plans/follow-ups.md`. It
  counts as eligible in the figures above.
- A design for shared beer rows that differ between stores (see Risks).
- Any BeerSelector code change.

## Steps (TDD)

Each step is one commit, green to green. Wait for commit approval after each.

### Step 1: The router accepts Charlotte and the cron refreshes it

**Tests** (RED), written before the config change:

1. `test/handlers/beers.enrichmentSource.integration.test.ts`, in
   `GET /beers store ID checks`: a keyed `GET /beers?sid=13888` with the
   upstream stubbed returns 200, a body with `storeId: '13888'`, and exactly
   one upstream call whose URL ends `?sid=13888`. The file's request helper
   hardcodes Sugar Land, so build the request directly as the existing
   `sid=abc` test does, or give the helper a store parameter. The stub answers
   any URL, so read the called URL before `vi.restoreAllMocks()`.
2. `test/handlers/scheduled.test.ts`: the existing
   `calls refreshTaplistForStore for each store in ENABLED_STORE_IDS` test
   also expects a call with `'13888'`, and exactly two calls.

Both fail today for the right reason: the router returns 400, and the cron
makes one call.

**Control** (passes before and after): `sid=13877` returns 400
`Invalid store ID` with zero upstream calls. The existing `sid=abc` test would
also fail a digits check, so it does not prove the allowlist.

**Implementation**: move `'13888', // Charlotte` from the comment block into
the `ENABLED_STORE_IDS` set in `src/config.ts`, and update the doc comment
that says "Sugar Land only".

**Done when**: `npm run test`, `npm run typecheck`, `npm run typecheck:test`,
`npm run typecheck:contract` and `npm run test:contract` pass.

### Step 2: Turn on the Exa fallback

Decided 2026-11-29: when Perplexity returns `unknown`, use the Exa Untappd
fallback. This is its first production use, and it applies to every store.

**Prerequisite (Pete)**: `wrangler secret put EXA_API_KEY`, then confirm
`wrangler secret list` shows it. Without the secret the flag does nothing and
nothing reports an error.

**Implementation**: set `ABV_FALLBACK_ENABLED` to `"true"` in `wrangler.jsonc`
and update the comment above it. `EXA_DAILY_LIMIT` stays at 50.

**Test**: none new. This is a config value; both settings of the switch are
covered by `test/queue/enrichment-exa.integration.test.ts`.

**Done when**: the full suite passes and the secret is listed.

This ships in the same deploy as step 1, before any Charlotte beer is looked
up. The fallback runs only at the moment Perplexity answers `unknown`; a row
that is already `not_found` waits 24 hours for its retry, which is after the
visit.

### Step 3: Docs

- `AGENTS.md`: which stores are enabled; adding one is a change to
  `ENABLED_STORE_IDS` plus a check of the skip rules against that store's live
  list; stores share `enriched_beers` rows by beer ID.
- `.claude/api-endpoints.md`: it documents `?store_id=1` and an echoed
  `store_id`. The router reads `sid` and returns `storeId`. Correct it.
- `AGENTS.md` again: `ABV_FALLBACK_ENABLED` now defaults to `true`, and the
  rollback floor in `plans/abv-untappd-fallback.md` is live once the first
  `exa` row exists. Update that plan's status line.
- `plans/follow-ups.md`: add the `Hummingbird Water` item.

No test.

### Step 4: Deploy and warm up (production, needs explicit go-ahead)

**Before deploying**

0. Confirm `wrangler secret list` shows `EXA_API_KEY` (step 2).
1. Recheck quota and the `pending` count. Also count `not_found` rows among
   Charlotte's IDs: a Charlotte sighting refreshes the shared `last_seen_at`,
   which can make an old Sugar Land miss eligible for retry again.
2. Re-fetch both live lists. Save two ID files for Charlotte: all distinct IDs,
   and the eligible ones (those `shouldSkipEnrichment` lets through). Every
   later check joins on these files, not on a timestamp, because both stores
   write the same table.
3. Compare Charlotte's name, brewer and description for each shared beer
   against Sugar Land's live list, and against the 70 rows production already
   holds. Save those 70 rows' current values. **If any differs, stop**: see the
   shared-row risk.

**Deploy and seed**

4. Merge to `main` and wait for the deploy workflow to finish. It adds no
   migration.
5. Seed with a keyed `GET https://api.ufobeer.app/beers?sid=13888`. Require
   `storeId: "13888"`, `source: "live"`, and the same IDs as the saved file.
   Note the `requestId`.
   - `source: "cache"` means a cron run or another client got there first,
     and a cache hit records no sightings. Repeat with admin credentials and
     `fresh=true`.
   - `source: "stale"` means upstream failed. Retry later.
   - On a 403, send the same keyed request for `13879` and read the matched
     edge event before touching any WAF rule. A 403 alone does not show that
     the edge inspects `sid`.
6. A 200 does not prove the background writes landed. In Workers Logs, around
   that request:
   - `seen_beers.recorded`: outcome counts sum to 179 with nothing `failed`
     or `stale`. Zero counts are omitted, and the event carries no store or
     request ID, so match it by time. Expect roughly 109 `written`.
   - `queue_cleanup_complete`: `queued` matches the number of new described
     beers, and there is no `queue_cleanup_error`.
     `seen_beers.cleanup_marked` with `complete: true` is not enough on its
     own; it can report complete with nothing sent.

**Drain, then recover what is left**

7. Let the cleanup queue drain. It fills in ABV from descriptions and forwards
   the misses to the enrichment queue, which runs one message at a time.
8. Check per ID, against the saved files:
   ```sql
   SELECT COALESCE(enrichment_status, 'null') AS status, COUNT(*) AS n,
          SUM(abv IS NOT NULL) AS with_abv,
          SUM(brew_description_original IS NOT NULL
              AND brew_description_cleaned IS NULL) AS uncleaned
   FROM enriched_beers WHERE id IN (<IDs>) GROUP BY 1;
   ```
   Run it once with all IDs (the counts must sum to the file's length; a
   shortfall is a missing row) and once with the eligible IDs (for the 90%
   figure). Then check the DLQ by ID, since `GET /admin/dlq` shows only
   the newest 50:
   ```sql
   SELECT beer_id, status, failure_reason FROM dlq_messages
   WHERE beer_id IN (<IDs>) AND status IN ('pending', 'replaying');
   ```
9. Fix what is outstanding according to why:
   - **Missing row**: the enrichment trigger cannot select it. Re-seed with
     the admin `fresh=true` GET and repeat step 6.
   - **Uncleaned description**: repair cleanup first with
     `POST /admin/cleanup/trigger`, `mode: 'missing'`. Do not run the
     enrichment trigger yet; it has no cleanup prerequisite and would spend
     Perplexity calls on beers whose ABV is sitting in the description.
   - **DLQ entry**: read the `failure_reason`, then replay.
   - **`pending` with both queues empty**: `POST /admin/enrich/trigger`
     (JSON content type, API key, `X-Admin-Secret`, body with `limit`). Read
     `data.beers_queued`, `data.skip_reason` and `data.quota`. It selects up
     to 100 rows across all stores in no order, and a `pending` row stays
     `pending` after it is queued, so wait for the queue to empty and re-run
     step 8 before calling again.
   - **`failed`**: outside the trigger's selection. Look at the DLQ entry.
   - **`not_found`**: Perplexity and Exa both missed, or the Exa budget ran
     out. Triggering again does not help; it retries in 24 hours.
9a. Check the fallback itself:
   ```sql
   SELECT COUNT(*) FROM enriched_beers
   WHERE id IN (<eligible IDs>) AND enrichment_source = 'exa';
   SELECT * FROM abv_fallback_limits ORDER BY date DESC LIMIT 1;
   ```
   Zero `exa` rows alongside several `not_found` and a zero call count means
   the fallback is not running: recheck the secret and the deployed var. A
   call count of 50 means the day's budget is spent and later misses went
   straight to `not_found`. Open the first two or three `exa` rows on Untappd
   and confirm the ABV by hand, since this is the matcher's first live run.

**Confirm what the tester will get**

10. The seed cached the un-enriched list for five minutes (`CACHE_TTL_MS`).
    Once step 8 is clean, send an admin `GET /beers?sid=13888&fresh=true` and
    require `source: "live"`. Then send an ordinary keyed GET and count the
    eligible saved IDs with a numeric `enriched_abv`. The cache write runs
    after the response, so if the ordinary GET still shows the old values,
    retry for up to a minute and look for `cache.write.failed`.
11. At the next scheduled run inside operating hours, confirm the cron log
    line for each store shows a non-zero count. A failed refresh logs
    `0 beers refreshed` rather than an error.

### Step 5: Check the app

Sign in to the current BeerSelector build as a visitor at Charlotte. Note the
`fallback=` figure in Settings' performance diagnostics, refresh once, and
confirm it has not increased and that Workers Logs show the app's
`GET /beers?sid=13888` returning 200. Neither a Worker 200 nor ABV on screen
is enough alone: the app can get a 200, fail to decode it and fall back
silently, and ABVs saved earlier survive a refresh.

## Risks

| Risk | Handling |
|---|---|
| A shared beer ID differs between stores | Rows are keyed by beer ID, so the stores share them. The response merges the stored cleaned description and ABV by ID, so one store can be served the other's text or ABV. A changed description also clears the cleaned text and returns the row to `pending`, and with two stores refreshing in turn that can repeat and spend quota. A name or brewer change overwrites the shared identity and keeps the old ABV. All 25 shared IDs match today. Step 4.3 checks before the seed and stops the rollout on any difference. A real fix needs its own design. |
| Retry timing is shared too | Either store's sighting updates `last_seen_at`, so Charlotte can keep a Sugar Land miss inside the seven-day retry window, and the reverse after a rollback. Bounded by the daily quota; counted in step 4.1. |
| Charlotte traffic shares Sugar Land's limits | The per-key rate limit, the pre-auth per-IP limit, both queues and the Perplexity quota are global. One tester does not move these. |
| Perplexity returns `unknown` for small North Carolina breweries | The Exa fallback takes those (step 2). A beer ends `not_found` only if both miss, and is then retried at most daily while recently seen. |
| The Exa fallback's first live run is the day before the visit | It fails safe: a miss or any Exa error marks the row `not_found` and never re-calls Perplexity. Step 4.9a checks it is running and spot-checks its answers. To switch it off, set the var to `"false"` and deploy. |
| Exa's budget is 50 calls a day, shared by all stores | About 39 Charlotte beers reach Perplexity at all, and only its misses reach Exa, so 50 should cover it. Sugar Land's daily `not_found` retries now draw on the same 50. If step 4.9a shows the budget spent, raising `EXA_DAILY_LIMIT` is a one-line change. |
| Background writes fail after a 200 | Steps 4.6 and 4.8 catch it; step 4.9 says how to recover each case. |
| The tester arrives before warm-up finishes | The taplist is still served; a beer not yet enriched has a null ABV, the same as a new tap at Sugar Land. |

## Rollback

Revert the `ENABLED_STORE_IDS` change and deploy. Charlotte GETs return 400
again, the cron stops refreshing the store, and the app goes back to its
direct fallback.

What a revert does not undo:

- Messages already queued still run and still spend quota.
- Charlotte rows stay in the shared table. `pending` rows have no last-seen
  cutoff, so the sweep keeps working through them. A `not_found` row is
  retried while it has been seen in the last seven days, and Sugar Land
  sightings or app syncs of the same ID keep extending that.
- The app's fallback path can still read and sync those IDs through
  `/beers/batch` and `/beers/sync`.
- Any shared row Charlotte changed. Compare against the values saved in step
  3.3, let Sugar Land's sightings and cleanup settle, refresh Sugar Land
  again, and check its ordinary response. One refresh may not be enough.

Leave the shared rows and the cache row in place.

The Exa fallback backs out separately: set `ABV_FALLBACK_ENABLED` to
`"false"` and deploy. Once the first `exa` row exists, never deploy a worker
older than the source negotiation (the rollback floor in
`plans/abv-untappd-fallback.md`); reverting the Charlotte commit does not go
below it.

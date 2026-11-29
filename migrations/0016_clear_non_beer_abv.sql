-- Migration: clear the ABV from non-beers that were looked up before their
-- skip rule existed (plans/follow-ups.md item 5).
--
-- A sighting marks a row 'skipped' only while it has no ABV, so these six
-- mixed drinks, class tickets and mystery cans kept a Perplexity ABV and
-- were served with it. Each is matched on ID and name, so a row whose ID
-- now names another beer is left alone. Hand-verified rows are never
-- changed. Idempotent: a corrected row has no ABV and no longer matches.
--
-- Not done by rule: the skip patterns also match real beers ("Yuengling
-- Flight (CAN)"), whose ABV must stay.
UPDATE enriched_beers
SET abv = NULL,
    confidence = 0.5,
    enrichment_source = NULL,
    enrichment_status = 'skipped',
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE abv IS NOT NULL
  AND is_verified IS NOT 1
  AND (
       (id = '7234111'  AND brew_name = 'Hummingbird Water')
    OR (id = '22208747' AND brew_name = 'Black & Tan')
    OR (id = '7227960'  AND brew_name = 'Snake Bite')
    OR (id = '22211937' AND brew_name = 'Oktoberfest Class SL 3')
    OR (id = '21642006' AND brew_name = '$5 Mystery Can (CAN)')
    OR (id = '7229407'  AND brew_name = 'Mystery Beer (CAN/BTL)')
  );

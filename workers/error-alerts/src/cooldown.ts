// How long to suppress repeat alerts for the same cooldown key after one is sent.
export const COOLDOWN_MS = 5 * 60 * 1000;

// KV entries expire a bit after the cooldown window closes, so a key that
// goes quiet is not held in the namespace forever.
const COOLDOWN_TTL_SECONDS = Math.ceil((COOLDOWN_MS / 1000) * 2);

// The subset of KVNamespace this module needs, restated as plain (rather
// than overloaded) call signatures — narrow on purpose so tests can supply
// a small in-memory fake instead of the full binding surface. A real
// KVNamespace satisfies this structurally, so env.COOLDOWN_KV can be
// passed directly.
export type CooldownStore = {
  readonly get: (key: string) => Promise<string | null>;
  readonly put: (
    key: string,
    value: string,
    options?: { readonly expirationTtl?: number },
  ) => Promise<void>;
};

type CooldownEntry = { readonly lastSent: number; readonly suppressedCount: number };

export type CooldownResult = {
  readonly shouldSend: boolean;
  readonly suppressedCount: number;
  // True when the durable store was unavailable and this result came from
  // the in-isolate fallback below instead.
  readonly degraded: boolean;
};

function storageKey(key: string): string {
  return `cooldown:${key}`;
}

function parseEntry(raw: string | null): CooldownEntry | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as CooldownEntry).lastSent === 'number' &&
      typeof (parsed as CooldownEntry).suppressedCount === 'number'
    ) {
      return parsed as CooldownEntry;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// In-isolate tier
//
// Every decision is also recorded in a module-global Map. It is per-isolate
// and per-Cloudflare-location, so it does not replace KV, but it means a
// rejected KV write (KV allows one write per second per key) or an
// unavailable KV can never turn a suppressed alert back into a send within
// this isolate. When KV cannot be read at all, the Map alone still bounds
// volume to roughly one alert per warm isolate per window, rather than
// either suppressing every alert (silencing the channel during exactly the
// kind of incident that motivates it) or sending unbounded ones.
// ---------------------------------------------------------------------------

export const MAX_TRACKED_KEYS = 1000;

type OverflowSender = { readonly key: string; readonly lastSent: number };

type OverflowState = { readonly sender: OverflowSender | undefined; readonly entry: CooldownEntry };

const isolateState = new Map<string, CooldownEntry>();
let overflowState: OverflowState | undefined;

export function resetFallbackForTesting(): void {
  isolateState.clear();
  overflowState = undefined;
}

function isExpired(entry: CooldownEntry, now: number): boolean {
  return now - entry.lastSent >= COOLDOWN_MS;
}

function evictExpired(now: number): void {
  [...isolateState]
    .filter(([, entry]) => isExpired(entry, now))
    .forEach(([key]) => isolateState.delete(key));
}

function canTrack(key: string, now: number): boolean {
  if (isolateState.has(key) || isolateState.size < MAX_TRACKED_KEYS) return true;
  evictExpired(now);
  return isolateState.size < MAX_TRACKED_KEYS;
}

function localEntry(key: string, tracked: boolean): CooldownEntry | undefined {
  if (!tracked) return overflowState?.entry;
  const own = isolateState.get(key);
  const sender = overflowState?.sender;
  if (own !== undefined || sender?.key !== key) return own;
  return { lastSent: sender.lastSent, suppressedCount: 0 };
}

function recordLocal(options: {
  readonly key: string;
  readonly tracked: boolean;
  readonly sent: boolean;
  readonly entry: CooldownEntry;
}): void {
  const { key, tracked, sent, entry } = options;
  if (tracked) {
    isolateState.set(key, entry);
    return;
  }
  const sender = sent ? { key, lastSent: entry.lastSent } : overflowState?.sender;
  overflowState = { sender, entry };
}

export function trackedKeyCountForTesting(): number {
  return isolateState.size;
}

const STORE_UNAVAILABLE = Symbol('store-unavailable');

async function readStoredEntry(
  store: CooldownStore,
  storedKey: string,
): Promise<CooldownEntry | null | typeof STORE_UNAVAILABLE> {
  try {
    return parseEntry(await store.get(storedKey));
  } catch (err) {
    console.error('Cooldown store read failed; using in-isolate cooldown', err);
    return STORE_UNAVAILABLE;
  }
}

async function writeSend(store: CooldownStore, storedKey: string, now: number): Promise<boolean> {
  try {
    await store.put(storedKey, JSON.stringify({ lastSent: now, suppressedCount: 0 }), {
      expirationTtl: COOLDOWN_TTL_SECONDS,
    });
    return true;
  } catch (err) {
    console.error('Cooldown store write failed; cooldown held in-isolate only', err);
    return false;
  }
}

function latestSend(entries: ReadonlyArray<CooldownEntry | null | undefined>): number | null {
  const sends = entries.flatMap((entry) => (entry ? [entry.lastSent] : []));
  return sends.length === 0 ? null : Math.max(...sends);
}

/**
 * Checks whether an alert for `key` should be sent, backed by a durable KV
 * store so the cooldown holds across isolates and Cloudflare locations —
 * Tail Workers run per-isolate and per-location, so an in-memory Map only
 * ever holds the cooldown within one warm isolate.
 *
 * KV is written only when an alert is sent, never while one is suppressed,
 * so a suppressed burst costs no KV writes. The number of suppressed alerts
 * reported in the next email is counted in-isolate.
 *
 * Degrades rather than fails safe-by-silence: if the KV read throws, this
 * uses the in-isolate cooldown above instead of suppressing outright. A KV
 * outage plausibly correlates with the kind of broader incident these
 * alerts exist to report, so going silent is worse than the flooding risk
 * this module defends against.
 */
export async function checkCooldown(
  store: CooldownStore,
  key: string,
  now: number = Date.now(),
): Promise<CooldownResult> {
  const storedKey = storageKey(key);
  const stored = await readStoredEntry(store, storedKey);
  const readFailed = stored === STORE_UNAVAILABLE;
  const tracked = canTrack(key, now);
  const local = localEntry(key, tracked);
  const lastSent = latestSend([readFailed ? null : stored, local]);

  if (lastSent !== null && now - lastSent < COOLDOWN_MS) {
    const suppressedCount = (local?.suppressedCount ?? 0) + 1;
    recordLocal({ key, tracked, sent: false, entry: { lastSent, suppressedCount } });
    return { shouldSend: false, suppressedCount, degraded: readFailed };
  }

  recordLocal({ key, tracked, sent: true, entry: { lastSent: now, suppressedCount: 0 } });
  const written = readFailed ? false : await writeSend(store, storedKey, now);
  return { shouldSend: true, suppressedCount: local?.suppressedCount ?? 0, degraded: !written };
}

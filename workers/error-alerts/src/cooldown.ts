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

type LocalEntry = CooldownEntry & { readonly unpersistedSend: number | undefined };

type OverflowSender = {
  readonly key: string;
  readonly lastSent: number;
  readonly unpersistedSend: number | undefined;
};

type OverflowState = { readonly sender: OverflowSender | undefined; readonly entry: CooldownEntry };

const isolateState = new Map<string, LocalEntry>();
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

function senderFor(key: string): OverflowSender | undefined {
  const sender = overflowState?.sender;
  return sender?.key === key ? sender : undefined;
}

function localEntry(key: string, tracked: boolean): LocalEntry | undefined {
  const sender = senderFor(key);
  if (!tracked) {
    const shared = overflowState?.entry;
    return shared === undefined ? undefined : { ...shared, unpersistedSend: sender?.unpersistedSend };
  }
  const own = isolateState.get(key);
  if (own !== undefined || sender === undefined) return own;
  return { lastSent: sender.lastSent, suppressedCount: 0, unpersistedSend: sender.unpersistedSend };
}

function nextSender(options: {
  readonly key: string;
  readonly sent: boolean;
  readonly entry: LocalEntry;
}): OverflowSender | undefined {
  const { key, sent, entry } = options;
  if (sent) return { key, lastSent: entry.lastSent, unpersistedSend: entry.unpersistedSend };
  const previous = overflowState?.sender;
  if (previous?.key !== key) return previous;
  return { ...previous, unpersistedSend: entry.unpersistedSend };
}

function recordLocal(options: {
  readonly key: string;
  readonly tracked: boolean;
  readonly sent: boolean;
  readonly entry: LocalEntry;
}): void {
  const { key, tracked, entry } = options;
  if (tracked) {
    isolateState.set(key, entry);
    return;
  }
  overflowState = {
    sender: nextSender(options),
    entry: { lastSent: entry.lastSent, suppressedCount: entry.suppressedCount },
  };
}

export function trackedKeyCountForTesting(): number {
  return isolateState.size;
}

const STORE_UNAVAILABLE = Symbol('store-unavailable');

type StoredRead = CooldownEntry | null | typeof STORE_UNAVAILABLE;

async function readStoredEntry(store: CooldownStore, storedKey: string): Promise<StoredRead> {
  try {
    return parseEntry(await store.get(storedKey));
  } catch (err) {
    console.error('Cooldown store read failed; using in-isolate cooldown', err);
    return STORE_UNAVAILABLE;
  }
}

async function writeSend(store: CooldownStore, storedKey: string, sentAt: number): Promise<boolean> {
  try {
    await store.put(storedKey, JSON.stringify({ lastSent: sentAt, suppressedCount: 0 }), {
      expirationTtl: COOLDOWN_TTL_SECONDS,
    });
    return true;
  } catch (err) {
    console.error('Cooldown store write failed; cooldown held in-isolate only', err);
    return false;
  }
}

function sendToPersist(options: {
  readonly unpersistedSend: number | undefined;
  readonly stored: StoredRead;
  readonly now: number;
}): number | undefined {
  const { unpersistedSend, stored, now } = options;
  if (unpersistedSend === undefined || stored === STORE_UNAVAILABLE) return undefined;
  if (now - unpersistedSend >= COOLDOWN_MS) return undefined;
  if (stored !== null && stored.lastSent >= unpersistedSend) return undefined;
  return unpersistedSend;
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
 * KV is written when an alert is sent. While one is suppressed, KV is
 * written at most once: when a send this isolate made could not be stored
 * (KV unreadable or the write rejected) and KV is readable again without
 * it, the original send time is stored so other isolates see the cooldown.
 * The number of suppressed alerts reported in the next email is counted
 * in-isolate.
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
    const toPersist = sendToPersist({ unpersistedSend: local?.unpersistedSend, stored, now });
    const unpersistedSend = readFailed ? local?.unpersistedSend : undefined;
    recordLocal({ key, tracked, sent: false, entry: { lastSent, suppressedCount, unpersistedSend } });
    if (toPersist !== undefined) await writeSend(store, storedKey, toPersist);
    return { shouldSend: false, suppressedCount, degraded: readFailed };
  }

  recordLocal({
    key,
    tracked,
    sent: true,
    entry: { lastSent: now, suppressedCount: 0, unpersistedSend: now },
  });
  const written = readFailed ? false : await writeSend(store, storedKey, now);
  return { shouldSend: true, suppressedCount: local?.suppressedCount ?? 0, degraded: !written };
}

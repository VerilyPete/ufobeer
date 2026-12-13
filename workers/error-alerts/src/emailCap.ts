import { COOLDOWN_MS, type CooldownStore } from './cooldown';

// Hard backstop on total alert-email volume, independent of and applied
// underneath the per-error-key cooldown in cooldown.ts. The per-key
// cooldown alone does not bound total volume: each *distinct* cooldown key
// (outcome + exception name) gets its own independent budget, so an
// attacker or incident that provokes many distinct error identities could
// otherwise still flood the mailbox — just one email per identity instead
// of one per identical error. This caps the total regardless of how many
// distinct keys are behind it.
//
// Small on purpose — this worker's job is a handful of alerts per window,
// not a feed.
export const MAX_EMAILS_PER_WINDOW = 3;

// Reuse the cooldown's store shape and window size — one alerting cadence,
// not a second magic number to keep in sync.
export type EmailCapStore = CooldownStore;

const CAP_KEY = 'email-cap:window';

type WindowState = { readonly windowStart: number; readonly count: number; readonly resetsOnWrite?: true };

export type EmailCapResult = {
  readonly allowed: boolean;
  // True when the durable store was unavailable and this result came from
  // the in-isolate fallback below instead.
  readonly degraded: boolean;
};

function wholeCount(count: number): number {
  const allowedSends = Array.from({ length: MAX_EMAILS_PER_WINDOW }).reduce<{ readonly value: number; readonly sends: number }>(
    (progress) => (progress.value < MAX_EMAILS_PER_WINDOW ? { value: progress.value + 1, sends: progress.sends + 1 } : progress),
    { value: count, sends: 0 },
  ).sends;
  return MAX_EMAILS_PER_WINDOW - allowedSends;
}

function validWindow(parsed: unknown): WindowState | null {
  if (typeof parsed !== 'object' || parsed === null) return null;
  if (!('windowStart' in parsed) || !('count' in parsed)) return null;
  const { windowStart, count } = parsed;
  if (typeof windowStart !== 'number' || Number.isNaN(windowStart) || typeof count !== 'number') return null;
  if (count === -Infinity) return { windowStart, count: wholeCount(count), resetsOnWrite: true };
  return { windowStart, count: wholeCount(count) };
}

function parseState(raw: string | null): WindowState | null {
  if (raw === null) return null;
  try {
    return validWindow(JSON.parse(raw));
  } catch {
    return null;
  }
}

// In-isolate state. localWindow counts this isolate's own reservations in a
// window only this isolate starts; observedWindows holds every still-open KV
// window this isolate has read or written, plus its own sends in each;
// degradedWindow counts the sends this isolate made while KV failed (a read
// or a write), in a window the first of them opened, exactly as the
// fallback counter on main did; unstoredSends are this isolate's sends that
// KV does not hold yet. When KV is read and its window has room, the
// reservation is written to KV as on main, together with every unstored
// send made since that window started, so KV never holds fewer sends than
// main's would. The isolate's own limits can refuse it then only while it
// has unstored sends to write back in their place; otherwise a refusal
// would leave KV short of main's count and let other isolates send more.
// When the read or the write fails, a send must fit every in-isolate
// window, so a KV error can never raise the number of emails this isolate
// sends in a window. Only the window KV currently holds is written back,
// or, when KV holds none, a new window starting now, as on main; other
// observed windows stay local-only constraints until they expire. At most
// MAX_REMEMBERED_WINDOWS observed windows are kept: one that a newer, at
// least as full window outlasts is dropped, and past the bound the fullest
// are kept. A stored window that starts in the future keeps its stored
// start in KV and counts against the cap whenever it is read, as on main;
// locally it is remembered from when this isolate first read it, for one
// window, however often it is read again. When KV cannot be read at all,
// this state alone bounds volume — same rationale as cooldown.ts's
// in-isolate tier.
let localWindow: WindowState | undefined;
let degradedWindow: WindowState | undefined;
let observedWindows: ReadonlyArray<WindowState> = [];

type FutureAnchor = { readonly storedStart: number; readonly firstSeen: number };

let futureAnchors: ReadonlyArray<FutureAnchor> = [];

type UnstoredSend = { readonly at: number };

let unstoredSends: ReadonlyArray<UnstoredSend> = [];

export const MAX_REMEMBERED_WINDOWS = MAX_EMAILS_PER_WINDOW;

export function rememberedWindowCountForTesting(): number {
  return observedWindows.length;
}

export function resetFallbackForTesting(): void {
  localWindow = undefined;
  degradedWindow = undefined;
  observedWindows = [];
  futureAnchors = [];
  unstoredSends = [];
}

const STORE_UNAVAILABLE = Symbol('store-unavailable');

const CAP_TTL_SECONDS = Math.ceil((COOLDOWN_MS / 1000) * 2);

async function readStoredState(store: EmailCapStore): Promise<WindowState | null | typeof STORE_UNAVAILABLE> {
  try {
    return parseState(await store.get(CAP_KEY));
  } catch (err) {
    console.error('Email-cap store read failed; using in-isolate cap', err);
    return STORE_UNAVAILABLE;
  }
}

function serialised(options: { readonly state: WindowState; readonly replacing: WindowState | null }): string {
  if (options.replacing?.resetsOnWrite !== true) return JSON.stringify(options.state);
  return JSON.stringify({ windowStart: options.state.windowStart, count: Number.NEGATIVE_INFINITY + 1 });
}

async function writeState(options: {
  readonly store: EmailCapStore;
  readonly state: WindowState;
  readonly replacing: WindowState | null;
}): Promise<boolean> {
  try {
    await options.store.put(CAP_KEY, serialised(options), { expirationTtl: CAP_TTL_SECONDS });
    return true;
  } catch (err) {
    console.error('Email-cap store write failed; cap held in-isolate only', err);
    return false;
  }
}

function openWindow(state: WindowState | null | undefined, now: number): WindowState | null {
  if (!state || now - state.windowStart >= COOLDOWN_MS) return null;
  return state;
}

function anchorsAfterRead(stored: WindowState | null, now: number): ReadonlyArray<FutureAnchor> {
  const current = futureAnchors.filter((anchor) => now - anchor.storedStart < COOLDOWN_MS);
  if (stored === null || stored.windowStart <= now) return current;
  if (current.some((anchor) => anchor.storedStart === stored.windowStart)) return current;
  return [...current, { storedStart: stored.windowStart, firstSeen: now }].slice(-MAX_REMEMBERED_WINDOWS);
}

function localStart(storedStart: number): number {
  return futureAnchors.find((anchor) => anchor.storedStart === storedStart)?.firstSeen ?? storedStart;
}

function localView(stored: WindowState | null): WindowState | null {
  return stored === null ? null : { windowStart: localStart(stored.windowStart), count: stored.count };
}

function cappedCount(window: WindowState): number {
  return Math.min(window.count, MAX_EMAILS_PER_WINDOW);
}

function withoutDominated(windows: ReadonlyArray<WindowState>): ReadonlyArray<WindowState> {
  const newestFirst = [...windows].sort((a, b) => b.windowStart - a.windowStart);
  const kept: WindowState[] = [];
  newestFirst.forEach((window) => {
    const newer = kept[kept.length - 1];
    if (newer === undefined || cappedCount(window) > cappedCount(newer)) kept.push(window);
  });
  return kept;
}

function strictest(windows: ReadonlyArray<WindowState>): ReadonlyArray<WindowState> {
  if (windows.length <= MAX_REMEMBERED_WINDOWS) return windows;
  return [...windows]
    .sort((a, b) => cappedCount(b) - cappedCount(a) || b.windowStart - a.windowStart)
    .slice(0, MAX_REMEMBERED_WINDOWS);
}

function openWindows(states: ReadonlyArray<WindowState | null | undefined>, now: number): ReadonlyArray<WindowState> {
  const byStart = new Map<number, WindowState>();
  states.forEach((state) => {
    const open = openWindow(state, now);
    const known = open === null ? undefined : byStart.get(open.windowStart);
    if (open !== null && (known === undefined || open.count > known.count)) byStart.set(open.windowStart, open);
  });
  return strictest(withoutDominated([...byStart.values()]));
}

function recordUnstored(now: number): void {
  unstoredSends = [...unstoredSends.filter((send) => now - send.at < COOLDOWN_MS), { at: now }];
}

function forgetUnstored(sends: ReadonlyArray<UnstoredSend>): void {
  unstoredSends = unstoredSends.filter((send) => !sends.includes(send));
}

function unstoredIn(live: WindowState | null, now: number): ReadonlyArray<UnstoredSend> {
  if (live === null) return [];
  return unstoredSends.filter((send) => send.at >= live.windowStart && now - send.at < COOLDOWN_MS);
}

function withSends(state: WindowState | null, sends: number): WindowState | null {
  return state === null ? null : { windowStart: state.windowStart, count: state.count + sends };
}

function isExhausted(state: WindowState | null): boolean {
  return state !== null && state.count >= MAX_EMAILS_PER_WINDOW;
}

function withReservation(state: WindowState | null, now: number): WindowState {
  return state === null ? { windowStart: now, count: 1 } : { windowStart: state.windowStart, count: state.count + 1 };
}

/**
 * Reserves one slot in the rolling email-volume window and reports whether
 * this send is allowed. Call only once cooldown.ts has already approved
 * the send — this counts actual emails, not suppressed attempts.
 *
 * Degrades to the in-isolate counter on a durable-store failure, for the
 * same reason cooldown.ts does: silence is worse than a slightly looser
 * bound during exactly the kind of incident this exists to report.
 */
export async function reserveEmailSlot(store: EmailCapStore, now: number = Date.now()): Promise<EmailCapResult> {
  const read = await readStoredState(store);
  if (read === STORE_UNAVAILABLE) return reserveWithoutStore(now);
  return reserveWithStore(store, read, now);
}

function reserveWithoutStore(now: number): EmailCapResult {
  const known = openWindows(observedWindows, now);
  const local = openWindow(localWindow, now);
  const degraded = openWindow(degradedWindow, now);
  observedWindows = known;

  if ([...known, local, degraded].some(isExhausted)) {
    return { allowed: false, degraded: true };
  }

  localWindow = withReservation(local, now);
  degradedWindow = withReservation(degraded, now);
  observedWindows = known.map((window) => withReservation(window, now));
  recordUnstored(now);
  return { allowed: true, degraded: true };
}

type LocalState = { readonly local: WindowState | undefined; readonly observed: ReadonlyArray<WindowState> };

async function storeUnstored(options: {
  readonly store: EmailCapStore;
  readonly live: WindowState | null;
  readonly pending: ReadonlyArray<UnstoredSend>;
}): Promise<void> {
  const reconciled = withSends(options.live, options.pending.length);
  if (reconciled !== null && (await writeState({ store: options.store, state: reconciled, replacing: options.live }))) {
    forgetUnstored(options.pending);
  }
}

async function reserveWithStore(store: EmailCapStore, read: WindowState | null, now: number): Promise<EmailCapResult> {
  const live = openWindow(read, now);
  futureAnchors = anchorsAfterRead(live, now);
  const known = openWindows([localView(live), ...observedWindows], now);
  const local = openWindow(localWindow, now);
  observedWindows = known;

  if (isExhausted(live)) {
    return { allowed: false, degraded: false };
  }

  const pending = unstoredIn(live, now);
  const locallyFull = [...known, local].some(isExhausted);
  if (locallyFull && pending.length > 0) {
    await storeUnstored({ store, live, pending });
    return { allowed: false, degraded: false };
  }

  const before: LocalState = { local: localWindow, observed: known };
  localWindow = withReservation(local, now);
  const reserved = known.map((window) => withReservation(window, now));
  observedWindows = openWindows([localView(withReservation(live, now)), ...reserved], now);
  const after: LocalState = { local: localWindow, observed: observedWindows };
  const next = withReservation(withSends(live, pending.length), now);

  if (await writeState({ store, state: next, replacing: live })) {
    forgetUnstored(pending);
    observedWindows = openWindows([localView(next), ...observedWindows], now);
    return { allowed: true, degraded: false };
  }
  return reserveAfterFailedWrite({ now, before, after, locallyFull });
}

function reserveAfterFailedWrite(options: {
  readonly now: number;
  readonly before: LocalState;
  readonly after: LocalState;
  readonly locallyFull: boolean;
}): EmailCapResult {
  const degraded = openWindow(degradedWindow, options.now);
  if (!options.locallyFull && !isExhausted(degraded)) {
    degradedWindow = withReservation(degraded, options.now);
    recordUnstored(options.now);
    return { allowed: true, degraded: true };
  }

  if (localWindow === options.after.local) localWindow = options.before.local;
  if (observedWindows === options.after.observed) observedWindows = options.before.observed;
  return { allowed: false, degraded: true };
}

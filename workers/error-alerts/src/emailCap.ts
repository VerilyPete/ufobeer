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

type WindowState = { readonly windowStart: number; readonly count: number };

export type EmailCapResult = {
  readonly allowed: boolean;
  // True when the durable store was unavailable and this result came from
  // the in-isolate fallback below instead.
  readonly degraded: boolean;
};

function parseState(raw: string | null): WindowState | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as WindowState).windowStart === 'number' &&
      typeof (parsed as WindowState).count === 'number'
    ) {
      return parsed as WindowState;
    }
    return null;
  } catch {
    return null;
  }
}

// In-isolate counter. Every reservation is recorded here as well as in KV,
// and the busier of the two counts decides, so a rejected KV write can never
// raise the number of emails this isolate sends in a window. When KV cannot
// be read at all, this counter alone bounds volume — same rationale as
// cooldown.ts's in-isolate tier.
const isolateWindow = new Map<string, WindowState>();

export function resetFallbackForTesting(): void {
  isolateWindow.clear();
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

async function writeState(store: EmailCapStore, state: WindowState): Promise<boolean> {
  try {
    await store.put(CAP_KEY, JSON.stringify(state), { expirationTtl: CAP_TTL_SECONDS });
    return true;
  } catch (err) {
    console.error('Email-cap store write failed; cap held in-isolate only', err);
    return false;
  }
}

function busiestOpenWindow(
  states: ReadonlyArray<WindowState | null | undefined>,
  now: number,
): WindowState | null {
  return states.reduce<WindowState | null>((busiest, state) => {
    if (!state || now - state.windowStart >= COOLDOWN_MS) return busiest;
    return busiest === null || state.count > busiest.count ? state : busiest;
  }, null);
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
  const stored = await readStoredState(store);
  const readFailed = stored === STORE_UNAVAILABLE;
  const current = busiestOpenWindow([readFailed ? null : stored, isolateWindow.get(CAP_KEY)], now);

  if (current !== null && current.count >= MAX_EMAILS_PER_WINDOW) {
    return { allowed: false, degraded: readFailed };
  }

  const next: WindowState =
    current === null ? { windowStart: now, count: 1 } : { windowStart: current.windowStart, count: current.count + 1 };
  isolateWindow.set(CAP_KEY, next);
  const written = readFailed ? false : await writeState(store, next);
  return { allowed: true, degraded: !written };
}

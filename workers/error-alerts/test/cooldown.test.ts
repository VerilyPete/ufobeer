import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  checkCooldown,
  resetFallbackForTesting,
  trackedKeyCountForTesting,
  COOLDOWN_MS,
  MAX_TRACKED_KEYS,
  type CooldownStore,
} from '../src/cooldown';

// ---------------------------------------------------------------------------
// Fake KV store
// ---------------------------------------------------------------------------

function makeFakeStore(): CooldownStore & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async get(key: string) {
      return data.get(key) ?? null;
    },
    async put(key: string, value: string) {
      data.set(key, typeof value === 'string' ? value : String(value));
    },
  };
}

function makeThrowingStore(): CooldownStore {
  return {
    get: async () => {
      throw new Error('KV unavailable');
    },
    put: async () => {
      throw new Error('KV unavailable');
    },
  };
}

beforeEach(() => {
  resetFallbackForTesting();
});

// ---------------------------------------------------------------------------
// checkCooldown — healthy KV
// ---------------------------------------------------------------------------

describe('checkCooldown', () => {
  it('returns shouldSend: true, degraded: false on first call for a key', async () => {
    const store = makeFakeStore();
    const result = await checkCooldown(store, 'error:TypeError');
    expect(result.shouldSend).toBe(true);
    expect(result.degraded).toBe(false);
  });

  it('suppresses a second alert within the cooldown window', async () => {
    const store = makeFakeStore();
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);
    const second = await checkCooldown(store, 'error:TypeError', now + 1000);
    expect(second.shouldSend).toBe(false);
  });

  it('allows a new alert once the cooldown window expires', async () => {
    const store = makeFakeStore();
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);
    const later = await checkCooldown(store, 'error:TypeError', now + COOLDOWN_MS + 1);
    expect(later.shouldSend).toBe(true);
  });

  it('tracks independent cooldowns per key', async () => {
    const store = makeFakeStore();
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);
    const other = await checkCooldown(store, 'error:RangeError', now + 1000);
    expect(other.shouldSend).toBe(true);
  });

  it('persists state through the store so a fresh call sees prior suppressions', async () => {
    const store = makeFakeStore();
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);
    await checkCooldown(store, 'error:TypeError', now + 1000);
    await checkCooldown(store, 'error:TypeError', now + 2000);
    const result = await checkCooldown(store, 'error:TypeError', now + COOLDOWN_MS + 1);
    expect(result.shouldSend).toBe(true);
    expect(result.suppressedCount).toBe(2);
  });

  it('resets the suppressed count once a new window starts', async () => {
    const store = makeFakeStore();
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);
    await checkCooldown(store, 'error:TypeError', now + 1000);
    await checkCooldown(store, 'error:TypeError', now + COOLDOWN_MS + 1);
    const result = await checkCooldown(store, 'error:TypeError', now + COOLDOWN_MS + 2000);
    expect(result.shouldSend).toBe(false);
    expect(result.suppressedCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// checkCooldown — durable store failure: degrade, don't silence
// ---------------------------------------------------------------------------

describe('checkCooldown: durable store failure', () => {
  it('still allows the alert (degraded), rather than suppressing it, on a KV failure', async () => {
    const store = makeThrowingStore();
    const result = await checkCooldown(store, 'error:TypeError');
    expect(result.shouldSend).toBe(true);
    expect(result.degraded).toBe(true);
  });

  it('bounds repeat alerts for the same key via the in-isolate fallback', async () => {
    const store = makeThrowingStore();
    const now = Date.now();
    const first = await checkCooldown(store, 'error:TypeError', now);
    const second = await checkCooldown(store, 'error:TypeError', now + 1000);
    expect(first.shouldSend).toBe(true);
    expect(second.shouldSend).toBe(false);
    expect(second.degraded).toBe(true);
  });

  it('allows a new alert via the fallback once its cooldown window expires', async () => {
    const store = makeThrowingStore();
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);
    const later = await checkCooldown(store, 'error:TypeError', now + COOLDOWN_MS + 1);
    expect(later.shouldSend).toBe(true);
  });

  it('does not let a KV failure produce unbounded sends across many rapid calls for the same key', async () => {
    const store = makeThrowingStore();
    const now = Date.now();
    const results = [
      await checkCooldown(store, 'error:TypeError', now),
      await checkCooldown(store, 'error:TypeError', now + 100),
      await checkCooldown(store, 'error:TypeError', now + 200),
      await checkCooldown(store, 'error:TypeError', now + 300),
    ];
    const sentCount = results.filter((r) => r.shouldSend).length;
    expect(sentCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// checkCooldown — KV write rate limit (one write per second per key)
// ---------------------------------------------------------------------------

function makeRateLimitedStore(options: { readonly allowedWrites: number }): CooldownStore & {
  readonly writes: () => number;
} {
  const data = new Map<string, string>();
  const attempts: string[] = [];
  return {
    writes: () => attempts.length,
    async get(key: string) {
      return data.get(key) ?? null;
    },
    async put(key: string, value: string) {
      attempts.push(key);
      if (attempts.length > options.allowedWrites) {
        throw new Error('KV PUT failed: 429 Too Many Requests');
      }
      data.set(key, value);
    },
  };
}

describe('checkCooldown: suppressed bursts and rejected writes', () => {
  it('does not write to the store while an alert is suppressed', async () => {
    const store = makeRateLimitedStore({ allowedWrites: Number.POSITIVE_INFINITY });
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);

    const burst = await Promise.all(
      [1, 2, 3, 4, 5].map((offset) => checkCooldown(store, 'error:TypeError', now + offset * 100)),
    );

    expect(burst.every((result) => !result.shouldSend)).toBe(true);
    expect(store.writes()).toBe(1);
  });

  it('keeps an alert suppressed when the store rejects writes during the cooldown window', async () => {
    const store = makeRateLimitedStore({ allowedWrites: 1 });
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);

    const results = [
      await checkCooldown(store, 'error:TypeError', now + 100),
      await checkCooldown(store, 'error:TypeError', now + 200),
      await checkCooldown(store, 'error:TypeError', now + 300),
    ];

    expect(results.map((result) => result.shouldSend)).toEqual([false, false, false]);
  });

  it('sends once, not once per batch, when the write that opens a new window is rejected', async () => {
    const store = makeRateLimitedStore({ allowedWrites: 0 });
    const now = Date.now();

    const results = [
      await checkCooldown(store, 'error:TypeError', now),
      await checkCooldown(store, 'error:TypeError', now + 100),
      await checkCooldown(store, 'error:TypeError', now + 200),
    ];

    expect(results.map((result) => result.shouldSend)).toEqual([true, false, false]);
  });

  it('still counts suppressed alerts in the next email from this isolate', async () => {
    const store = makeRateLimitedStore({ allowedWrites: Number.POSITIVE_INFINITY });
    const now = Date.now();
    await checkCooldown(store, 'error:TypeError', now);
    await checkCooldown(store, 'error:TypeError', now + 100);
    await checkCooldown(store, 'error:TypeError', now + 200);

    const next = await checkCooldown(store, 'error:TypeError', now + COOLDOWN_MS + 1);

    expect(next.shouldSend).toBe(true);
    expect(next.suppressedCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// checkCooldown — concurrent checks in one isolate
// ---------------------------------------------------------------------------

function makeEmptyStoreRejectingWrites(): CooldownStore {
  return {
    get: async () => null,
    put: async () => {
      throw new Error('KV PUT failed: 429 Too Many Requests');
    },
  };
}

describe('checkCooldown: concurrent checks for one key', () => {
  it('sends once when concurrent checks all find the store unreadable', async () => {
    const store = makeThrowingStore();
    const now = Date.now();

    const results = await Promise.all([1, 2, 3].map(() => checkCooldown(store, 'error:TypeError', now)));

    expect(results.map((result) => result.shouldSend)).toEqual([true, false, false]);
  });

  it('sends once when concurrent checks find no stored entry and every write is rejected', async () => {
    const store = makeEmptyStoreRejectingWrites();
    const now = Date.now();

    const results = await Promise.all([1, 2, 3].map(() => checkCooldown(store, 'error:TypeError', now)));

    expect(results.map((result) => result.shouldSend)).toEqual([true, false, false]);
  });

  it('sends once when concurrent checks find no stored entry and the store is healthy', async () => {
    const store = makeFakeStore();
    const now = Date.now();

    const results = await Promise.all([1, 2, 3].map(() => checkCooldown(store, 'error:TypeError', now)));

    expect(results.map((result) => result.shouldSend)).toEqual([true, false, false]);
  });
});

// ---------------------------------------------------------------------------
// checkCooldown — bounded in-isolate state under high key cardinality
// ---------------------------------------------------------------------------

async function checkKeys(
  store: CooldownStore,
  keys: ReadonlyArray<string>,
  now: number,
): Promise<ReadonlyArray<boolean>> {
  const results: boolean[] = [];
  for (const key of keys) {
    results.push((await checkCooldown(store, key, now)).shouldSend);
  }
  return results;
}

function distinctKeys(prefix: string, count: number): ReadonlyArray<string> {
  return Array.from({ length: count }, (_, index) => `${prefix}:${index}`);
}

describe('checkCooldown: high key cardinality', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('never tracks more than the key limit under sustained distinct keys', async () => {
    const store = makeThrowingStore();
    const start = Date.now();

    for (const window of [0, 1, 2, 3]) {
      await checkKeys(store, distinctKeys(`window${window}`, MAX_TRACKED_KEYS * 3), start + window * COOLDOWN_MS);
      expect(trackedKeyCountForTesting()).toBeLessThanOrEqual(MAX_TRACKED_KEYS);
    }
  });

  it('sends at most one alert for every key beyond the limit in a cooldown window when the store is down', async () => {
    const store = makeThrowingStore();
    const now = Date.now();

    const results = await checkKeys(store, distinctKeys('error', MAX_TRACKED_KEYS * 10), now);

    expect(results.filter(Boolean)).toHaveLength(MAX_TRACKED_KEYS + 1);
  });

  it('sends the first alert for a new key that arrives when the limit is reached', async () => {
    const store = makeThrowingStore();
    const now = Date.now();
    await checkKeys(store, distinctKeys('error', MAX_TRACKED_KEYS), now);

    const result = await checkCooldown(store, 'error:new', now + 1000);

    expect(result.shouldSend).toBe(true);
  });

  it('counts the alerts held back beyond the limit', async () => {
    const store = makeThrowingStore();
    const now = Date.now();
    await checkKeys(store, distinctKeys('error', MAX_TRACKED_KEYS), now);

    const results = [];
    for (const key of distinctKeys('overflow', 4)) {
      results.push(await checkCooldown(store, key, now + 1000));
    }

    expect(results.map((result) => [result.shouldSend, result.suppressedCount])).toEqual([
      [true, 0],
      [false, 1],
      [false, 2],
      [false, 3],
    ]);
  });

  it('keeps suppressing keys it already tracks when the limit is reached', async () => {
    const store = makeThrowingStore();
    const now = Date.now();
    await checkKeys(store, distinctKeys('error', MAX_TRACKED_KEYS), now);
    await checkKeys(store, distinctKeys('overflow', 5), now + 1000);

    const results = await checkKeys(store, distinctKeys('error', MAX_TRACKED_KEYS), now + 2000);

    expect(results.some(Boolean)).toBe(false);
  });

  it('keeps suppressing a key sent beyond the limit once room frees up for it', async () => {
    const store = makeThrowingStore();
    const start = 0;
    await checkKeys(store, distinctKeys('error', MAX_TRACKED_KEYS), start);

    const results = [
      await checkCooldown(store, 'error:late', start + COOLDOWN_MS - 1),
      await checkCooldown(store, 'error:late', start + COOLDOWN_MS),
    ];

    expect(results.map((result) => result.shouldSend)).toEqual([true, false]);
  });

  it('evicts keys whose cooldown has expired to make room for new keys', async () => {
    const store = makeThrowingStore();
    const now = Date.now();
    await checkKeys(store, distinctKeys('old', MAX_TRACKED_KEYS), now);

    const later = now + COOLDOWN_MS;
    const firstSeen = await checkKeys(store, distinctKeys('new', MAX_TRACKED_KEYS), later);
    const repeated = await checkKeys(store, distinctKeys('new', MAX_TRACKED_KEYS), later + 1000);

    expect(firstSeen.every(Boolean)).toBe(true);
    expect(repeated.some(Boolean)).toBe(false);
    expect(trackedKeyCountForTesting()).toBe(MAX_TRACKED_KEYS);
  });
});

async function loadIsolate(): Promise<typeof import('../src/cooldown')> {
  vi.resetModules();
  return import('../src/cooldown');
}

type StoreMode = { readonly readFails: boolean; readonly writeFails: boolean };

function makeSwitchableStore(): CooldownStore & {
  mode: StoreMode;
  readonly data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    mode: { readFails: false, writeFails: false },
    async get(key: string) {
      if (this.mode.readFails) throw new Error('KV unavailable');
      return data.get(key) ?? null;
    },
    async put(key: string, value: string) {
      if (this.mode.writeFails) throw new Error('KV unavailable');
      data.set(key, value);
    },
  };
}

const KV_DOWN: StoreMode = { readFails: true, writeFails: true };
const KV_HEALTHY: StoreMode = { readFails: false, writeFails: false };

describe('checkCooldown: overflow sender promoted after another key was read from KV', () => {
  it('ends a promoted overflow sender cooldown one window after its own send, not after a send of another key', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolate = await loadIsolate();
    const store = makeSwitchableStore();
    const checkAt = async (key: string, now: number, mode: StoreMode): Promise<boolean> => {
      store.mode = mode;
      return (await isolate.checkCooldown(store, key, now)).shouldSend;
    };

    store.mode = KV_DOWN;
    const fill = [];
    for (const key of distinctKeys('error', MAX_TRACKED_KEYS)) {
      fill.push((await isolate.checkCooldown(store, key, 0)).shouldSend);
    }
    store.data.set('cooldown:error:Y', JSON.stringify({ lastSent: 200_000, suppressedCount: 0 }));

    const results = [
      await checkAt('error:X', 100_000, KV_DOWN),
      await checkAt('error:Y', 210_000, KV_HEALTHY),
      await checkAt('error:X', 400_000, KV_HEALTHY),
      await checkAt('error:X', 500_000, KV_HEALTHY),
    ];

    expect(fill.every(Boolean)).toBe(true);
    expect(results).toEqual([true, false, true, false]);
  });
});

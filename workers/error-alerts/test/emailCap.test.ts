import { describe, it, expect, beforeEach, vi } from 'vitest';
import { reserveEmailSlot, resetFallbackForTesting, MAX_EMAILS_PER_WINDOW, type EmailCapStore } from '../src/emailCap';
import { COOLDOWN_MS } from '../src/cooldown';

function makeFakeStore(): EmailCapStore & { readonly data: Map<string, string> } {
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

function makeThrowingStore(): EmailCapStore {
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

describe('reserveEmailSlot: healthy KV', () => {
  it('allows sends up to MAX_EMAILS_PER_WINDOW within a window', async () => {
    const store = makeFakeStore();
    const now = Date.now();

    const results = [];
    for (let i = 0; i < MAX_EMAILS_PER_WINDOW; i++) {
      results.push(await reserveEmailSlot(store, now + i));
    }

    expect(results.every((r) => r.allowed)).toBe(true);
  });

  it('denies a send beyond MAX_EMAILS_PER_WINDOW within the same window', async () => {
    const store = makeFakeStore();
    const now = Date.now();

    for (let i = 0; i < MAX_EMAILS_PER_WINDOW; i++) {
      await reserveEmailSlot(store, now + i);
    }
    const overflow = await reserveEmailSlot(store, now + MAX_EMAILS_PER_WINDOW);

    expect(overflow.allowed).toBe(false);
    expect(overflow.degraded).toBe(false);
  });

  it('allows sends again once a new window starts', async () => {
    const store = makeFakeStore();
    const now = Date.now();

    for (let i = 0; i < MAX_EMAILS_PER_WINDOW; i++) {
      await reserveEmailSlot(store, now + i);
    }
    const nextWindow = await reserveEmailSlot(store, now + COOLDOWN_MS + 1);

    expect(nextWindow.allowed).toBe(true);
  });

  it('bounds volume across many distinct callers sharing the same window', async () => {
    // Simulates many distinct cooldown keys each independently clearing
    // their own per-key cooldown — this cap is the backstop that still
    // limits total sent volume in that case. Calls are sequential here,
    // matching how tail() actually drives this (one reservation per
    // invocation) — KV has no atomic increment, so concurrent callers are
    // not this module's job to serialize.
    const store = makeFakeStore();
    const now = Date.now();

    const results = [];
    for (let i = 0; i < MAX_EMAILS_PER_WINDOW + 5; i++) {
      results.push(await reserveEmailSlot(store, now + i));
    }
    const allowedCount = results.filter((r) => r.allowed).length;

    expect(allowedCount).toBe(MAX_EMAILS_PER_WINDOW);
  });
});

describe('reserveEmailSlot: durable store failure', () => {
  it('still allows sends (degraded) via the in-isolate fallback, rather than blocking everything', async () => {
    const store = makeThrowingStore();
    const result = await reserveEmailSlot(store);
    expect(result.allowed).toBe(true);
    expect(result.degraded).toBe(true);
  });

  it('enforces MAX_EMAILS_PER_WINDOW via the in-isolate fallback', async () => {
    const store = makeThrowingStore();
    const now = Date.now();

    const results = [];
    for (let i = 0; i < MAX_EMAILS_PER_WINDOW + 2; i++) {
      results.push(await reserveEmailSlot(store, now + i));
    }

    const allowedCount = results.filter((r) => r.allowed).length;
    expect(allowedCount).toBe(MAX_EMAILS_PER_WINDOW);
    expect(results.every((r) => r.degraded)).toBe(true);
  });

  it('allows sends again via the fallback once a new window starts', async () => {
    const store = makeThrowingStore();
    const now = Date.now();

    for (let i = 0; i < MAX_EMAILS_PER_WINDOW; i++) {
      await reserveEmailSlot(store, now + i);
    }
    const nextWindow = await reserveEmailSlot(store, now + COOLDOWN_MS + 1);

    expect(nextWindow.allowed).toBe(true);
  });
});

function makeWriteRejectingStore(options: { readonly allowedWrites: number }): EmailCapStore {
  const data = new Map<string, string>();
  const attempts: string[] = [];
  return {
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

describe('reserveEmailSlot: store rejects writes', () => {
  it('never allows more than MAX_EMAILS_PER_WINDOW sends in a window when writes start failing', async () => {
    const store = makeWriteRejectingStore({ allowedWrites: 1 });
    const now = Date.now();

    const results = [];
    for (let i = 0; i < MAX_EMAILS_PER_WINDOW + 3; i++) {
      results.push(await reserveEmailSlot(store, now + i));
    }

    expect(results.filter((r) => r.allowed)).toHaveLength(MAX_EMAILS_PER_WINDOW);
  });

  it('marks a send whose reservation could not be stored as degraded', async () => {
    const store = makeWriteRejectingStore({ allowedWrites: 0 });

    const result = await reserveEmailSlot(store);

    expect(result).toEqual({ allowed: true, degraded: true });
  });
});

type StoreMode = { readonly readFails: boolean; readonly writeFails: boolean };

function makeSwitchableStore(initial: string): EmailCapStore & { mode: StoreMode } {
  const data = new Map<string, string>([['email-cap:window', initial]]);
  return {
    mode: { readFails: false, writeFails: false },
    async get(key: string) {
      if (this.mode.readFails) throw new Error('KV unavailable');
      return data.get(key) ?? null;
    },
    async put(key: string, value: string) {
      if (this.mode.writeFails) throw new Error('KV PUT failed: 429 Too Many Requests');
      data.set(key, value);
    },
  };
}

const SECOND = 1000;

describe('reserveEmailSlot: KV recovering and failing again', () => {
  it('keeps this isolate’s own reservation window when a stored window with an older start is read', async () => {
    const store = makeSwitchableStore(JSON.stringify({ windowStart: 0, count: 1 }));
    const reserveAt = async (seconds: number, mode: StoreMode): Promise<boolean> => {
      store.mode = mode;
      return (await reserveEmailSlot(store, seconds * SECOND)).allowed;
    };
    const readFails = { readFails: true, writeFails: false };

    const results = [
      await reserveAt(290, readFails),
      await reserveAt(291, { readFails: false, writeFails: true }),
      await reserveAt(292, readFails),
      await reserveAt(300, readFails),
      await reserveAt(301, readFails),
      await reserveAt(302, readFails),
    ];

    expect(results).toEqual([true, true, true, false, false, false]);
  });

  it('remembers a stored window it found exhausted when later reads fail', async () => {
    const store = makeSwitchableStore(JSON.stringify({ windowStart: 0, count: MAX_EMAILS_PER_WINDOW }));

    const first = await reserveEmailSlot(store, 10 * SECOND);
    store.mode = { readFails: true, writeFails: false };
    const afterReadFailure = [
      await reserveEmailSlot(store, 11 * SECOND),
      await reserveEmailSlot(store, 12 * SECOND),
      await reserveEmailSlot(store, 13 * SECOND),
    ];

    expect(first.allowed).toBe(false);
    expect(afterReadFailure.map((result) => result.allowed)).toEqual([false, false, false]);
  });

  it('allows sends again once the remembered exhausted window has expired', async () => {
    const store = makeSwitchableStore(JSON.stringify({ windowStart: 0, count: MAX_EMAILS_PER_WINDOW }));

    await reserveEmailSlot(store, 10 * SECOND);
    store.mode = { readFails: true, writeFails: false };
    const afterExpiry = await reserveEmailSlot(store, COOLDOWN_MS);

    expect(afterExpiry).toEqual({ allowed: true, degraded: true });
  });
});

async function loadIsolate(): Promise<typeof import('../src/emailCap')> {
  vi.resetModules();
  return import('../src/emailCap');
}

function makeSharedStore(): EmailCapStore & { writeFails: boolean; readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    writeFails: false,
    async get(key: string) {
      return data.get(key) ?? null;
    },
    async put(key: string, value: string) {
      if (this.writeFails) throw new Error('KV PUT failed: 429 Too Many Requests');
      data.set(key, value);
    },
  };
}

describe('reserveEmailSlot: two isolates sharing KV', () => {
  it('does not replace a newer stored window with an older window remembered after failed writes', async () => {
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const store = makeSharedStore();
    const reserveInA = async (seconds: number): Promise<boolean> =>
      (await isolateA.reserveEmailSlot(store, seconds * SECOND)).allowed;

    store.writeFails = true;
    const failedWrites = [await reserveInA(0), await reserveInA(1)];
    store.writeFails = false;
    const inB = (await isolateB.reserveEmailSlot(store, 200 * SECOND)).allowed;
    const recovered = await reserveInA(299);
    const storedAfterRecovery: unknown = JSON.parse(store.data.get('email-cap:window') ?? 'null');
    const later = [await reserveInA(300), await reserveInA(301), await reserveInA(302)];

    expect([...failedWrites, inB, recovered]).toEqual([true, true, true, true]);
    expect(storedAfterRecovery).toEqual({ windowStart: 200 * SECOND, count: 2 });
    expect(later).toEqual([true, false, false]);
  });
});

type SharedStoreMode = { readonly readFails: boolean; readonly writeFails: boolean };

const HEALTHY: SharedStoreMode = { readFails: false, writeFails: false };
const READ_FAILS: SharedStoreMode = { readFails: true, writeFails: false };
const WRITE_FAILS: SharedStoreMode = { readFails: false, writeFails: true };

function makeModalStore(): EmailCapStore & { mode: SharedStoreMode; readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    mode: HEALTHY,
    async get(key: string) {
      if (this.mode.readFails) throw new Error('KV unavailable');
      return data.get(key) ?? null;
    },
    async put(key: string, value: string) {
      if (this.mode.writeFails) throw new Error('KV PUT failed: 429 Too Many Requests');
      data.set(key, value);
    },
  };
}

function reserverFor(store: ReturnType<typeof makeModalStore>) {
  return async (
    isolate: typeof import('../src/emailCap'),
    seconds: number,
    mode: SharedStoreMode,
  ): Promise<boolean> => {
    store.mode = mode;
    return (await isolate.reserveEmailSlot(store, seconds * SECOND)).allowed;
  };
}

describe('reserveEmailSlot: a read outage that spans a window boundary', () => {
  it('keeps counting the degraded window that failed reads opened after a fresh isolate opens a stored window', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const reserve = reserverFor(makeModalStore());

    const results = [
      await reserve(isolateA, 0, HEALTHY),
      await reserve(isolateA, 200, READ_FAILS),
      await reserve(isolateA, 201, READ_FAILS),
      await reserve(isolateB, 300, HEALTHY),
      await reserve(isolateA, 301, READ_FAILS),
      await reserve(isolateA, 302, READ_FAILS),
      await reserve(isolateA, 303, HEALTHY),
    ];

    expect(results).toEqual([true, true, true, true, true, false, true]);
  });

  it('keeps counting the degraded window that failed writes opened after a fresh isolate opens a stored window', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const reserve = reserverFor(makeModalStore());

    const results = [
      await reserve(isolateA, 0, HEALTHY),
      await reserve(isolateA, 200, WRITE_FAILS),
      await reserve(isolateA, 201, WRITE_FAILS),
      await reserve(isolateB, 300, HEALTHY),
      await reserve(isolateA, 301, WRITE_FAILS),
      await reserve(isolateA, 302, WRITE_FAILS),
      await reserve(isolateA, 303, HEALTHY),
    ];

    expect(results).toEqual([true, true, true, true, true, false, true]);
  });

  it('keeps counting the degraded window that failed reads opened when the local window rolls over', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolate = await loadIsolate();
    const reserve = reserverFor(makeModalStore());

    const results = [
      await reserve(isolate, 0, HEALTHY),
      await reserve(isolate, 200, READ_FAILS),
      await reserve(isolate, 201, READ_FAILS),
      await reserve(isolate, 300, READ_FAILS),
      await reserve(isolate, 301, READ_FAILS),
    ];

    expect(results).toEqual([true, true, true, true, false]);
  });
});

describe('reserveEmailSlot: opening a stored window after a failed write', () => {
  it('opens the stored window at the reservation that finds KV empty, not at an older remembered window', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const store = makeModalStore();
    const reserve = reserverFor(store);

    const results = [
      await reserve(isolateA, 0, WRITE_FAILS),
      await reserve(isolateA, 150, HEALTHY),
      await reserve(isolateB, 151, HEALTHY),
      await reserve(isolateB, 300, HEALTHY),
      await reserve(isolateA, 400, HEALTHY),
    ];

    expect(results).toEqual([true, true, true, true, false]);
  });

  it('does not count a reservation that a full degraded window denied after its write failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolate = await loadIsolate();
    const reserve = reserverFor(makeModalStore());

    const results = [
      await reserve(isolate, 0, HEALTHY),
      await reserve(isolate, 200, READ_FAILS),
      await reserve(isolate, 201, READ_FAILS),
      await reserve(isolate, 300, READ_FAILS),
      await reserve(isolate, 301, WRITE_FAILS),
      await reserve(isolate, 302, HEALTHY),
      await reserve(isolate, 303, HEALTHY),
    ];

    expect(results).toEqual([true, true, true, true, false, true, true]);
  });
});

function makeChangingWindowStore(windowAt: (read: number) => { readonly windowStart: number; readonly count: number }): EmailCapStore {
  const reads = { count: 0 };
  return {
    async get() {
      const window = windowAt(reads.count);
      reads.count += 1;
      return JSON.stringify(window);
    },
    async put() {
      throw new Error('KV PUT failed: 429 Too Many Requests');
    },
  };
}

async function timeDeniedReservations(reservations: number): Promise<number> {
  const isolate = await loadIsolate();
  const store = makeChangingWindowStore((read) => ({ windowStart: read, count: MAX_EMAILS_PER_WINDOW }));
  const started = performance.now();
  for (const _ of Array.from({ length: reservations })) {
    await isolate.reserveEmailSlot(store, 10 * SECOND);
  }
  return performance.now() - started;
}

describe('reserveEmailSlot: remembered stored windows', () => {
  it('denies in time linear in the number of distinct stored windows it has read', async () => {
    await timeDeniedReservations(50);

    const base = await timeDeniedReservations(150);
    const quadrupled = await timeDeniedReservations(600);

    expect(quadrupled).toBeLessThan(base * 10 + 50);
  });

  it('remembers no more than a fixed number of stored windows', async () => {
    const isolate = await loadIsolate();
    const store = makeChangingWindowStore((read) => ({ windowStart: read, count: MAX_EMAILS_PER_WINDOW - read }));

    const results = [];
    for (const _ of Array.from({ length: 50 })) {
      results.push((await isolate.reserveEmailSlot(store, 10 * SECOND)).allowed);
    }

    expect(results.some(Boolean)).toBe(false);
    expect(isolate.rememberedWindowCountForTesting()).toBeLessThanOrEqual(isolate.MAX_REMEMBERED_WINDOWS);
  });

  it('does not hold a stored window whose start is in the future beyond one window from now', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolate = await loadIsolate();
    const store = makeModalStore();
    store.data.set('email-cap:window', JSON.stringify({ windowStart: 100 * COOLDOWN_MS, count: MAX_EMAILS_PER_WINDOW }));

    const first = await isolate.reserveEmailSlot(store, 10 * SECOND);
    store.mode = READ_FAILS;
    const afterOneWindow = await isolate.reserveEmailSlot(store, 10 * SECOND + COOLDOWN_MS);

    expect(first.allowed).toBe(false);
    expect(afterOneWindow).toEqual({ allowed: true, degraded: true });
  });
});

const KV_DOWN: SharedStoreMode = { readFails: true, writeFails: true };

function storedWindow(store: ReturnType<typeof makeModalStore>): unknown {
  return JSON.parse(store.data.get('email-cap:window') ?? 'null');
}

describe('reserveEmailSlot: sends made while KV failed reach the recovered window', () => {
  it('denies other isolates once the isolate that sent during the outage reads KV again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const isolateC = await loadIsolate();
    const reserve = reserverFor(makeModalStore());

    const results = [
      await reserve(isolateA, 0, HEALTHY),
      await reserve(isolateA, 1, KV_DOWN),
      await reserve(isolateA, 2, READ_FAILS),
      await reserve(isolateA, 3, HEALTHY),
      await reserve(isolateA, 4, HEALTHY),
      await reserve(isolateB, 5, WRITE_FAILS),
      await reserve(isolateC, 6, WRITE_FAILS),
      await reserve(isolateC, 7, WRITE_FAILS),
    ];

    expect(results).toEqual([true, true, true, false, false, false, false, false]);
  });

  it('stores the sends made during the outage with the next reservation KV accepts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const store = makeModalStore();
    const reserve = reserverFor(store);

    const results = [
      await reserve(isolateA, 0, HEALTHY),
      await reserve(isolateA, 1, READ_FAILS),
      await reserve(isolateA, 2, HEALTHY),
    ];
    const stored = storedWindow(store);
    const inB = await reserve(isolateB, 3, HEALTHY);

    expect(results).toEqual([true, true, true]);
    expect(stored).toEqual({ windowStart: 0, count: MAX_EMAILS_PER_WINDOW });
    expect(inB).toBe(false);
  });

  it('stores the sends made during the outage in the window KV holds', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolate = await loadIsolate();
    const store = makeModalStore();
    const reserve = reserverFor(store);

    await reserve(isolate, 0, HEALTHY);
    await reserve(isolate, 1, KV_DOWN);
    await reserve(isolate, 2, READ_FAILS);
    await reserve(isolate, 3, HEALTHY);

    expect(storedWindow(store)).toEqual({ windowStart: 0, count: MAX_EMAILS_PER_WINDOW });
  });
});

describe('reserveEmailSlot: a full window this isolate remembers after KV holds another window', () => {
  it('counts the reservation in the window KV holds, as main does, so isolates whose writes fail stay under it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const isolateC = await loadIsolate();
    const store = makeModalStore();
    const reserve = reserverFor(store);

    const filled = [await reserve(isolateA, 0, HEALTHY), await reserve(isolateA, 1, HEALTHY), await reserve(isolateA, 2, HEALTHY)];
    store.data.set('email-cap:window', JSON.stringify({ windowStart: 3 * SECOND, count: 2 }));
    const results = [
      await reserve(isolateA, 3, HEALTHY),
      await reserve(isolateB, 4, WRITE_FAILS),
      await reserve(isolateC, 5, WRITE_FAILS),
    ];

    expect(filled).toEqual([true, true, true]);
    expect(results).toEqual([true, false, false]);
  });
});

describe('reserveEmailSlot: stored windows that start in the future', () => {
  it('keeps the stored start when it counts a reservation in a stored window', async () => {
    const isolate = await loadIsolate();
    const store = makeModalStore();
    store.data.set('email-cap:window', JSON.stringify({ windowStart: SECOND, count: 2 }));

    const now = (await isolate.reserveEmailSlot(store, 0)).allowed;
    const stored = storedWindow(store);
    const oneWindowLater = (await isolate.reserveEmailSlot(store, COOLDOWN_MS)).allowed;

    expect(stored).toEqual({ windowStart: SECOND, count: 3 });
    expect([now, oneWindowLater]).toEqual([true, false]);
  });

  it('holds a full future window locally for one window from when it was first read, however often it is read again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const isolate = await loadIsolate();
    const store = makeModalStore();
    store.data.set('email-cap:window', JSON.stringify({ windowStart: 9_000_000, count: MAX_EMAILS_PER_WINDOW }));
    const reserve = reserverFor(store);

    const results = [
      await reserve(isolate, 0, HEALTHY),
      await reserve(isolate, 200, HEALTHY),
      await reserve(isolate, 400, HEALTHY),
      await reserve(isolate, 600, HEALTHY),
      await reserve(isolate, 650, READ_FAILS),
    ];

    expect(results).toEqual([false, false, false, false, true]);
  });
});

function storeHolding(raw: string): ReturnType<typeof makeModalStore> {
  const store = makeModalStore();
  store.data.set('email-cap:window', raw);
  return store;
}

async function reservationsAt(raw: string, seconds: ReadonlyArray<number>): Promise<ReadonlyArray<boolean>> {
  const isolate = await loadIsolate();
  const reserve = reserverFor(storeHolding(raw));
  const results = [];
  for (const at of seconds) results.push(await reserve(isolate, at, HEALTHY));
  return results;
}

describe('reserveEmailSlot: stored values that are not a valid window', () => {
  it('treats a negative stored count as an empty window, allowing no more across isolates than a fresh window does', async () => {
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const reserve = reserverFor(storeHolding(JSON.stringify({ windowStart: 0, count: -2 })));

    const results = [
      await reserve(isolateA, 10, HEALTHY),
      await reserve(isolateA, 11, HEALTHY),
      await reserve(isolateA, 12, HEALTHY),
      await reserve(isolateB, 13, HEALTHY),
      await reserve(isolateB, 14, HEALTHY),
    ];

    expect(results).toEqual([true, true, true, false, false]);
  });

  it('keeps the stored start when the stored count is negative', async () => {
    const isolate = await loadIsolate();
    const store = storeHolding(JSON.stringify({ windowStart: 0, count: -2 }));

    await isolate.reserveEmailSlot(store, 10 * SECOND);

    expect(storedWindow(store)).toEqual({ windowStart: 0, count: 1 });
  });

  it('never opens a window that outlasts main\'s when the stored count is negative', async () => {
    const results = await reservationsAt(JSON.stringify({ windowStart: 0, count: -1 }), [1, 300, 301, 302, 303]);

    expect(results).toEqual([true, true, true, true, false]);
  });

  it('keeps a future-dated start when the stored count is negative', async () => {
    const results = await reservationsAt(JSON.stringify({ windowStart: 1000 * SECOND, count: -1 }), [1, 2, 3, 301, 302, 303]);

    expect(results).toEqual([true, true, true, false, false, false]);
  });

  it('opens a new window at the next reservation after a stored count of negative infinity, as main does', async () => {
    const isolate = await loadIsolate();
    const store = storeHolding('{"windowStart":0,"count":-1e999}');
    store.mode = HEALTHY;

    const results = [];
    for (const at of [0, SECOND, 300 * SECOND, 300 * SECOND + 1, 300 * SECOND + 2]) {
      results.push((await isolate.reserveEmailSlot(store, at)).allowed);
    }

    expect(results).toEqual([true, true, true, true, false]);
  });

  it('counts a stored count just below a whole number by the same addition as main', async () => {
    const isolateA = await loadIsolate();
    const isolateB = await loadIsolate();
    const store = storeHolding('{"windowStart":0,"count":1.9999999999999998}');

    const first = (await isolateA.reserveEmailSlot(store, 0)).allowed;
    const second = (await isolateB.reserveEmailSlot(store, 1)).allowed;

    expect([first, second]).toEqual([true, false]);
  });

  it('counts a fractional stored count as the whole sends it covers, as main allows, and stores whole counts', async () => {
    const isolate = await loadIsolate();
    const store = storeHolding(JSON.stringify({ windowStart: 0, count: 1.5 }));
    const reserve = reserverFor(store);

    const first = await reserve(isolate, 10, HEALTHY);
    const stored = storedWindow(store);
    const rest = [await reserve(isolate, 11, HEALTHY), await reserve(isolate, 12, HEALTHY)];

    expect(stored).toEqual({ windowStart: 0, count: 2 });
    expect([first, ...rest]).toEqual([true, true, false]);
  });

  it('denies, as main does, when the stored count is far above the cap or not finite', async () => {
    const huge = await reservationsAt(JSON.stringify({ windowStart: 0, count: 1_000_000_000 }), [10]);
    const infinite = await reservationsAt('{"windowStart":0,"count":1e999}', [10]);

    expect([...huge, ...infinite]).toEqual([false, false]);
  });

  it('treats a stored value whose fields are not numbers as no window, as main does', async () => {
    const results = await reservationsAt('{"windowStart":"0","count":3}', [10]);

    expect(results).toEqual([true]);
  });

  it('reads a stored start of negative infinity as an expired window and of positive infinity as a window in the future', async () => {
    const expired = await reservationsAt('{"windowStart":-1e999,"count":3}', [10]);
    const future = await reservationsAt('{"windowStart":1e999,"count":3}', [10]);

    expect([...expired, ...future]).toEqual([true, false]);
  });

  it('reads a negative stored start by the same arithmetic as main', async () => {
    const results = await reservationsAt(JSON.stringify({ windowStart: -1000, count: 3 }), [0, 298, 299]);

    expect(results).toEqual([false, false, true]);
  });
});

function seededRandom(seed: number): () => number {
  const state = { value: seed >>> 0 };
  return () => {
    state.value = (state.value + 0x6d2b79f5) >>> 0;
    const mixed = Math.imul(state.value ^ (state.value >>> 15), 1 | state.value);
    const spread = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((spread ^ (spread >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, items: ReadonlyArray<T>): T {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) throw new Error('pick from an empty list');
  return item;
}

const PROPERTY_MODES: ReadonlyArray<SharedStoreMode> = [HEALTHY, HEALTHY, READ_FAILS, WRITE_FAILS, KV_DOWN];

const INJECTED_VALUES: ReadonlyArray<(at: number) => string> = [
  (at) => JSON.stringify({ windowStart: at - COOLDOWN_MS / 2, count: MAX_EMAILS_PER_WINDOW }),
  (at) => JSON.stringify({ windowStart: at - COOLDOWN_MS / 2, count: 1 }),
  (at) => JSON.stringify({ windowStart: at - COOLDOWN_MS + 1, count: 2 }),
  (at) => JSON.stringify({ windowStart: at + SECOND, count: 2 }),
  (at) => JSON.stringify({ windowStart: at + COOLDOWN_MS / 2, count: MAX_EMAILS_PER_WINDOW }),
  () => JSON.stringify({ windowStart: 9_000_000, count: MAX_EMAILS_PER_WINDOW }),
  () => JSON.stringify({ windowStart: 9_000_000, count: 2 }),
  (at) => JSON.stringify({ windowStart: at - SECOND, count: -2 }),
  (at) => JSON.stringify({ windowStart: at - SECOND, count: -1 }),
  (at) => JSON.stringify({ windowStart: at - COOLDOWN_MS / 2, count: -1 }),
  (at) => JSON.stringify({ windowStart: at + SECOND, count: -1 }),
  (at) => `{"windowStart":${at - SECOND},"count":-1e999}`,
  (at) => `{"windowStart":${at},"count":-1e999}`,
  (at) => `{"windowStart":${at - COOLDOWN_MS / 2},"count":-1e999}`,
  (at) => `{"windowStart":${at + SECOND},"count":-1e999}`,
  (at) => JSON.stringify({ windowStart: at - SECOND, count: 1.5 }),
  (at) => JSON.stringify({ windowStart: at - SECOND, count: 2.5 }),
  (at) => JSON.stringify({ windowStart: at - SECOND, count: 1.9999999999999998 }),
  (at) => JSON.stringify({ windowStart: at - COOLDOWN_MS / 2, count: 1.9999999999999998 }),
  (at) => JSON.stringify({ windowStart: at - SECOND, count: 2.9999999999999996 }),
  (at) => JSON.stringify({ windowStart: at + SECOND, count: 1.9999999999999998 }),
  (at) => JSON.stringify({ windowStart: at - SECOND, count: 0.9999999999999999 }),
  (at) => JSON.stringify({ windowStart: at - SECOND, count: 1_000_000_000 }),
  (at) => `{"windowStart":${at - SECOND},"count":1e999}`,
  (at) => `{"windowStart":${at},"count":1e999}`,
  () => '{"windowStart":-1e999,"count":3}',
  () => '{"windowStart":1e999,"count":3}',
  () => '{"windowStart":1e999,"count":1}',
  () => '{"windowStart":"0","count":3}',
  () => 'not json',
];

type CapStep = {
  readonly isolate: number;
  readonly at: number;
  readonly mode: SharedStoreMode;
  readonly injected: string | null;
};

type CapShape = {
  readonly length: number;
  readonly isolates: number;
  readonly gaps: ReadonlyArray<number>;
  readonly injectionChance: number;
};

function generateCapSteps(seed: number, shape: CapShape): ReadonlyArray<CapStep> {
  const random = seededRandom(seed);
  return Array.from({ length: shape.length }).reduce<ReadonlyArray<CapStep>>((steps) => {
    const previous = steps[steps.length - 1];
    const at = previous === undefined ? 0 : previous.at + pick(random, shape.gaps);
    const isolate = Math.floor(random() * shape.isolates);
    const mode = pick(random, PROPERTY_MODES);
    const injected = random() < shape.injectionChance ? pick(random, INJECTED_VALUES)(at) : null;
    return [...steps, { isolate, at, mode, injected }];
  }, []);
}

type MainWindow = { readonly windowStart: number; readonly count: number };

function mainParse(raw: string | undefined): MainWindow | null {
  if (raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || !('windowStart' in parsed) || !('count' in parsed)) return null;
    const { windowStart, count } = parsed;
    if (typeof windowStart !== 'number' || typeof count !== 'number') return null;
    return { windowStart, count };
  } catch {
    return null;
  }
}

function mainOpenAt(window: MainWindow | null, at: number): window is MainWindow {
  return window !== null && at - window.windowStart < COOLDOWN_MS;
}

function mainDeniesOn(raw: string | undefined, at: number): boolean {
  const window = mainParse(raw);
  return mainOpenAt(window, at) && window.count >= MAX_EMAILS_PER_WINDOW;
}

function makeMainReference(isolateCount: number) {
  const store: { raw: string | undefined } = { raw: undefined };
  const fallbacks = Array.from({ length: isolateCount }, (): { window: MainWindow | null } => ({ window: null }));
  const fallbackReserve = (isolate: number, at: number): boolean => {
    const fallback = fallbacks[isolate];
    if (fallback === undefined) throw new Error('unknown isolate');
    if (!mainOpenAt(fallback.window, at)) {
      fallback.window = { windowStart: at, count: 1 };
      return true;
    }
    if (fallback.window.count >= MAX_EMAILS_PER_WINDOW) return false;
    fallback.window = { windowStart: fallback.window.windowStart, count: fallback.window.count + 1 };
    return true;
  };
  return {
    inject(raw: string): void {
      store.raw = raw;
    },
    reserve(step: CapStep): boolean {
      if (step.mode.readFails) return fallbackReserve(step.isolate, step.at);
      const window = mainParse(store.raw);
      if (!mainOpenAt(window, step.at)) {
        if (step.mode.writeFails) return fallbackReserve(step.isolate, step.at);
        store.raw = JSON.stringify({ windowStart: step.at, count: 1 });
        return true;
      }
      if (window.count >= MAX_EMAILS_PER_WINDOW) return false;
      if (step.mode.writeFails) return fallbackReserve(step.isolate, step.at);
      store.raw = JSON.stringify({ windowStart: window.windowStart, count: window.count + 1 });
      return true;
    },
  };
}

function claimedSends(raw: string, at: number): number {
  const window = mainParse(raw);
  if (!mainOpenAt(window, at)) return 0;
  const allowedSends = Array.from({ length: MAX_EMAILS_PER_WINDOW }).reduce<{ readonly value: number; readonly sends: number }>(
    (progress) => (progress.value < MAX_EMAILS_PER_WINDOW ? { value: progress.value + 1, sends: progress.sends + 1 } : progress),
    { value: window.count, sends: 0 },
  ).sends;
  return MAX_EMAILS_PER_WINDOW - allowedSends;
}

function makeRecordingStore(): EmailCapStore & {
  mode: SharedStoreMode;
  readonly data: Map<string, string>;
  readonly puts: string[];
} {
  const data = new Map<string, string>();
  const puts: string[] = [];
  return {
    data,
    puts,
    mode: HEALTHY,
    async get(key: string) {
      if (this.mode.readFails) throw new Error('KV unavailable');
      return data.get(key) ?? null;
    },
    async put(key: string, value: string) {
      if (this.mode.writeFails) throw new Error('KV PUT failed: 429 Too Many Requests');
      puts.push(value);
      data.set(key, value);
    },
  };
}

type WindowRead = { readonly count: number; readonly step: number };

type WindowHeld = { readonly from: number; readonly reads: ReadonlyArray<WindowRead> };

type WindowOrigin = { readonly appearedAt: number; readonly claimed: number };

type RealSend = { readonly at: number; readonly step: number };

function makeCandidateLedger(isolateCount: number) {
  const sends: RealSend[] = [];
  const storedAtStep = new Map<number, number>();
  const held = Array.from({ length: isolateCount }, () => new Map<number, WindowHeld>());
  const windowOrigins = new Map<number, WindowOrigin>();
  const appear = (raw: string, at: number, claimed: number): void => {
    const window = mainParse(raw);
    if (window === null) return;
    const known = windowOrigins.get(window.windowStart);
    windowOrigins.set(window.windowStart, {
      appearedAt: known?.appearedAt ?? at,
      claimed: Math.max(known?.claimed ?? 0, claimed),
    });
  };
  const recentSends = (at: number): ReadonlyArray<RealSend> => sends.filter((send) => at - send.at < COOLDOWN_MS);
  const notHeldBy = (send: RealSend, read: WindowRead): boolean =>
    send.step >= read.step || (storedAtStep.get(send.step) ?? read.step) >= read.step;
  return {
    inject(raw: string, at: number): void {
      appear(raw, at, claimedSends(raw, at));
    },
    read(options: { readonly isolate: number; readonly raw: string | undefined; readonly at: number; readonly step: number }): void {
      const window = mainParse(options.raw);
      const windows = held[options.isolate];
      if (windows === undefined || options.raw === undefined || window === null) return;
      const count = claimedSends(options.raw, options.at);
      if (count === 0) return;
      const known = windows.get(window.windowStart);
      windows.set(window.windowStart, {
        from: known?.from ?? Math.min(window.windowStart, options.at),
        reads: [...(known?.reads ?? []), { count, step: options.step }],
      });
    },
    stored(raw: string, at: number, step: number): void {
      appear(raw, at, 0);
      const window = mainParse(raw);
      if (window === null) return;
      sends
        .filter((send) => !storedAtStep.has(send.step) && send.at >= window.windowStart)
        .forEach((send) => storedAtStep.set(send.step, step));
    },
    send(at: number, step: number): void {
      sends.push({ at, step });
    },
    fullWindowBehind(isolate: number, at: number): boolean {
      const recent = recentSends(at);
      if (recent.length >= MAX_EMAILS_PER_WINDOW) return true;
      return [...(held[isolate] ?? new Map<number, WindowHeld>()).values()]
        .filter((window) => at - window.from < COOLDOWN_MS)
        .some((window) =>
          window.reads.some(
            (read) => read.count + recent.filter((send) => notHeldBy(send, read)).length >= MAX_EMAILS_PER_WINDOW,
          ),
        );
    },
    storesNoMoreThanWentOut(raw: string): boolean {
      const window = mainParse(raw);
      if (window === null || !Number.isFinite(window.windowStart)) return true;
      const origin = windowOrigins.get(window.windowStart);
      if (origin === undefined) return false;
      const from = Math.min(window.windowStart, origin.appearedAt);
      return window.count <= origin.claimed + sends.filter((send) => send.at >= from).length;
    },
  };
}

type CapViolation = { readonly seed: number; readonly step: number; readonly rule: string };

async function runCapSequence(seed: number, steps: ReadonlyArray<CapStep>, isolateCount: number) {
  const isolates = [];
  for (const _ of Array.from({ length: isolateCount })) isolates.push(await loadIsolate());
  const store = makeRecordingStore();
  const reference = makeMainReference(isolateCount);
  const ledger = makeCandidateLedger(isolateCount);
  const totals = { candidate: 0, reference: 0 };
  const violations: CapViolation[] = [];

  for (const [index, step] of steps.entries()) {
    const isolate = isolates[step.isolate];
    if (isolate === undefined) throw new Error('unknown isolate');
    if (step.injected !== null) {
      store.data.set('email-cap:window', step.injected);
      reference.inject(step.injected);
      ledger.inject(step.injected, step.at);
    }
    const readable = step.mode.readFails ? undefined : store.data.get('email-cap:window');
    if (!step.mode.readFails) ledger.read({ isolate: step.isolate, raw: readable, at: step.at, step: index });
    store.mode = step.mode;
    store.puts.length = 0;

    const { allowed } = await isolate.reserveEmailSlot(store, step.at);
    const referenceAllows = reference.reserve(step);

    if (allowed) ledger.send(step.at, index);
    for (const raw of store.puts) {
      ledger.stored(raw, step.at, index);
      if (!ledger.storesNoMoreThanWentOut(raw)) violations.push({ seed, step: index, rule: 'stored more sends than went out' });
    }
    totals.candidate += allowed ? 1 : 0;
    totals.reference += referenceAllows ? 1 : 0;
    if (totals.candidate > totals.reference) violations.push({ seed, step: index, rule: 'more sends than main so far' });
    const deniedOnStoredFullWindow = !step.mode.readFails && mainDeniesOn(readable, step.at);
    if (!allowed && !deniedOnStoredFullWindow && !ledger.fullWindowBehind(step.isolate, step.at)) {
      violations.push({ seed, step: index, rule: 'denied without the cap sent in the last window' });
    }
  }
  return violations;
}

async function capViolations(options: { readonly seeds: number; readonly shape: CapShape }) {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const violations: CapViolation[] = [];
  for (const seed of Array.from({ length: options.seeds }, (_, index) => index + 1)) {
    violations.push(...(await runCapSequence(seed, generateCapSteps(seed, options.shape), options.shape.isolates)));
  }
  return violations;
}

describe('reserveEmailSlot: cumulative sends against a model of main over generated sequences', () => {
  it('never sends more than main so far and never denies without a full window of sends', async () => {
    const violations = await capViolations({
      seeds: 3000,
      shape: {
        length: 16,
        isolates: 3,
        gaps: [0, 1, SECOND, SECOND, 20 * SECOND, COOLDOWN_MS / 3, COOLDOWN_MS / 2, COOLDOWN_MS - 1, COOLDOWN_MS, COOLDOWN_MS + 1],
        injectionChance: 0.1,
      },
    });

    expect(violations.slice(0, 5)).toEqual([]);
  }, 60_000);

  it('keeps both rules when two isolates reserve densely around window boundaries', async () => {
    const violations = await capViolations({
      seeds: 3000,
      shape: {
        length: 20,
        isolates: 2,
        gaps: [0, 1, SECOND, SECOND, 10 * SECOND, 10 * SECOND, COOLDOWN_MS / 4, COOLDOWN_MS / 2, COOLDOWN_MS - 1, COOLDOWN_MS],
        injectionChance: 0.1,
      },
    });

    expect(violations.slice(0, 5)).toEqual([]);
  }, 60_000);
});

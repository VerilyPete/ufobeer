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
  it('treats a negative stored count as no window, allowing no more across isolates than a fresh window does', async () => {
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

  it('opens a new window at the reservation when the stored count is negative', async () => {
    const isolate = await loadIsolate();
    const store = storeHolding(JSON.stringify({ windowStart: 0, count: -2 }));

    await isolate.reserveEmailSlot(store, 10 * SECOND);

    expect(storedWindow(store)).toEqual({ windowStart: 10 * SECOND, count: 1 });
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

const PROPERTY_MODES: ReadonlyArray<SharedStoreMode> = [
  HEALTHY,
  HEALTHY,
  READ_FAILS,
  WRITE_FAILS,
  { readFails: true, writeFails: true },
];

type CapStep = { readonly isolate: number; readonly at: number; readonly mode: SharedStoreMode };

type CapShape = {
  readonly length: number;
  readonly isolates: number;
  readonly gaps: ReadonlyArray<number>;
};

function generateCapSteps(seed: number, shape: CapShape): ReadonlyArray<CapStep> {
  const random = seededRandom(seed);
  return Array.from({ length: shape.length }).reduce<ReadonlyArray<CapStep>>((steps) => {
    const previous = steps[steps.length - 1];
    const at = previous === undefined ? 0 : previous.at + pick(random, shape.gaps);
    const isolate = Math.floor(random() * shape.isolates);
    return [...steps, { isolate, at, mode: pick(random, PROPERTY_MODES) }];
  }, []);
}

type CapWindow = { readonly windowStart: number; readonly count: number };

function isOpenAt(window: CapWindow | undefined, at: number): window is CapWindow {
  return window !== undefined && at - window.windowStart < COOLDOWN_MS;
}

function countedIn(window: CapWindow | undefined, at: number): CapWindow {
  return isOpenAt(window, at) ? { windowStart: window.windowStart, count: window.count + 1 } : { windowStart: at, count: 1 };
}

function makeMainModel() {
  const stored: { window: CapWindow | undefined } = { window: undefined };
  const fallback = new Map<number, CapWindow>();
  const exhaustedAt = (window: CapWindow | undefined, at: number): boolean =>
    isOpenAt(window, at) && window.count >= MAX_EMAILS_PER_WINDOW;
  const usesFallback = (step: CapStep): boolean =>
    step.mode.readFails || (!exhaustedAt(stored.window, step.at) && step.mode.writeFails);
  return {
    denies(step: CapStep): boolean {
      if (!step.mode.readFails && exhaustedAt(stored.window, step.at)) return true;
      return usesFallback(step) && exhaustedAt(fallback.get(step.isolate), step.at);
    },
    recordSend(step: CapStep): void {
      if (usesFallback(step)) {
        fallback.set(step.isolate, countedIn(fallback.get(step.isolate), step.at));
        return;
      }
      stored.window = countedIn(stored.window, step.at);
    },
  };
}

type CapViolation = { readonly seed: number; readonly step: number; readonly rule: string };

async function runCapSequence(seed: number, steps: ReadonlyArray<CapStep>, isolateCount: number) {
  const isolates = [];
  for (const _ of Array.from({ length: isolateCount })) isolates.push(await loadIsolate());
  const store = makeModalStore();
  const main = makeMainModel();
  const sends: number[] = [];
  const violations: CapViolation[] = [];

  for (const [index, step] of steps.entries()) {
    const isolate = isolates[step.isolate];
    if (isolate === undefined) throw new Error('unknown isolate');
    const mainDenies = main.denies(step);
    const recentSends = sends.filter((sentAt) => step.at - sentAt < COOLDOWN_MS).length;
    store.mode = step.mode;

    const { allowed } = await isolate.reserveEmailSlot(store, step.at);

    if (allowed && mainDenies) violations.push({ seed, step: index, rule: 'allowed where main denies' });
    if (!allowed && recentSends < MAX_EMAILS_PER_WINDOW) {
      violations.push({ seed, step: index, rule: 'denied with fewer than the cap sent in the last window' });
    }
    if (allowed) {
      main.recordSend(step);
      sends.push(step.at);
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

describe('reserveEmailSlot: decisions against a reference model over generated sequences', () => {
  it('never allows where main would deny and never denies without a full window of sends', async () => {
    const violations = await capViolations({
      seeds: 3000,
      shape: {
        length: 16,
        isolates: 3,
        gaps: [0, 1, SECOND, SECOND, 20 * SECOND, COOLDOWN_MS / 3, COOLDOWN_MS / 2, COOLDOWN_MS - 1, COOLDOWN_MS, COOLDOWN_MS + 1],
      },
    });

    expect(violations.slice(0, 5)).toEqual([]);
  }, 60_000);

  it('keeps both bounds when two isolates reserve densely around window boundaries', async () => {
    const violations = await capViolations({
      seeds: 3000,
      shape: {
        length: 20,
        isolates: 2,
        gaps: [0, 1, SECOND, SECOND, 10 * SECOND, 10 * SECOND, COOLDOWN_MS / 4, COOLDOWN_MS / 2, COOLDOWN_MS - 1, COOLDOWN_MS],
      },
    });

    expect(violations.slice(0, 5)).toEqual([]);
  }, 60_000);
});

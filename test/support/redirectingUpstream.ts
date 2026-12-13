import { vi } from 'vitest';

export type RedirectingUpstream = {
  readonly fetch: typeof fetch;
  readonly followedTo: readonly string[];
};

export function redirectingUpstream(options: {
  readonly status: 301 | 302 | 303 | 307 | 308;
  readonly location: string;
  readonly redirectedBody: () => Response;
}): RedirectingUpstream {
  const followedTo: string[] = [];
  const fetchStub = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (init?.redirect === 'error') {
      throw new TypeError('redirect mode is set to error');
    }
    if (init?.redirect === 'manual') {
      return new Response(null, { status: options.status, headers: { Location: options.location } });
    }
    followedTo.push(options.location);
    return options.redirectedBody();
  });
  return { fetch: fetchStub, followedTo };
}

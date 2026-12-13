import { describe, it, expect } from 'vitest';
import { redact, truncate, stripQueryString, pathOnly, TRUNCATION_MARKER } from '../src/redact';

describe('redact', () => {
  it('redacts an Authorization header value', () => {
    expect(redact('Authorization: Bearer abc.def.ghi')).toContain('Authorization: [redacted]');
    expect(redact('Authorization: Bearer abc.def.ghi')).not.toContain('abc.def.ghi');
  });

  it('redacts an X-Api-Key header value', () => {
    expect(redact('X-Api-Key: sk_live_1234567890abcdef')).toContain('X-Api-Key: [redacted]');
    expect(redact('X-Api-Key: sk_live_1234567890abcdef')).not.toContain('sk_live_1234567890abcdef');
  });

  it('redacts an X-Admin-Secret header value', () => {
    expect(redact('X-Admin-Secret: topsecretvalue123')).toContain('X-Admin-Secret: [redacted]');
    expect(redact('X-Admin-Secret: topsecretvalue123')).not.toContain('topsecretvalue123');
  });

  it('redacts a Cookie header line', () => {
    const input = 'Cookie: session=abc123; other=xyz789';
    expect(redact(input)).toBe('Cookie: [redacted]');
  });

  it('redacts email addresses', () => {
    expect(redact('contact user@example.com for help')).toBe('contact [redacted-email] for help');
  });

  it('redacts long alphanumeric tokens that mix letters and digits', () => {
    const token = 'a1b2c3d4e5f6g7h8i9j0k1l2';
    expect(token.length).toBeGreaterThanOrEqual(24);
    expect(redact(`token=${token}`)).toBe('token=[redacted-token]');
  });

  it('does not redact ordinary long words with no digits', () => {
    expect(redact('responseStreamDisconnected')).toBe('responseStreamDisconnected');
  });

  it('does not redact short identifiers', () => {
    expect(redact('id123')).toBe('id123');
  });

  it('leaves unrelated text untouched', () => {
    expect(redact('Cannot read properties of undefined')).toBe('Cannot read properties of undefined');
  });
});

describe('truncate', () => {
  it('returns text unchanged when under the limit', () => {
    expect(truncate('short', 100)).toBe('short');
  });

  it('cuts text at the limit and appends the truncation marker', () => {
    const result = truncate('a'.repeat(50), 10);
    expect(result).toBe(`${'a'.repeat(10)}${TRUNCATION_MARKER}`);
  });

  it('returns text unchanged when exactly at the limit', () => {
    const text = 'a'.repeat(10);
    expect(truncate(text, 10)).toBe(text);
  });
});

describe('stripQueryString', () => {
  it('removes the query string but keeps scheme, host, and path', () => {
    expect(stripQueryString('https://api.ufobeer.app/beers?sid=13&fresh=true')).toBe(
      'https://api.ufobeer.app/beers',
    );
  });

  it('leaves a URL with no query string unchanged', () => {
    expect(stripQueryString('https://api.ufobeer.app/health')).toBe('https://api.ufobeer.app/health');
  });

  it('falls back to slicing at "?" for a non-parseable URL', () => {
    expect(stripQueryString('/relative/path?token=abc')).toBe('/relative/path');
  });
});

describe('pathOnly', () => {
  it('returns just the pathname, dropping scheme, host, and query', () => {
    expect(pathOnly('https://api.ufobeer.app/beers?sid=13')).toBe('/beers');
  });

  it('falls back to slicing at "?" for a non-parseable URL', () => {
    expect(pathOnly('/relative/path?token=abc')).toBe('/relative/path');
  });
});

const ADVERSARIAL_LENGTH = 32 * 1024;
const LINEAR_TIME_BUDGET_MS = 250;

const adversarialInputs: ReadonlyArray<{ readonly name: string; readonly text: string }> = [
  { name: "'a-' repeated", text: `${'a-'.repeat(ADVERSARIAL_LENGTH / 2)}a` },
  { name: "'u@' then 'a-' repeated", text: `u@${'a-'.repeat(ADVERSARIAL_LENGTH / 2)}` },
  { name: "'a+' repeated", text: `${'a+'.repeat(ADVERSARIAL_LENGTH / 2)}a` },
  { name: "'a=' repeated", text: `${'a='.repeat(ADVERSARIAL_LENGTH / 2)}a` },
  { name: "'=' run then a letter", text: `a${'='.repeat(ADVERSARIAL_LENGTH)}a` },
  { name: "'%2B' repeated", text: '%2B'.repeat(ADVERSARIAL_LENGTH / 3) },
  { name: "'aB/' repeated", text: 'aB/'.repeat(ADVERSARIAL_LENGTH / 3) },
  { name: "'1:' repeated", text: '1:'.repeat(ADVERSARIAL_LENGTH / 2) },
  { name: "'1::' repeated", text: '1::'.repeat(ADVERSARIAL_LENGTH / 3) },
  { name: "'1:1:1:1:1:1:1:1 ' repeated", text: '1:1:1:1:1:1:1:1 '.repeat(ADVERSARIAL_LENGTH / 16) },
];

function timeRedaction(text: string): number {
  const started = performance.now();
  redact(text);
  return performance.now() - started;
}

const SCALING_BASE_REPEATS = 10_000;
const SCALING_FACTOR = 4;
const SCALING_ALLOWANCE = 2;
const SCALING_TEST_TIMEOUT_MS = 60_000;

const scalingInputs: ReadonlyArray<{ readonly name: string; readonly build: (repeats: number) => string }> = [
  { name: "'%3D' run between letters", build: (repeats) => `a${'%3D'.repeat(repeats)}a` },
];

describe('redact: adversarial input', () => {
  it.each(adversarialInputs)('redacts 32 KB of $name within a linear-time budget', ({ text }) => {
    expect(timeRedaction(text)).toBeLessThan(LINEAR_TIME_BUDGET_MS);
  });

  it.each(scalingInputs)(
    'redacts $name in time that grows linearly with its length',
    ({ build }) => {
      const base = build(SCALING_BASE_REPEATS);
      const scaled = build(SCALING_BASE_REPEATS * SCALING_FACTOR);
      timeRedaction(base);
      const baseMs = timeRedaction(base);
      const scaledMs = timeRedaction(scaled);

      expect(scaledMs).toBeLessThan(Math.max(baseMs * SCALING_FACTOR * SCALING_ALLOWANCE, LINEAR_TIME_BUDGET_MS));
    },
    SCALING_TEST_TIMEOUT_MS,
  );

  it('still redacts an email address that follows a long run of local-part characters', () => {
    const text = `${'a-'.repeat(2000)} then user@example.com`;
    expect(redact(text)).not.toContain('user@example.com');
  });

  it('still redacts a token inside a long run of separators', () => {
    const text = `${'-'.repeat(2000)} a1b2c3d4e5f6g7h8i9j0k1l2m3 ${'-'.repeat(2000)}`;
    expect(redact(text)).not.toContain('a1b2c3d4e5f6g7h8i9j0k1l2m3');
  });

  it('keeps sentence punctuation after a redacted email address', () => {
    expect(redact('mail user@example.com.')).toBe('mail [redacted-email].');
  });
});

describe('redact: JSON-quoted header keys', () => {
  it('redacts an x-api-key value in a JSON object', () => {
    const result = redact('{"x-api-key":"sk_live_abcdef","path":"/beers"}');
    expect(result).not.toContain('sk_live_abcdef');
    expect(result).toContain('"path":"/beers"');
  });

  it('redacts an Authorization value in a JSON object, including escaped quotes', () => {
    const result = redact('{"Authorization":"Bearer a\\"b sekrit","status":500}');
    expect(result).not.toContain('sekrit');
    expect(result).toContain('"status":500');
  });

  it('redacts a single-quoted x-admin-secret value', () => {
    expect(redact("{'x-admin-secret': 'hunter2'}")).not.toContain('hunter2');
  });

  it('redacts a cookie value in a JSON object', () => {
    expect(redact('{"cookie":"session=abc123; other=xyz"}')).not.toContain('session=abc123');
  });
});

describe('redact: Base64 tokens', () => {
  it('redacts a whole Base64 token containing +, / and = padding', () => {
    expect(redact('key ab+cd/ef12GH34ij56KL78mn90op==')).toBe('key [redacted-token]');
  });

  it('redacts a Base64 token that starts with a slash', () => {
    expect(redact('key /b+cd/ef12GH34ij56KL78mn90opQR')).toBe('key [redacted-token]');
  });

  it('keeps the key in a key=value pair when redacting the value', () => {
    expect(redact(`ref=${'a1b2c3d4'.repeat(3)}==`)).toBe('ref=[redacted-token]');
  });
});

describe('redact: IP addresses', () => {
  it('redacts an IPv4 address', () => {
    expect(redact('client 203.0.113.42 failed')).toBe('client [redacted-ip] failed');
  });

  it('redacts an IPv6 address', () => {
    expect(redact('client 2001:db8::8a2e:370:7334 failed')).toBe('client [redacted-ip] failed');
  });

  it('does not treat a clock time as an IPv6 address', () => {
    expect(redact('retry at 12:30:45')).toBe('retry at 12:30:45');
  });
});

describe('redact: header lines with quoted values', () => {
  it('redacts every component of a cookie line whose first value is quoted', () => {
    expect(redact('Cookie: "pref=x"; session=hidden; theme=dark')).toBe('Cookie: [redacted]');
  });

  it('redacts the rest of an unquoted header line after a quoted value', () => {
    expect(redact('Authorization: "Bearer" hidden-credential')).toBe('Authorization: [redacted]');
  });

  it('redacts the rest of an unquoted x-api-key line after a single-quoted value', () => {
    expect(redact("x-api-key: 'part' hidden-rest")).toBe('x-api-key: [redacted]');
  });

  it('stops at the end of a quoted value only when the key was a quoted object key', () => {
    const result = redact('{"cookie":"pref=x; session=hidden","path":"/beers"}');
    expect(result).not.toContain('session=hidden');
    expect(result).toContain('"path":"/beers"');
  });
});

describe('redact: Base64 tokens without digits', () => {
  it('redacts a long run containing + and /', () => {
    expect(redact(`key ${'abcd+/ef'.repeat(4)} end`)).toBe('key [redacted-token] end');
  });

  it('redacts a long run ending in = padding', () => {
    expect(redact(`key ${'abcdEFGH'.repeat(3)}== end`)).toBe('key [redacted-token] end');
  });

  it('redacts a long mixed-case run containing /', () => {
    expect(redact(`key ${'aBcD/eFgH'.repeat(3)} end`)).toBe('key [redacted-token] end');
  });

  it('redacts a percent-encoded token', () => {
    expect(redact(`key ${encodeURIComponent('ab12+/ef'.repeat(4))} end`)).toBe('key [redacted-token] end');
  });
});

describe('redact: readable text stays readable', () => {
  it.each([
    'GET https://api.ufobeer.app/admin/dlq/acknowledge',
    'POST https://api.ufobeer.app/admin/cleanup/trigger',
    'failed in src/handlers/getBeerList/index',
    'set someVeryLongConfigurationKey=value',
    'retry at 12:34:56',
    'the enrichment queue consumer could not reach the upstream service',
    'GET https://api.ufobeer.app/beers/hello%20world%20again%20today',
  ])('leaves %s unchanged', (text) => {
    expect(redact(text)).toBe(text);
  });
});

describe('redact: IPv6 address forms', () => {
  it('redacts a full eight-group address with no hex letter', () => {
    expect(redact('client 2001:4860:4860:0:0:0:0:8888 failed')).toBe('client [redacted-ip] failed');
  });

  it('redacts a compressed address with eight colons', () => {
    expect(redact('client 2001:db8:1:2:3:4:5:: failed')).toBe('client [redacted-ip] failed');
  });

  it('redacts a compressed address with a leading double colon', () => {
    expect(redact('client ::1:2:3:4:5:6:7 failed')).toBe('client [redacted-ip] failed');
  });

  it('keeps a clock time with seconds', () => {
    expect(redact('retry at 12:34:56')).toBe('retry at 12:34:56');
  });

  it('keeps a run of nine colon-separated groups that is not an address', () => {
    expect(redact('ids 1:2:3:4:5:6:7:8:9')).toBe('ids 1:2:3:4:5:6:7:8:9');
  });

  it('keeps a run with two double colons that is not an address', () => {
    expect(redact('ids 1::2::3')).toBe('ids 1::2::3');
  });
});

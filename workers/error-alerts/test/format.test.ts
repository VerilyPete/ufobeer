import { describe, it, expect } from 'vitest';
import {
  buildSubject,
  buildBody,
  buildRawEmail,
  MAX_TRACES_PER_EMAIL,
  MAX_EXCEPTION_MESSAGE_LENGTH,
  MAX_LOG_MESSAGE_LENGTH,
  MAX_EMAIL_BODY_LENGTH,
  DEGRADED_COOLDOWN_MARKER,
  FROM_ADDRESS,
  MAX_SUBJECT_LENGTH,
  MAX_REQUEST_URL_LENGTH,
} from '../src/format';
import { TRUNCATION_MARKER } from '../src/redact';

// ---------------------------------------------------------------------------
// Factory helpers
// ---------------------------------------------------------------------------

type PartialTraceItem = {
  event?: TraceItem['event'];
  logs?: TraceLog[];
  exceptions?: TraceException[];
  scriptName?: string | null;
  outcome?: string;
  truncated?: boolean;
  cpuTime?: number;
  wallTime?: number;
  eventTimestamp?: number | null;
};

function makeTrace(overrides: PartialTraceItem = {}): TraceItem {
  return {
    event: overrides.event !== undefined ? overrides.event : makeFetchEvent(),
    logs: overrides.logs ?? [],
    exceptions: overrides.exceptions ?? [],
    scriptName: overrides.scriptName !== undefined ? overrides.scriptName : 'ufobeer-worker',
    outcome: overrides.outcome ?? 'exception',
    truncated: overrides.truncated ?? false,
    cpuTime: overrides.cpuTime ?? 10,
    wallTime: overrides.wallTime ?? 20,
    eventTimestamp: overrides.eventTimestamp !== undefined ? overrides.eventTimestamp : 1700000000000,
    diagnosticsChannelEvents: [],
    executionModel: 'stateless',
  };
}

function makeFetchEvent(method = 'GET', url = 'https://api.ufobeer.app/beers?store_id=13'): TraceItemFetchEventInfo {
  return {
    request: {
      method,
      url,
      headers: {},
      cf: undefined,
      getUnredacted() {
        return this;
      },
    },
  };
}

function makeQueueEvent(queue = 'beer-enrichment', batchSize = 5): TraceItemQueueEventInfo {
  return { queue, batchSize };
}

function makeScheduledEvent(cron = '*/20 * * * *', scheduledTime = 1700000000000): TraceItemScheduledEventInfo {
  return { cron, scheduledTime };
}

function makeException(overrides: Partial<TraceException> = {}): TraceException {
  return {
    timestamp: 1700000000000,
    name: overrides.name ?? 'TypeError',
    message: overrides.message ?? 'Cannot read properties of undefined',
    stack: overrides.stack,
  };
}

function makeLog(level: string, message: unknown, timestamp = 1700000000000): TraceLog {
  return { timestamp, level, message };
}

// ---------------------------------------------------------------------------
// buildSubject
// ---------------------------------------------------------------------------

describe('buildSubject', () => {
  it('includes outcome and request path for fetch events, without the query string', () => {
    const trace = makeTrace({
      outcome: 'exception',
      event: makeFetchEvent('GET', 'https://api.ufobeer.app/beers?store_id=13'),
    });

    expect(buildSubject(trace)).toBe('[UFO Beer] exception — GET /beers');
  });

  it('includes queue name for queue events', () => {
    const trace = makeTrace({
      outcome: 'exception',
      event: makeQueueEvent('beer-enrichment'),
    });

    expect(buildSubject(trace)).toBe('[UFO Beer] exception — queue: beer-enrichment');
  });

  it('says "scheduled" for cron events', () => {
    const trace = makeTrace({
      outcome: 'exception',
      event: makeScheduledEvent(),
    });

    expect(buildSubject(trace)).toBe('[UFO Beer] exception — scheduled');
  });

  it('includes only outcome when event is null', () => {
    const trace = makeTrace({ outcome: 'exception', event: null });

    expect(buildSubject(trace)).toBe('[UFO Beer] exception');
  });
});

describe('buildSubject: untrusted request paths', () => {
  it('redacts a secret-shaped path segment', () => {
    const trace = makeTrace({
      event: makeFetchEvent('GET', 'https://api.ufobeer.app/reset/a1b2c3d4e5f6g7h8i9j0k1l2m3'),
    });

    expect(buildSubject(trace)).not.toContain('a1b2c3d4e5f6g7h8i9j0k1l2m3');
  });

  it('cannot inject a header line through an unparseable request URL', () => {
    const trace = makeTrace({ event: makeFetchEvent('GET', '/x\r\nBcc: victim@example.net') });

    const raw = buildRawEmail(buildSubject(trace), 'body', 'to@example.com');
    const [headers] = raw.split('\r\n\r\n');

    expect(buildSubject(trace)).not.toMatch(/[\r\n]/);
    expect(headers?.split('\r\n').some((line) => line.startsWith('Bcc:'))).toBe(false);
  });

  it('caps the subject length', () => {
    const trace = makeTrace({ event: makeFetchEvent('GET', `https://api.ufobeer.app/${'segment/'.repeat(200)}`) });

    expect(buildSubject(trace).length).toBeLessThanOrEqual(MAX_SUBJECT_LENGTH + TRUNCATION_MARKER.length);
  });
});

// ---------------------------------------------------------------------------
// buildBody
// ---------------------------------------------------------------------------

describe('buildBody', () => {
  it('includes exception name and message', () => {
    const trace = makeTrace({
      exceptions: [makeException({ name: 'RangeError', message: 'Index out of range' })],
    });

    const body = buildBody([trace]);

    expect(body).toContain('RangeError: Index out of range');
  });

  it('includes error-level log messages', () => {
    const trace = makeTrace({
      logs: [makeLog('error', 'Something went wrong')],
    });

    const body = buildBody([trace]);

    expect(body).toContain('Something went wrong');
  });

  it('includes CPU and wall time', () => {
    const trace = makeTrace({ cpuTime: 42, wallTime: 99 });

    const body = buildBody([trace]);

    expect(body).toContain('CPU: 42ms | Wall: 99ms');
  });

  it('notes "[logs truncated]" when trace.truncated is true', () => {
    const trace = makeTrace({ truncated: true });

    const body = buildBody([trace]);

    expect(body).toContain('[logs truncated]');
  });

  it('does not note truncated when trace.truncated is false', () => {
    const trace = makeTrace({ truncated: false });

    const body = buildBody([trace]);

    expect(body).not.toContain('[logs truncated]');
  });

  it('caps traces at MAX_TRACES_PER_EMAIL', () => {
    const traces = Array.from({ length: MAX_TRACES_PER_EMAIL + 3 }, (_, i) =>
      makeTrace({ scriptName: `worker-${i}` })
    );

    const body = buildBody(traces);

    // Only the first MAX_TRACES_PER_EMAIL workers should appear
    expect(body).toContain('worker-0');
    expect(body).toContain(`worker-${MAX_TRACES_PER_EMAIL - 1}`);
    expect(body).not.toContain(`worker-${MAX_TRACES_PER_EMAIL}`);
  });

  it('appends omitted count message when batch exceeds cap', () => {
    const overflow = 3;
    const traces = Array.from({ length: MAX_TRACES_PER_EMAIL + overflow }, () => makeTrace());

    const body = buildBody(traces);

    expect(body).toContain(`... and ${overflow} more errors in this batch (omitted).`);
  });

  it('handles non-string log messages using JSON.stringify', () => {
    const trace = makeTrace({
      logs: [makeLog('error', { code: 42, detail: 'bad' })],
    });

    const body = buildBody([trace]);

    expect(body).toContain(JSON.stringify({ code: 42, detail: 'bad' }));
  });

  it('handles unserializable log messages gracefully', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const trace = makeTrace({
      logs: [makeLog('error', circular)],
    });

    const body = buildBody([trace]);

    expect(body).toContain('[unserializable]');
  });

  it('prepends suppressed count when suppressedCount > 0', () => {
    const trace = makeTrace();

    const body = buildBody([trace], 7);

    expect(body).toMatch(/^7 alerts were suppressed since last notification/);
  });

  it('does not prepend suppressed count when suppressedCount is 0', () => {
    const trace = makeTrace();

    const body = buildBody([trace], 0);

    expect(body).not.toContain('alerts were suppressed');
  });

  it('uses scriptName from trace and falls back to "unknown"', () => {
    const traceWithName = makeTrace({ scriptName: 'my-worker' });
    const traceWithNull = makeTrace({ scriptName: null });

    expect(buildBody([traceWithName])).toContain('Worker: my-worker');
    expect(buildBody([traceWithNull])).toContain('Worker: unknown');
  });

  it('omits Exceptions section when there are no exceptions', () => {
    const trace = makeTrace({ exceptions: [] });

    const body = buildBody([trace]);

    expect(body).not.toContain('--- Exceptions ---');
  });

  it('omits Error Logs section when there are no error-level logs', () => {
    const trace = makeTrace({
      logs: [makeLog('info', 'just info')],
    });

    const body = buildBody([trace]);

    expect(body).not.toContain('--- Error Logs ---');
  });

  it('separates multiple traces with a divider', () => {
    const traces = [
      makeTrace({ scriptName: 'worker-a' }),
      makeTrace({ scriptName: 'worker-b' }),
    ];

    const body = buildBody(traces);

    expect(body).toContain('========================================');
    expect(body).toContain('worker-a');
    expect(body).toContain('worker-b');
  });
});

// ---------------------------------------------------------------------------
// buildBody: query stripping, redaction, truncation
// ---------------------------------------------------------------------------

describe('buildBody: request URLs', () => {
  it('strips the query string from the request line', () => {
    const trace = makeTrace({
      event: makeFetchEvent('GET', 'https://api.ufobeer.app/beers?sid=13&fresh=true'),
    });

    const body = buildBody([trace]);

    expect(body).toContain('Request: GET https://api.ufobeer.app/beers');
    expect(body).not.toContain('sid=13');
    expect(body).not.toContain('fresh=true');
  });
});

describe('buildBody: untrusted request line', () => {
  it('redacts a secret-shaped path segment on the request line', () => {
    const trace = makeTrace({
      event: makeFetchEvent('GET', 'https://api.ufobeer.app/reset/a1b2c3d4e5f6g7h8i9j0k1l2m3'),
    });

    expect(buildBody([trace])).not.toContain('a1b2c3d4e5f6g7h8i9j0k1l2m3');
  });

  it('keeps an unparseable request URL on a single line', () => {
    const trace = makeTrace({ event: makeFetchEvent('GET', '/x\r\nOutcome: ok') });

    const lines = buildBody([trace]).split('\n');

    expect(lines.filter((line) => line.startsWith('Outcome:'))).toEqual(['Outcome: exception']);
  });

  it('caps the request URL length', () => {
    const trace = makeTrace({ event: makeFetchEvent('GET', `https://api.ufobeer.app/${'segment/'.repeat(200)}`) });

    const requestLine = buildBody([trace])
      .split('\n')
      .find((line) => line.startsWith('Request: '));

    expect(requestLine?.length).toBeLessThanOrEqual(
      'Request: GET '.length + MAX_REQUEST_URL_LENGTH + TRUNCATION_MARKER.length,
    );
  });
});

describe('buildBody: redaction', () => {
  it('redacts secret-shaped values out of exception messages', () => {
    const trace = makeTrace({
      exceptions: [makeException({ message: 'upstream call failed: Authorization: Bearer sekrit-abcdef' })],
    });

    const body = buildBody([trace]);

    expect(body).not.toContain('sekrit-abcdef');
    expect(body).toContain('Authorization: [redacted]');
  });

  it('redacts secret-shaped values out of log messages', () => {
    const trace = makeTrace({
      logs: [makeLog('error', 'contact user@example.com, cookie was Cookie: session=abc123')],
    });

    const body = buildBody([trace]);

    expect(body).not.toContain('user@example.com');
    expect(body).not.toContain('session=abc123');
    expect(body).toContain('[redacted-email]');
    expect(body).toContain('Cookie: [redacted]');
  });
});

describe('buildBody: oversized adversarial messages', () => {
  it('formats a 32 KB adversarial exception message within a linear-time budget', () => {
    const trace = makeTrace({
      exceptions: [makeException({ message: `u@${'a-'.repeat(16 * 1024)}` })],
      logs: [makeLog('error', `${'a+'.repeat(16 * 1024)}a`)],
    });

    const started = performance.now();
    buildBody([trace]);

    expect(performance.now() - started).toBeLessThan(250);
  });

  it('never leaves part of a token visible when the token straddles the message length limit', () => {
    const opaqueValue = 'a1b2c3d4'.repeat(4);
    const message = `${'x '.repeat((MAX_EXCEPTION_MESSAGE_LENGTH - 10) / 2)}${opaqueValue}`;
    const trace = makeTrace({ exceptions: [makeException({ message })] });

    const body = buildBody([trace]);

    expect(body).not.toContain(opaqueValue.slice(0, 10));
  });
});

describe('buildBody: truncation', () => {
  it('truncates an exception message independently at MAX_EXCEPTION_MESSAGE_LENGTH', () => {
    const trace = makeTrace({
      exceptions: [makeException({ message: 'x'.repeat(MAX_EXCEPTION_MESSAGE_LENGTH + 200) })],
    });

    const body = buildBody([trace]);

    expect(body).toContain(TRUNCATION_MARKER);
    expect(body).toContain('x'.repeat(MAX_EXCEPTION_MESSAGE_LENGTH));
    expect(body).not.toContain('x'.repeat(MAX_EXCEPTION_MESSAGE_LENGTH + 1));
  });

  it('truncates a log message independently at MAX_LOG_MESSAGE_LENGTH', () => {
    const trace = makeTrace({
      logs: [makeLog('error', 'y'.repeat(MAX_LOG_MESSAGE_LENGTH + 200))],
    });

    const body = buildBody([trace]);

    expect(body).toContain(TRUNCATION_MARKER);
    expect(body).toContain('y'.repeat(MAX_LOG_MESSAGE_LENGTH));
    expect(body).not.toContain('y'.repeat(MAX_LOG_MESSAGE_LENGTH + 1));
  });

  it('truncates the overall email body independently at MAX_EMAIL_BODY_LENGTH', () => {
    // Many exceptions per trace, across many traces, each message
    // individually under the per-field limit — only the total-body cap
    // can catch this.
    const manyExceptions = Array.from({ length: 20 }, () =>
      makeException({ message: 'z'.repeat(MAX_EXCEPTION_MESSAGE_LENGTH) }),
    );
    const traces = Array.from({ length: MAX_TRACES_PER_EMAIL }, () => makeTrace({ exceptions: manyExceptions }));

    const body = buildBody(traces);

    expect(body.length).toBeLessThanOrEqual(MAX_EMAIL_BODY_LENGTH + TRUNCATION_MARKER.length);
    expect(body).toContain(TRUNCATION_MARKER);
  });
});

// ---------------------------------------------------------------------------
// buildBody: degraded marker
// ---------------------------------------------------------------------------

describe('buildBody: degraded marker', () => {
  it('includes the degraded marker when degraded is true', () => {
    const trace = makeTrace();
    const body = buildBody([trace], undefined, true);
    expect(body).toContain(DEGRADED_COOLDOWN_MARKER);
  });

  it('omits the degraded marker when degraded is false', () => {
    const trace = makeTrace();
    const body = buildBody([trace], undefined, false);
    expect(body).not.toContain(DEGRADED_COOLDOWN_MARKER);
  });

  it('omits the degraded marker when degraded is not passed', () => {
    const trace = makeTrace();
    const body = buildBody([trace]);
    expect(body).not.toContain(DEGRADED_COOLDOWN_MARKER);
  });
});

// ---------------------------------------------------------------------------
// buildRawEmail
// ---------------------------------------------------------------------------

describe('buildRawEmail', () => {
  it('uses CRLF line endings throughout', () => {
    const raw = buildRawEmail('Test Subject', 'Hello body', 'dest@example.com');

    // Should not contain bare LF (only \r\n pairs)
    const withoutCRLF = raw.replace(/\r\n/g, '');
    expect(withoutCRLF).not.toContain('\n');
  });

  it('separates headers from body with CRLF+CRLF', () => {
    const raw = buildRawEmail('Test Subject', 'Hello body', 'dest@example.com');

    expect(raw).toContain('\r\n\r\n');
    const [headers, ...bodyParts] = raw.split('\r\n\r\n');
    expect(headers).toBeTruthy();
    expect(bodyParts.join('\r\n\r\n')).toContain('Hello body');
  });

  it('includes required headers: From, To, Date, Subject, MIME-Version, Content-Type', () => {
    const raw = buildRawEmail('Alert Subject', 'body text', 'dest@example.com');

    expect(raw).toContain(`From: ${FROM_ADDRESS}`);
    expect(raw).toContain('To: dest@example.com');
    expect(raw).toContain('Subject: Alert Subject');
    expect(raw).toContain('MIME-Version: 1.0');
    expect(raw).toContain('Content-Type: text/plain; charset=utf-8');
    // Date header should be present (value changes, just check key)
    expect(raw).toMatch(/^Date: /m);
  });

  it('uses the provided toAddress in To header', () => {
    const raw = buildRawEmail('Test', 'body', 'dest@example.com');
    expect(raw).toContain('To: dest@example.com');
  });

  it('includes Message-ID header with ufobeer.app domain', () => {
    const raw = buildRawEmail('Test', 'body', 'dest@example.com');

    expect(raw).toMatch(/^Message-ID: <.+@ufobeer\.app>/m);
  });
});

describe('buildBody: JSON inside log arguments', () => {
  it('redacts a header key in a JSON string passed as a log argument', () => {
    const trace = makeTrace({
      logs: [makeLog('error', [JSON.stringify({ 'X-Api-Key': 'hidden' })])],
    });

    expect(buildBody([trace])).not.toContain('hidden');
  });

  it('redacts a header key in a JSON string nested inside a logged object', () => {
    const trace = makeTrace({
      logs: [makeLog('error', [{ upstream: JSON.stringify({ authorization: 'Bearer hidden' }) }])],
    });

    expect(buildBody([trace])).not.toContain('hidden');
  });

  it('keeps the other log arguments readable', () => {
    const trace = makeTrace({
      logs: [makeLog('error', ['enrichment failed', JSON.stringify({ 'X-Api-Key': 'hidden' })])],
    });

    expect(buildBody([trace])).toContain('enrichment failed');
  });
});

describe('untrusted request paths: encoded credentials', () => {
  const encodedCredential = encodeURIComponent('ab12+/ef'.repeat(4));
  const trace = makeTrace({ event: makeFetchEvent('GET', `https://api.ufobeer.app/reset/${encodedCredential}`) });

  it('redacts a percent-encoded credential from the subject', () => {
    const subject = buildSubject(trace);

    expect(subject).not.toContain('ab12');
    expect(subject).not.toContain('%2B');
    expect(subject).toContain('[redacted-token]');
  });

  it('redacts a percent-encoded credential from the request line', () => {
    const requestLine = buildBody([trace])
      .split('\n')
      .find((line) => line.startsWith('Request: '));

    expect(requestLine).not.toContain('ab12');
    expect(requestLine).not.toContain('%2B');
    expect(requestLine).toContain('[redacted-token]');
  });

  it('keeps an ordinary admin route readable in the subject and request line', () => {
    const route = makeTrace({ event: makeFetchEvent('POST', 'https://api.ufobeer.app/admin/dlq/acknowledge') });

    expect(buildSubject(route)).toBe('[UFO Beer] exception — POST /admin/dlq/acknowledge');
    expect(buildBody([route])).toContain('Request: POST https://api.ufobeer.app/admin/dlq/acknowledge');
  });
});

describe('untrusted request paths: Unicode line separators', () => {
  const separators = ['\u2028', '\u2029', '\u0085'];

  it.each(separators.map((separator) => ({ code: separator.codePointAt(0)?.toString(16), separator })))(
    'replaces U+$code in the subject and the request line',
    ({ separator }) => {
      const trace = makeTrace({ event: makeFetchEvent('GET', `/x${separator}Bcc: someone`) });

      const requestLine = buildBody([trace])
        .split('\n')
        .find((line) => line.startsWith('Request: '));

      expect(buildSubject(trace)).not.toContain(separator);
      expect(requestLine).not.toContain(separator);
      expect(requestLine).toContain('Bcc: someone');
    },
  );
});

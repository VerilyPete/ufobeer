// Small, best-effort scrubbing of secret-shaped text before it is placed
// into an alert email. Not exhaustive by design — a short list of
// high-value patterns kept readable, not an attempt to catch everything.

// Marker appended whenever a field or the whole email body is cut short, so
// a reader can tell content was removed rather than the text simply ending.
export const TRUNCATION_MARKER = '… [truncated]';

type RedactionRule = {
  readonly pattern: RegExp;
  readonly replace: (match: string, groups: ReadonlyArray<string | undefined>) => string;
};

const TOKEN_MIN_LENGTH = 24;

const QUOTED_OR_LINE_VALUE = String.raw`(?:"(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^\r\n]+)`;

function headerPattern(keys: string): RegExp {
  return new RegExp(
    String.raw`\b(${keys})(?:(["'])\s*:\s*${QUOTED_OR_LINE_VALUE}|\s*:\s*[^\r\n]+)`,
    'gi',
  );
}

const TOKEN_CHAR = String.raw`(?:[A-Za-z0-9_+/-]|%2[BbFf])`;
const PADDING_NOT_BEFORE_TOKEN = String.raw`(?:=|%3[Dd](?!${TOKEN_CHAR}))`;
const ENCODED_PADDING_START_BEFORE_TOKEN = String.raw`%(?=3[Dd]${TOKEN_CHAR})`;
const TOKEN_RUN_WITH_PADDING = new RegExp(
  String.raw`(${TOKEN_CHAR}+)(${PADDING_NOT_BEFORE_TOKEN}*(?:${ENCODED_PADDING_START_BEFORE_TOKEN})?)(?=(${TOKEN_CHAR})?)`,
  'g',
);
const MIN_CASE_CHANGES_IN_SLASHED_TOKEN = 6;

function decodeTokenRun(run: string): string {
  return run.replace(/%2B/gi, '+').replace(/%2F/gi, '/').replace(/%3D/gi, '=');
}

function caseChanges(text: string): number {
  return [...text].filter((char, index) => {
    const previous = text[index - 1] ?? '';
    return /[a-z]/.test(previous) ? /[A-Z]/.test(char) : /[A-Z]/.test(previous) && /[a-z]/.test(char);
  }).length;
}

function looksLikeToken(run: string): boolean {
  if (run.length < TOKEN_MIN_LENGTH) return false;
  if (/[\d+=]/.test(run)) return true;
  return run.includes('/') && caseChanges(run) >= MIN_CASE_CHANGES_IN_SLASHED_TOKEN;
}

function redactTokenRun(run: string): string {
  return looksLikeToken(decodeTokenRun(run)) ? '[redacted-token]' : run;
}

function redactTokenWithPadding(options: {
  readonly run: string;
  readonly padding: string;
  readonly nextTokenChar: string | undefined;
}): string {
  const { run, padding, nextTokenChar } = options;
  if (padding !== '' && nextTokenChar === undefined) return redactTokenRun(`${run}${padding}`);
  return `${redactTokenRun(run)}${padding}`;
}

const IPV6_GROUP_COUNT = 8;

function ipv6Groups(part: string): ReadonlyArray<string> {
  return part === '' ? [] : part.split(':');
}

function isIpv6Address(candidate: string): boolean {
  const halves = candidate.split('::');
  if (halves.length > 2) return false;
  const groups = halves.flatMap(ipv6Groups);
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return false;
  if (halves.length === 1) return groups.length === IPV6_GROUP_COUNT;
  return groups.length >= 1 && groups.length < IPV6_GROUP_COUNT;
}

const REDACTION_RULES: ReadonlyArray<RedactionRule> = [
  // `Authorization: <value>` / `X-Api-Key: <value>` / `X-Admin-Secret: <value>` header lines
  // — consume the rest of the line, since a header value like `Bearer <token>` is more
  // than one whitespace-delimited word.
  {
    pattern: headerPattern('authorization|x-api-key|x-admin-secret'),
    replace: (_match, [header, quote]) => `${header ?? ''}${quote ?? ''}: [redacted]`,
  },
  // `Cookie: ...` header lines — redact the whole value, since a cookie
  // line typically packs more than one credential.
  {
    pattern: headerPattern('cookie'),
    replace: (_match, [, quote]) => `Cookie${quote ?? ''}: [redacted]`,
  },
  // Email addresses.
  {
    pattern: /[\w.+-]+(@[\w-]+\.[\w.-]*\w)?/g,
    replace: (match, [domain]) => (domain === undefined ? match : '[redacted-email]'),
  },
  {
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    replace: () => '[redacted-ip]',
  },
  {
    pattern: /(?<![\w:])(?:[0-9a-f]{0,4}:){2,8}[0-9a-f]{0,4}(?![\w:])/gi,
    replace: (match) => (isIpv6Address(match) ? '[redacted-ip]' : match),
  },
  // Long alphanumeric runs that mix letters and digits — tokens, API keys,
  // hashes, JWT segments — without flagging ordinary long English words
  // (which rarely contain digits).
  {
    pattern: TOKEN_RUN_WITH_PADDING,
    replace: (_match, [run, padding, nextTokenChar]) =>
      redactTokenWithPadding({ run: run ?? '', padding: padding ?? '', nextTokenChar }),
  },
];

function capturedGroups(replacerArgs: readonly unknown[]): ReadonlyArray<string | undefined> {
  const offsetIndex = replacerArgs.findIndex((arg) => typeof arg === 'number');
  return replacerArgs.slice(0, offsetIndex).map((arg) => (typeof arg === 'string' ? arg : undefined));
}

export function redact(text: string): string {
  return REDACTION_RULES.reduce(
    (acc, rule) =>
      acc.replace(rule.pattern, (match: string, ...replacerArgs: unknown[]) =>
        rule.replace(match, capturedGroups(replacerArgs)),
      ),
    text,
  );
}

export function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}${TRUNCATION_MARKER}`;
}

// Keeps scheme + host + path, drops the query string entirely.
export function stripQueryString(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    // Not a parseable absolute URL — conservatively cut everything from the
    // first `?` rather than risk leaking a query string we can't parse.
    const queryIndex = url.indexOf('?');
    return queryIndex === -1 ? url : url.slice(0, queryIndex);
  }
}

// Same idea as stripQueryString, but returns only the path (no scheme/host)
// for contexts — like the email subject — that already omit the host.
export function pathOnly(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    const queryIndex = url.indexOf('?');
    return queryIndex === -1 ? url : url.slice(0, queryIndex);
  }
}

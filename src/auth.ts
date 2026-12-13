// ============================================================================
// Authentication and Security Helpers
// ============================================================================

import type { Env, RequestContext } from './types';
import { MAX_USER_AGENT_LENGTH } from './constants';

/**
 * Timing-safe string comparison to prevent timing attacks on API key validation.
 * Hashes both inputs to fixed-length buffers to prevent length leakage.
 */
export async function timingSafeCompare(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const aEncoded = encoder.encode(a);
  const bEncoded = encoder.encode(b);

  // Hash both inputs to fixed-length 32-byte buffers to prevent length leakage
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', aEncoded),
    crypto.subtle.digest('SHA-256', bEncoded),
  ]);

  return crypto.subtle.timingSafeEqual(aHash, bHash);
}

/**
 * Hash an API key for storage (we don't want to log actual keys).
 *
 * Uses SHA-256 hashing and returns first 8 bytes (16 hex chars) as a
 * short identifier for audit logging purposes.
 *
 * NOTE: This truncation reduces collision resistance. The 8-byte hash is
 * intended only for log correlation and debugging, NOT cryptographic
 * identification. Full hash comparison is done separately via timingSafeCompare.
 */
export async function hashApiKey(apiKey: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(apiKey);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Validate API key from request headers.
 *
 * Extracts X-API-Key header and performs timing-safe comparison with
 * the configured API_KEY environment variable. Returns the hashed API key
 * for audit logging if valid.
 *
 * @param request - The incoming HTTP request
 * @param env - Environment bindings (contains API_KEY secret)
 * @param reqCtx - Request context for logging
 * @returns Object with valid flag and apiKeyHash (null if invalid)
 */
export async function validateApiKey(
  request: Request,
  env: Env,
  reqCtx: RequestContext
): Promise<{ valid: boolean; apiKeyHash: string | null }> {
  // Fail closed when the secret is not configured. Without this,
  // timingSafeCompare would hash TextEncoder's rendering of undefined (the
  // literal string "undefined") and a misconfigured deploy could be
  // authenticated by a client sending exactly that value.
  if (!env.API_KEY) {
    console.error('API_KEY not configured - rejecting request (fail closed)');
    return { valid: false, apiKeyHash: null };
  }

  const apiKey = request.headers.get('X-API-Key');

  if (!apiKey) {
    console.warn(JSON.stringify({
      event: 'auth_failed',
      reason: 'missing_api_key',
      requestId: reqCtx.requestId,
      clientIp: reqCtx.clientIp,
      userAgent: reqCtx.userAgent,
    }));
    return { valid: false, apiKeyHash: null };
  }

  const isValid = await timingSafeCompare(apiKey, env.API_KEY);

  if (isValid) {
    return { valid: true, apiKeyHash: await hashApiKey(apiKey) };
  }

  console.warn(JSON.stringify({
    event: 'auth_failed',
    reason: 'invalid_api_key',
    requestId: reqCtx.requestId,
    clientIp: reqCtx.clientIp,
    userAgent: reqCtx.userAgent,
    apiKeyPrefix: apiKey.substring(0, 2) + '...', // First 2 chars for debugging
  }));

  return { valid: false, apiKeyHash: null };
}

/**
 * Authorize admin access for /admin/* routes.
 *
 * Requires both valid API key (already checked) AND valid ADMIN_SECRET.
 * Validates the X-Admin-Secret header using timing-safe comparison.
 *
 * @param request - The incoming HTTP request
 * @param env - Environment bindings (contains ADMIN_SECRET)
 * @param reqCtx - Request context for audit logging
 * @returns Object with authorized flag and optional error message
 */
export async function authorizeAdmin(
  request: Request,
  env: Env,
  _reqCtx: RequestContext
): Promise<{ authorized: boolean; error?: string }> {
  // Check if ADMIN_SECRET is configured
  if (!env.ADMIN_SECRET) {
    console.error('ADMIN_SECRET not configured - admin endpoints disabled');
    return { authorized: false, error: 'Admin endpoints not configured' };
  }

  // Check for X-Admin-Secret header
  const adminSecret = request.headers.get('X-Admin-Secret');
  if (!adminSecret) {
    return { authorized: false, error: 'Missing admin credentials' };
  }

  // Timing-safe comparison
  if (!(await timingSafeCompare(adminSecret, env.ADMIN_SECRET))) {
    return { authorized: false, error: 'Invalid admin credentials' };
  }

  return { authorized: true };
}

const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;

/**
 * Authorize GET /reports/usage: `Authorization: Bearer <USAGE_REPORT_TOKEN>`,
 * compared timing-safe. Fails closed when the token is not configured. The
 * admin secret is not accepted here, and this token is accepted nowhere else.
 */
export async function authorizeUsageReport(request: Request, env: Env): Promise<boolean> {
  if (!env.USAGE_REPORT_TOKEN) {
    console.error('USAGE_REPORT_TOKEN not configured - rejecting report request (fail closed)');
    return false;
  }
  const token = BEARER_PATTERN.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (token === undefined) {
    return false;
  }
  return timingSafeCompare(token, env.USAGE_REPORT_TOKEN);
}

/**
 * Generate a unique request ID for tracking and correlation.
 *
 * Uses crypto.randomUUID() to generate a RFC4122 v4 UUID.
 * This ID is included in all responses and audit logs.
 */
export function generateRequestId(): string {
  return crypto.randomUUID();
}

/**
 * Extract client IP address from request headers.
 *
 * Cloudflare provides the real client IP via CF-Connecting-IP header.
 * Falls back to X-Forwarded-For if CF header is not available.
 *
 * @param request - The incoming HTTP request
 * @returns Client IP address or null if not available
 */
export function getClientIp(request: Request): string | null {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For');
}

/**
 * Extract client identifier for rate limiting.
 *
 * Uses client IP address only. X-Client-ID is intentionally ignored —
 * it is client-supplied and spoofable, which would allow rate limit bypass.
 * Truncates to 64 characters for database storage.
 *
 * After authentication, callers should override this with apiKeyHash
 * (see index.ts authedContext) for more stable per-client tracking.
 *
 * @param request - The incoming HTTP request
 * @returns Client identifier string (max 64 chars)
 */
export function getClientIdentifier(request: Request): string {
  const clientIp = getClientIp(request);
  return (clientIp || 'unknown').substring(0, 64);
}

/**
 * Create request context from incoming request.
 *
 * Initializes a RequestContext object with metadata for audit logging,
 * analytics, and request tracking. This context is passed through the
 * entire request lifecycle.
 *
 * @param request - The incoming HTTP request
 * @returns RequestContext object
 */
export function createRequestContext(request: Request): RequestContext {
  return {
    requestId: generateRequestId(),
    startTime: Date.now(),
    clientIdentifier: getClientIdentifier(request),
    apiKeyHash: null,
    clientIp: getClientIp(request),
    userAgent: request.headers.get('User-Agent')?.slice(0, MAX_USER_AGENT_LENGTH) ?? null,
  };
}

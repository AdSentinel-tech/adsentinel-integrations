/**
 * The tag-caching rule every AdSentinel integration follows, in one place.
 *
 *   - Normal cache: a bundle is fresh for its `ttlSeconds` (default 300 s), but
 *     never longer than {@link MAX_TTL_SECONDS} (900 s), whatever the control
 *     API sends.
 *   - Fallback: while the control API fails (outage, timeout, 5xx, malformed
 *     body), the last good bundle keeps being served for at most
 *     {@link FALLBACK_MAX_AGE_SECONDS} (1 h) after it was fetched; after that,
 *     nothing is injected (fail-open: the page renders without tags).
 *   - Rejection: a 401/403/404 (bad credentials, unknown host, site removed)
 *     drops the fallback immediately; old tags are never served for a site the
 *     control API no longer recognises.
 *   - Back-off: after a failed or rejected fetch, the control API is not asked
 *     again for {@link RETRY_AFTER_FAILURE_SECONDS} (60 s), so an outage never
 *     costs a request per page view.
 *
 * Pure helpers (no clock, no I/O), shared by `createBundleCache` and the
 * Cloudflare edge so both apply the same numbers.
 */
import { DEFAULT_TTL_SECONDS } from './constants.js';
import type { EdgeBundle } from './types.js';

/** The longest a bundle is ever treated as fresh, whatever `ttlSeconds` says. */
export const MAX_TTL_SECONDS = 900;

/** How long after it was fetched the last good bundle may still be served while the control API fails. */
export const FALLBACK_MAX_AGE_SECONDS = 3_600;

/** After a failed or rejected fetch, how long before the control API is asked again. */
export const RETRY_AFTER_FAILURE_SECONDS = 60;

/** The HTTP statuses that mean "this site is not (or no longer) served": the fallback is dropped at once. */
export const REJECTION_STATUSES: readonly number[] = [401, 403, 404];

/** True for a status that must clear the fallback rather than keep serving old tags. */
export function isRejectionStatus(status: number): boolean {
  return REJECTION_STATUSES.includes(status);
}

/**
 * How long a bundle is fresh, in seconds: its `ttlSeconds`, the default when
 * that is missing or not a positive number, and never more than {@link MAX_TTL_SECONDS}.
 */
export function bundleTtlSeconds(bundle: Pick<EdgeBundle, 'ttlSeconds'>): number {
  const ttl = bundle.ttlSeconds;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) return DEFAULT_TTL_SECONDS;
  return Math.min(ttl, MAX_TTL_SECONDS);
}

/** The bundle, fetched at `fetchedAt` (ms), is still fresh at `now` (ms). */
export function isBundleFresh(bundle: Pick<EdgeBundle, 'ttlSeconds'>, fetchedAt: number, now: number): boolean {
  return now - fetchedAt < bundleTtlSeconds(bundle) * 1000;
}

/** A bundle fetched at `fetchedAt` (ms) may still be served as a fallback at `now` (ms). */
export function isFallbackUsable(fetchedAt: number, now: number): boolean {
  return now - fetchedAt < FALLBACK_MAX_AGE_SECONDS * 1000;
}

/** A fetch that failed at `failedAt` (ms) still holds back a new attempt at `now` (ms). */
export function isRetryBackedOff(failedAt: number | null | undefined, now: number): boolean {
  return typeof failedAt === 'number' && now - failedAt < RETRY_AFTER_FAILURE_SECONDS * 1000;
}

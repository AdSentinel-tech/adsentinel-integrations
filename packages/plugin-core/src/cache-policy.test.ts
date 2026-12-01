/**
 * The shared caching rule: TTL capped at 900 s, fallback bounded to 1 h,
 * 401/403/404 as rejections, 60 s back-off.
 */
import { describe, it, expect } from 'vitest';
import {
  FALLBACK_MAX_AGE_SECONDS,
  MAX_TTL_SECONDS,
  RETRY_AFTER_FAILURE_SECONDS,
  bundleTtlSeconds,
  isBundleFresh,
  isFallbackUsable,
  isRejectionStatus,
  isRetryBackedOff,
} from './cache-policy.js';

describe('cache policy', () => {
  it('states the owner rule: 900 s, 1 h, 60 s', () => {
    expect(MAX_TTL_SECONDS).toBe(900);
    expect(FALLBACK_MAX_AGE_SECONDS).toBe(3_600);
    expect(RETRY_AFTER_FAILURE_SECONDS).toBe(60);
  });

  it('honours ttlSeconds, defaults to 300 s, never exceeds 900 s', () => {
    expect(bundleTtlSeconds({ ttlSeconds: 120 })).toBe(120);
    expect(bundleTtlSeconds({ ttlSeconds: 900 })).toBe(900);
    expect(bundleTtlSeconds({ ttlSeconds: 86_400 })).toBe(900);
    expect(bundleTtlSeconds({ ttlSeconds: 0 })).toBe(300);
    expect(bundleTtlSeconds({ ttlSeconds: -5 })).toBe(300);
    expect(bundleTtlSeconds({ ttlSeconds: Number.NaN })).toBe(300);
    expect(bundleTtlSeconds({} as { ttlSeconds: number })).toBe(300);
  });

  it('freshness, fallback and back-off windows', () => {
    expect(isBundleFresh({ ttlSeconds: 3_600 }, 0, 899_999)).toBe(true);
    expect(isBundleFresh({ ttlSeconds: 3_600 }, 0, 900_000)).toBe(false);
    expect(isFallbackUsable(0, 3_599_999)).toBe(true);
    expect(isFallbackUsable(0, 3_600_000)).toBe(false);
    expect(isRetryBackedOff(0, 59_999)).toBe(true);
    expect(isRetryBackedOff(0, 60_000)).toBe(false);
    expect(isRetryBackedOff(null, 0)).toBe(false);
  });

  it('401, 403 and 404 are rejections; 5xx and 429 are not', () => {
    expect([401, 403, 404].every(isRejectionStatus)).toBe(true);
    expect([400, 429, 500, 502, 503].some(isRejectionStatus)).toBe(false);
  });
});

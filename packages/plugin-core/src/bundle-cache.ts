/**
 * A stale-while-revalidate holder for a site's bundle, so a plugin fetches the
 * control API at most once per TTL and never blocks a page on it after the
 * first load.
 *
 * Runtime-agnostic counterpart of the Cloudflare edge's `loadBundle` caching
 * (`@adsentinel/cloudflare`): the store is pluggable and the clock is an
 * injectable `now`, so the policy can be exercised without a network or a real
 * timer.
 *
 * Policy (the shared rule in `cache-policy.ts`):
 *   - fresh within `ttlSeconds`, capped at 900 s: serve it, no fetch;
 *   - stale, fetched less than 1 h ago: serve it AND refresh in the background;
 *   - empty, or the last good bundle is older than 1 h: fetch once and serve the
 *     result, or null (fail-open: no tags);
 *   - a refresh that fails (outage, timeout, 5xx, malformed body) keeps the last
 *     good bundle, within that 1 h;
 *   - a 401/403/404 drops the last good bundle at once;
 *   - after a failed or rejected fetch, no new request for 60 s.
 */
import { isBundleFresh, isFallbackUsable, isRetryBackedOff } from './cache-policy.js';
import { fetchEdgeBundleResult } from './fetch-bundle.js';
import type { BundleCache, EdgeBundle, PluginSettings } from './types.js';

/**
 * Where the last good bundle lives. The default is in-memory; an adapter may pass a shared one. The
 * cache only serves what it fetched itself (it keeps the fetch time), and writes null to drop a bundle.
 */
export interface BundleStore {
  get(): EdgeBundle | null;
  set(bundle: EdgeBundle | null): void;
}

export interface BundleCacheOptions {
  /** The clock, in ms. Defaults to `Date.now`. Injectable so TTL can be tested without waiting. */
  now?: () => number;
  /** The backing store. Defaults to a per-cache in-memory slot. */
  store?: BundleStore;
}

function memoryStore(): BundleStore {
  let held: EdgeBundle | null = null;
  return {
    get: () => held,
    set: (bundle) => {
      held = bundle;
    },
  };
}

export function createBundleCache(settings: PluginSettings, opts: BundleCacheOptions = {}): BundleCache {
  const now = opts.now ?? (() => Date.now());
  const store = opts.store ?? memoryStore();
  // The clocks are this cache's own. A bundle an external store already held
  // before this cache fetched has an unknown age, so it is never served: it
  // could break the 1 h fallback limit.
  let fetchedAt: number | null = null;
  let failedAt: number | null = null;
  let inFlight: Promise<void> | null = null;

  function refresh(): Promise<void> {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const result = await fetchEdgeBundleResult(settings);
      const at = now();
      if (result.outcome === 'ok') {
        store.set(result.bundle);
        fetchedAt = at;
        failedAt = null;
        return;
      }
      failedAt = at;
      if (result.outcome === 'rejected') {
        // Bad credentials, unknown host, site removed: never serve the old tags again.
        store.set(null);
        fetchedAt = null;
      }
      // A transient failure keeps the last good bundle; its own age bounds how long it serves.
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  /** The held bundle when it may still be served (fresh or within the fallback window), else null. */
  function usable(at: number): EdgeBundle | null {
    const current = store.get();
    if (!current || fetchedAt === null || !isFallbackUsable(fetchedAt, at)) return null;
    return current;
  }

  return {
    async get(): Promise<EdgeBundle | null> {
      const at = now();
      const current = usable(at);
      if (current && fetchedAt !== null) {
        if (isBundleFresh(current, fetchedAt, at)) return current;
        // Stale but within the fallback window: serve it now, refresh in the
        // background (not awaited), unless a recent failure holds retries back.
        if (!isRetryBackedOff(failedAt, at)) void refresh();
        return current;
      }
      if (fetchedAt !== null) {
        // The last good bundle is past the fallback window: drop it.
        store.set(null);
        fetchedAt = null;
      }
      // Nothing to serve: during the back-off, inject nothing without asking again.
      if (isRetryBackedOff(failedAt, at)) return null;
      // Otherwise block on one fetch, then serve whatever it produced.
      await refresh();
      return usable(now());
    },
  };
}

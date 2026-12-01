/**
 * `createBundleCache` serves a fresh bundle within its TTL (capped at 900 s), serves
 * the stale one while a refresh runs, keeps the last good bundle when a refresh
 * fails for at most 1 h after it was fetched, drops it at once on 401/403/404, and
 * backs off 60 s after a failure.
 */
import { describe, it, expect, vi } from 'vitest';
import { createBundleCache } from './bundle-cache.js';
import type { EdgeBundle, PluginSettings } from './types.js';

/** Let the background refresh's microtasks settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function bundle(tagId: string, ttlSeconds = 300): EdgeBundle {
  return {
    host: 'example.com',
    active: true,
    generation: 1,
    mode: 'first-party',
    origin: 'https://example.com',
    servingHost: 'example.com',
    routePrefixes: ['abc'],
    ownPaths: ['/sdk.js'],
    tagId,
    markerPrefix: 'as',
    tags: `<script data-tag="${tagId}"></script>`,
    ttlSeconds,
  };
}

const SETTINGS: PluginSettings = { controlOrigin: 'https://page-kit.io', apiId: 'id', apiKey: 'key', siteHost: 'example.com' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('createBundleCache', () => {
  it('serves a fresh bundle within the TTL without fetching again', async () => {
    let clock = 1_000;
    const fetchImpl = vi.fn(async () => jsonResponse(bundle('first'))) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { now: () => clock });

    expect((await cache.get())?.tagId).toBe('first');
    clock += 100_000; // still under 300 s
    expect((await cache.get())?.tagId).toBe('first');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('serves the stale bundle while revalidating, then the fresh one', async () => {
    let clock = 1_000;
    let current = bundle('first');
    const fetchImpl = vi.fn(async () => jsonResponse(current)) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { now: () => clock });

    expect((await cache.get())?.tagId).toBe('first');

    clock += 301_000; // TTL elapsed
    current = bundle('second');
    // The stale bundle is served immediately, the refresh runs in the background.
    expect((await cache.get())?.tagId).toBe('first');
    await flush();
    // The background refresh has landed; the next read is fresh.
    expect((await cache.get())?.tagId).toBe('second');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good bundle when a refresh fails (fail-open)', async () => {
    let clock = 1_000;
    let healthy = true;
    const fetchImpl = vi.fn(async () => {
      if (!healthy) throw new Error('control plane down');
      return jsonResponse(bundle('first'));
    }) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { now: () => clock });

    expect((await cache.get())?.tagId).toBe('first');

    clock += 301_000;
    healthy = false;
    expect((await cache.get())?.tagId).toBe('first'); // stale served, refresh kicked
    await flush(); // refresh fails, last-good kept
    expect((await cache.get())?.tagId).toBe('first');
  });

  it('returns null when the very first fetch fails, and blocks on it', async () => {
    const fetchImpl = (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl });
    expect(await cache.get()).toBeNull();
  });

  it('caps a long ttlSeconds at 900 s', async () => {
    let clock = 1_000;
    const fetchImpl = vi.fn(async () => jsonResponse(bundle('first', 86_400))) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { now: () => clock });

    await cache.get();
    clock += 899_000;
    await cache.get();
    expect(fetchImpl).toHaveBeenCalledTimes(1); // still fresh under 900 s
    clock += 2_000; // 901 s: stale despite the 86 400 s the API asked for
    await cache.get();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('serves the last good bundle during an outage for at most 1 h after it was fetched, then nothing', async () => {
    let clock = 1_000;
    let healthy = true;
    const fetchImpl = vi.fn(async () => (healthy ? jsonResponse(bundle('first')) : jsonResponse({ error: 'boom' }, 503))) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { now: () => clock });

    expect((await cache.get())?.tagId).toBe('first'); // fetched at t0
    healthy = false;
    clock += 3_599_000; // 59 min 59 s after the fetch: still within the fallback
    expect((await cache.get())?.tagId).toBe('first');
    await flush();
    clock += 2_000; // past 1 h: the fallback has expired
    expect(await cache.get()).toBeNull();
    clock += 120_000; // even later, after the back-off: still nothing while the API fails
    expect(await cache.get()).toBeNull();
    healthy = true;
    clock += 120_000;
    expect((await cache.get())?.tagId).toBe('first'); // recovers on the next attempt
  });

  it.each([401, 403, 404])('drops the last good bundle immediately on %i', async (status) => {
    let clock = 1_000;
    let answer: Response | null = null;
    const fetchImpl = vi.fn(async () => answer ?? jsonResponse(bundle('first'))) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { now: () => clock });

    expect((await cache.get())?.tagId).toBe('first');
    clock += 301_000; // stale, well within the 1 h fallback
    answer = jsonResponse({ error: 'unauthorized' }, status);
    expect((await cache.get())?.tagId).toBe('first'); // served while the refresh runs
    await flush();
    expect(await cache.get()).toBeNull(); // rejected: no old tags
  });

  it('backs off 60 s after a failure instead of fetching on every call', async () => {
    let clock = 1_000;
    let healthy = true;
    const fetchImpl = vi.fn(async () => (healthy ? jsonResponse(bundle('first')) : jsonResponse({ error: 'boom' }, 500))) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { now: () => clock });

    await cache.get();
    healthy = false;
    clock += 301_000;
    await cache.get(); // stale: one background refresh, which fails
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 5; i++) {
      clock += 10_000;
      expect((await cache.get())?.tagId).toBe('first');
      await flush();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2); // 50 s of page views, no request
    clock += 11_000; // 61 s after the failure
    await cache.get();
    await flush();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('backs off 60 s when there is nothing to serve, too', async () => {
    let clock = 1_000;
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'unknown host' }, 404)) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { now: () => clock });

    expect(await cache.get()).toBeNull();
    clock += 59_000;
    expect(await cache.get()).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 2_000;
    expect(await cache.get()).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('never serves a bundle an external store held before this cache fetched it (unknown age)', async () => {
    let held: EdgeBundle | null = bundle('old');
    const store = { get: () => held, set: (b: EdgeBundle | null) => { held = b; } };
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'boom' }, 503)) as unknown as typeof fetch;
    const cache = createBundleCache({ ...SETTINGS, fetchImpl }, { store });
    expect(await cache.get()).toBeNull();
  });
});

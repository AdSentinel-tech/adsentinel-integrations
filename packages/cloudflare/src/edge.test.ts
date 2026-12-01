/**
 * The publisher edge, exercised without the
 * Workers runtime: path matching, the relayed request and its signed visitor
 * headers, the bundle cache (memory, Cache, stale, fail-open), the HTML injection
 * through a minimal rewriter, and the whole handler's branches.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { API_ID_HEADER, API_KEY_HEADER, DEFAULT_OWN_COOKIE_PREFIXES, EDGE_HEADERS, buildRelayRequest, handleEdgeRequest, injectTags, isOurPath, loadBundle, originRequest, ownCookiesOnly, resetBundleMemory, signEdge } from './edge.js';
import type { EdgeBundle, EdgeSettings, HtmlRewriterLike } from './edge.js';

const SETTINGS: EdgeSettings = { controlOrigin: 'https://page-kit.io', apiId: 'as_id', apiKey: 'the-key' };
const BUNDLE: EdgeBundle = {
  host: 'pub.example', active: true, generation: 3, mode: 'first-party', origin: 'https://www.pub.example', servingHost: 'page-kit.io',
  routePrefixes: ['qvarcts', 'vuqo'], ownPaths: ['/sdk.js', '/script/', '/l/', '/report'], tagId: 'Abc1234', markerPrefix: 'as', tags: '<script id="Abc1234"></script>\n<script>x</script>\n', ttlSeconds: 300,
};

function fakeCache(): Cache & { store: Map<string, Response> } {
  const store = new Map<string, Response>();
  return {
    store,
    match: async (key: RequestInfo | URL) => { const r = store.get(String(key)); return r ? r.clone() : undefined; },
    put: async (key: RequestInfo | URL, res: Response) => { store.set(String(key), res); },
    delete: async (key: RequestInfo | URL) => store.delete(String(key)),
  } as unknown as Cache & { store: Map<string, Response> };
}

function fakeRewriter(): () => HtmlRewriterLike {
  return () => {
    let handler: { element(e: { prepend(c: string, o?: { html?: boolean }): void }): void } | null = null;
    const api: HtmlRewriterLike = {
      on(_selector, handlers) { handler = handlers; return api; },
      transform(response) {
        let prepended = '';
        handler?.element({ prepend(content) { prepended = content; } });
        return new Response(prepended + '<head></head>', { headers: response.headers });
      },
    };
    return api;
  };
}

describe('isOurPath', () => {
  it('route prefix as the first segment, own paths by prefix or exact match', () => {
    expect(isOurPath('/qvarcts/abc/def/u/token', BUNDLE)).toBe(true);
    expect(isOurPath('/vuqo/x', BUNDLE)).toBe(true);
    expect(isOurPath('/sdk.js', BUNDLE)).toBe(true);
    expect(isOurPath('/script/www.pub.example.js', BUNDLE)).toBe(true);
    expect(isOurPath('/l/abc', BUNDLE)).toBe(true);
    expect(isOurPath('/report', BUNDLE)).toBe(true);
    expect(isOurPath('/reportage', BUNDLE)).toBe(false);
    expect(isOurPath('/skin/qvarcts', BUNDLE)).toBe(false);
    expect(isOurPath('/', BUNDLE)).toBe(false);
    expect(isOurPath('/sdk.json', BUNDLE)).toBe(false);
  });
});

describe('buildRelayRequest', () => {
  it('keeps method, path, query, body and headers; moves to the serving host; signs the visitor', async () => {
    const request = new Request('https://www.pub.example/qvarcts/a/b?x=1', {
      method: 'POST', body: 'payload',
      headers: { 'content-type': 'text/plain', cookie: 'a=b', authorization: 'Bearer site-token', 'cf-connecting-ip': '203.0.113.9', 'cf-ipcountry': 'fr', host: 'www.pub.example', 'cf-ray': 'r', 'x-forwarded-for': '1.1.1.1' },
    });
    const relayed = await buildRelayRequest(request, BUNDLE, SETTINGS, 1_700_000_000_000);
    expect(relayed.url).toBe('https://page-kit.io/qvarcts/a/b?x=1');
    // A first-party bundle names the publisher's own host as servingHost: the relay still goes to the control origin, never back to the edge.
    expect((await buildRelayRequest(new Request('https://www.pub.example/sdk.js'), { servingHost: 'www.pub.example' }, SETTINGS)).url).toBe('https://page-kit.io/sdk.js');
    expect(relayed.method).toBe('POST');
    expect(await relayed.text()).toBe('payload');
    // The site's cookie and its Authorization never leave the edge.
    expect(relayed.headers.get('cookie')).toBeNull();
    expect(relayed.headers.get('authorization')).toBeNull();
    expect(relayed.headers.get('content-type')).toBe('text/plain');
    expect(relayed.headers.get('cf-ray')).toBeNull();
    expect(relayed.headers.get('x-forwarded-for')).toBeNull();
    expect(relayed.headers.get(EDGE_HEADERS.host)).toBe('www.pub.example');
    expect(relayed.headers.get(EDGE_HEADERS.ip)).toBe('203.0.113.9');
    expect(relayed.headers.get(EDGE_HEADERS.country)).toBe('FR');
    expect(relayed.headers.get(EDGE_HEADERS.ts)).toBe('1700000000000');
    expect(relayed.headers.get(EDGE_HEADERS.sig)).toBe(await signEdge('the-key', { ts: '1700000000000', host: 'www.pub.example', ip: '203.0.113.9', country: 'FR' }));
    expect(relayed.redirect).toBe('manual');
  });

  it('only AdSentinel\'s own cookies travel: the site\'s sign-in, session and preference cookies stay', async () => {
    const request = new Request('https://www.pub.example/qvarcts/a/b', {
      headers: {
        cookie: 'session=s3cr3t; as_uid=1; __as_seen=2; img_Ab12=3; wp_logged_in=x; kq9zXbE5=4; theme=dark',
        authorization: 'Basic dXNlcjpwYXNz', 'proxy-authorization': 'Basic eA==', 'x-as-cookie': 'session=s3cr3t',
      },
    });
    const relayed = await buildRelayRequest(request, { servingHost: 'www.pub.example', ownCookiePrefixes: ['as_', '__as', 'img_', 'kq9zXb'] }, SETTINGS);
    expect(relayed.headers.get('cookie')).toBe('as_uid=1; __as_seen=2; img_Ab12=3; kq9zXbE5=4');
    expect(relayed.headers.get('authorization')).toBeNull();
    expect(relayed.headers.get('proxy-authorization')).toBeNull();
    expect(relayed.headers.get('x-as-cookie')).toBeNull();
    // A bundle from an older control API (no list): the fixed default prefixes.
    const older = await buildRelayRequest(request, { servingHost: 'www.pub.example' }, SETTINGS);
    expect(older.headers.get('cookie')).toBe('as_uid=1; __as_seen=2; img_Ab12=3');
    // No own cookie left: no Cookie header at all.
    expect((await buildRelayRequest(new Request('https://www.pub.example/sdk.js', { headers: { cookie: 'session=x' } }), BUNDLE, SETTINGS)).headers.get('cookie')).toBeNull();
  });

  it('ownCookiesOnly keeps pairs by name prefix, never by value', () => {
    expect(ownCookiesOnly('a=as_1; as_b=2; =as_3; bad; x__as=4', DEFAULT_OWN_COOKIE_PREFIXES)).toBe('as_b=2');
    expect(ownCookiesOnly(null, DEFAULT_OWN_COOKIE_PREFIXES)).toBe('');
    expect(ownCookiesOnly('a=1', ['', 'b'])).toBe('');
  });

  it('a GET carries no body', async () => {
    const relayed = await buildRelayRequest(new Request('https://www.pub.example/sdk.js'), BUNDLE, SETTINGS);
    expect(relayed.body).toBeNull();
  });
});

// The bundle's in-memory layer lives for the isolate: start each test without it.
beforeEach(() => resetBundleMemory());

describe('loadBundle', () => {
  it('fetches with the credentials, caches, then serves the cache without a subrequest', async () => {
    const cache = fakeCache();
    let calls = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      expect(String(input)).toBe('https://page-kit.io/plugin-support/edge-bundle?host=www.pub.example');
      expect(new Headers(init?.headers).get(API_ID_HEADER)).toBe('as_id');
      expect(new Headers(init?.headers).get(API_KEY_HEADER)).toBe('the-key');
      return new Response(JSON.stringify(BUNDLE), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher, cache })).toMatchObject({ generation: 3 });
    expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher, cache })).toMatchObject({ generation: 3 });
    expect(calls).toBe(1);
  });

  it('a failing control plane serves the stale copy (under 1 h old), and nothing when there is none', async () => {
    const cache = fakeCache();
    const stale = new Response(JSON.stringify({ ...BUNDLE, cachedAt: Date.now() - 1_800_000 }));
    cache.store.set('https://page-kit.io/plugin-support/edge-bundle?host=www.pub.example', stale);
    const failing = (async () => new Response('nope', { status: 503 })) as typeof fetch;
    expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: failing, cache })).toMatchObject({ generation: 3 });
    expect(await loadBundle(SETTINGS, 'other.example', { fetch: failing, cache })).toBeNull();
    const throwing = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
    expect(await loadBundle(SETTINGS, 'other.example', { fetch: throwing, cache })).toBeNull();
  });

  it('Snippet (no Cache API): ONE subrequest per TTL, from the isolate memory, never Cache API calls (Pro plan = 2 subrequests)', async () => {
    let calls = 0;
    const fetcher = (async () => { calls++; return new Response(JSON.stringify(BUNDLE)); }) as typeof fetch;
    for (let i = 0; i < 5; i++) expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher })).toMatchObject({ generation: 3 });
    expect(calls).toBe(1);
  });

  it('a failed refresh with nothing held is not retried for 60 s (no subrequest per page), then is', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const failing = (async () => { calls++; return new Response('nope', { status: 503 }); }) as typeof fetch;
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: failing })).toBeNull();
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: failing })).toBeNull();
      expect(calls).toBe(1);
      vi.advanceTimersByTime(61_000);
      await loadBundle(SETTINGS, 'www.pub.example', { fetch: failing });
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps the TTL at 900 s whatever ttlSeconds says', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetcher = (async () => { calls++; return new Response(JSON.stringify({ ...BUNDLE, ttlSeconds: 86_400 })); }) as typeof fetch;
      await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher });
      vi.advanceTimersByTime(899_000);
      await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher });
      expect(calls).toBe(1);
      vi.advanceTimersByTime(2_000);
      await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher });
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Snippet: during an outage the last good copy serves for 1 h after its fetch, then nothing; one attempt per 60 s', async () => {
    vi.useFakeTimers();
    try {
      let healthy = true;
      let calls = 0;
      const fetcher = (async () => { calls++; return healthy ? new Response(JSON.stringify(BUNDLE)) : new Response('down', { status: 503 }); }) as typeof fetch;
      await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher });
      healthy = false;
      vi.advanceTimersByTime(301_000);
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher })).toMatchObject({ generation: 3 });
      expect(calls).toBe(2);
      vi.advanceTimersByTime(30_000);
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher })).toMatchObject({ generation: 3 });
      expect(calls).toBe(2); // backed off
      vi.advanceTimersByTime(3_600_000 - 331_000 - 1_000); // 59 min 59 s after the fetch
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher })).toMatchObject({ generation: 3 });
      vi.advanceTimersByTime(2_000); // past 1 h, still in the back-off
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher })).toBeNull();
      vi.advanceTimersByTime(61_000); // a new attempt, which fails: still nothing
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Worker: a Cache API copy older than 1 h is not served, and is written with max-age 3600', async () => {
    const cache = fakeCache();
    cache.store.set('https://page-kit.io/plugin-support/edge-bundle?host=www.pub.example', new Response(JSON.stringify({ ...BUNDLE, cachedAt: Date.now() - 3_601_000 })));
    const failing = (async () => new Response('nope', { status: 503 })) as typeof fetch;
    expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: failing, cache })).toBeNull();
    resetBundleMemory();
    const ok = (async () => new Response(JSON.stringify(BUNDLE))) as typeof fetch;
    await loadBundle(SETTINGS, 'www.pub.example', { fetch: ok, cache });
    expect(cache.store.get('https://page-kit.io/plugin-support/edge-bundle?host=www.pub.example')?.headers.get('cache-control')).toBe('public, max-age=3600');
  });

  it.each([401, 403, 404])('a %i drops the copy at once, from memory and from the Cache API', async (status) => {
    vi.useFakeTimers();
    try {
      const cache = fakeCache();
      let answer = 200;
      const fetcher = (async () => (answer === 200 ? new Response(JSON.stringify(BUNDLE)) : new Response('no', { status: answer }))) as typeof fetch;
      await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher, cache });
      vi.advanceTimersByTime(301_000);
      answer = status;
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher, cache })).toBeNull();
      expect(cache.store.size).toBe(0);
      vi.advanceTimersByTime(10_000);
      expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher, cache })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the settings request carries a timeout signal', async () => {
    let signal: AbortSignal | undefined;
    const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => { signal = init?.signal ?? undefined; return new Response(JSON.stringify(BUNDLE)); }) as typeof fetch;
    await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher });
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('a malformed bundle is refused', async () => {
    const fetcher = (async () => new Response(JSON.stringify({ hello: 1 }))) as typeof fetch;
    expect(await loadBundle(SETTINGS, 'www.pub.example', { fetch: fetcher })).toBeNull();
  });
});

describe('injectTags', () => {
  it('prepends the tags into <head> of HTML only', async () => {
    const html = new Response('<head></head>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
    expect(await injectTags(html, BUNDLE.tags, fakeRewriter()).text()).toBe(BUNDLE.tags + '<head></head>');
    const json = new Response('{}', { headers: { 'content-type': 'application/json' } });
    expect(injectTags(json, BUNDLE.tags, fakeRewriter())).toBe(json);
    expect(injectTags(html, '', fakeRewriter())).toBe(html);
  });
});

describe('handleEdgeRequest', () => {
  function runtime(bundle: EdgeBundle | null, origin: (r: Request) => Response) {
    const seen: Request[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      seen.push(req);
      if (req.url.startsWith('https://page-kit.io/plugin-support/')) return bundle ? new Response(JSON.stringify(bundle)) : new Response('x', { status: 503 });
      if (req.url.startsWith('https://page-kit.io/')) return new Response('relayed:' + new URL(req.url).pathname, { headers: { 'x-from': 'worker' } });
      return origin(req);
    }) as typeof fetch;
    return { seen, rt: { fetch: fetcher, cache: fakeCache(), rewriter: fakeRewriter() } };
  }
  const page = () => new Response('<head></head>', { headers: { 'content-type': 'text/html' } });

  it('relays our paths to the serving host with the signed headers', async () => {
    const { seen, rt } = runtime(BUNDLE, page);
    const res = await handleEdgeRequest(new Request('https://www.pub.example/script/www.pub.example.js'), SETTINGS, rt);
    expect(await res.text()).toBe('relayed:/script/www.pub.example.js');
    expect(res.headers.get('x-from')).toBe('worker');
    const relayed = seen.find((r) => r.url === 'https://page-kit.io/script/www.pub.example.js')!;
    expect(relayed.headers.get(EDGE_HEADERS.sig)).toBeTruthy();
  });

  it('injects the tags into the origin\'s HTML pages, not into other responses', async () => {
    const { rt } = runtime(BUNDLE, page);
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/skins/1'), SETTINGS, rt)).text()).toBe(BUNDLE.tags + '<head></head>');
    const { rt: rt2 } = runtime(BUNDLE, () => new Response('img', { headers: { 'content-type': 'image/png' } }));
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/a.png'), SETTINGS, rt2)).text()).toBe('img');
  });

  it('inactive site: relays still, injects nothing', async () => {
    const { rt } = runtime({ ...BUNDLE, active: false, tags: '' }, page);
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/'), SETTINGS, rt)).text()).toBe('<head></head>');
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/sdk.js'), SETTINGS, rt)).text()).toBe('relayed:/sdk.js');
  });

  it('hosted site: nothing is relayed, a path that looks like ours is the site\'s own and reaches its origin', async () => {
    const { seen, rt } = runtime({ ...BUNDLE, mode: 'hosted' }, (r) => new Response('origin:' + new URL(r.url).pathname));
    for (const path of ['/health', '/resources', '/fonts/a.woff2', '/sdk.js', '/qvarcts/a/b']) {
      expect(await (await handleEdgeRequest(new Request('https://www.pub.example' + path, { headers: { cookie: 'session=s3cr3t' } }), SETTINGS, rt)).text()).toBe('origin:' + path);
    }
    expect(seen.some((r) => r.url.startsWith('https://page-kit.io/') && !r.url.includes('/plugin-support/'))).toBe(false);
  });

  it('excludePaths: a path of the site that looks like ours is never relayed', async () => {
    const { seen, rt } = runtime({ ...BUNDLE, ownPaths: [...BUNDLE.ownPaths, '/resources'], excludePaths: ['/resources', '/sdk.js'] }, (r) => new Response('origin:' + new URL(r.url).pathname));
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/resources'), SETTINGS, rt)).text()).toBe('origin:/resources');
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/sdk.js'), SETTINGS, rt)).text()).toBe('origin:/sdk.js');
    // Everything else of ours is still relayed.
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/qvarcts/a/b'), SETTINGS, rt)).text()).toBe('relayed:/qvarcts/a/b');
    expect(seen.some((r) => r.url === 'https://page-kit.io/resources')).toBe(false);
  });

  it('skipTagCookies: an ad-free member gets the page without tags; others get them', async () => {
    const { rt } = runtime({ ...BUNDLE, skipTagCookies: ['member_adfree'] }, page);
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/', { headers: { cookie: 'theme=dark; member_adfree=1' } }), SETTINGS, rt)).text()).toBe('<head></head>');
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/', { headers: { cookie: 'theme=dark' } }), SETTINGS, rt)).text()).toBe(BUNDLE.tags + '<head></head>');
  });

  it('no bundle (control plane down, bad credentials): the site is served as if we did not exist', async () => {
    const { seen, rt } = runtime(null, page);
    const res = await handleEdgeRequest(new Request('https://www.pub.example/qvarcts/a/b'), SETTINGS, rt);
    expect(await res.text()).toBe('<head></head>');
    expect(seen.some((r) => r.url.startsWith('https://page-kit.io/qvarcts'))).toBe(false);
  });

  it('an exception anywhere passes the request through', async () => {
    const rt = { fetch: (async (input: RequestInfo | URL) => (String(input).includes('plugin-support') ? (() => { throw new Error('boom'); })() : page())) as typeof fetch };
    expect(await (await handleEdgeRequest(new Request('https://www.pub.example/'), SETTINGS, rt)).text()).toBe('<head></head>');
  });
});

describe('originRequest', () => {
  it('re-targets the path and query at the override, keeps method and headers; no override = the same request', () => {
    const request = new Request('https://www.pub.example/a/b?x=1', { headers: { cookie: 'c=d' } });
    const moved = originRequest(request, { originOverride: 'http://127.0.0.1:9000' });
    expect(moved.url).toBe('http://127.0.0.1:9000/a/b?x=1');
    expect(moved.headers.get('cookie')).toBe('c=d');
    expect(originRequest(request, {})).toBe(request);
  });
});

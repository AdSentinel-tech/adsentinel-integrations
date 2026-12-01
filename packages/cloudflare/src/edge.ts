// The publisher edge: the one artefact a publisher installs on its own Cloudflare zone.
//
// Runs as a Snippet (`snippet.ts`, settings baked at build) or a Worker (`worker.ts`, settings from env).
// It fetches the site's edge bundle from the control API (the generation, the serving host, the path
// sets, the tags) through `@adsentinel/plugin-core` and keeps it for its TTL (at most 900 s) in the
// isolate's memory (plus the Cloudflare `Cache` for the Worker entry only); during a control-plane
// failure the last good bundle serves for at most 1 h after it was fetched, a 401/403/404 drops it at
// once, and a failed fetch is not retried for 60 s. Then:
//   - for a custom-domain (first-party) site only, relays to the control origin every request whose path
//     belongs to AdSentinel (a route prefix as its first segment, or one of the own endpoint paths) and
//     that the site does not exclude, with the visitor's host, IP and country in signed `x-as-edge-*`
//     headers the control API verifies, WITHOUT the site's credentials: `Authorization` is dropped and
//     only AdSentinel's own cookies travel;
//   - injects the site's tags at the start of `<head>` of every HTML page the origin answers, unless the
//     visitor carries one of the site's "no tag" cookies;
//   - passes everything else through untouched.
// Fail-open everywhere: without a bundle (control API down, bad credentials) the site is served as if
// AdSentinel did not exist. A thrown exception in a Snippet is a 1101 for the visitor, so nothing here
// throws out.
import { FALLBACK_MAX_AGE_SECONDS, edgeBundleUrl, fetchEdgeBundleResult, isBundleFresh, isFallbackUsable, isOwnPath, isRetryBackedOff } from '@adsentinel/plugin-core';
import type { EdgeBundle } from '@adsentinel/plugin-core';

export { API_ID_HEADER, API_KEY_HEADER, BUNDLE_PATH } from '@adsentinel/plugin-core';

export interface EdgeSettings {
  /** The control / serving origin, e.g. `https://page-kit.io`. */
  controlOrigin: string;
  /** The site's plugin credentials (console → Domain → Serving). */
  apiId: string;
  apiKey: string;
  /** The host the bundle is asked for (defaults to the request's host). */
  siteHost?: string;
  /**
   * Where pass-through requests go instead of the zone's own origin, e.g.
   * `http://127.0.0.1:9000` for a local bench or a Worker fronting an origin
   * that is not behind the zone. Unset: `fetch(request)`, the zone's origin.
   */
  originOverride?: string;
}

export type { EdgeBundle };

/** The signed visitor headers the edge adds to a relayed request; the control API verifies them with the site's api key. */
export const EDGE_HEADERS = { host: 'x-as-edge-host', ip: 'x-as-edge-ip', country: 'x-as-edge-country', ts: 'x-as-edge-ts', sig: 'x-as-edge-sig' } as const;
/**
 * Never forwarded to AdSentinel: the site's credentials stay on the site's domain (its sign-in cookies
 * live on the domain the edge runs on). `x-as-cookie` (a cookie carrier the control API reads) is
 * dropped too: no AdSentinel client sets it.
 */
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'x-as-cookie'];
/** AdSentinel's own cookie name prefixes when the bundle does not list them (an older control API). */
export const DEFAULT_OWN_COOKIE_PREFIXES = ['as_', '__as', 'img_'];

/** The `Cookie` header restricted to AdSentinel's own cookies; '' when none is left. */
export function ownCookiesOnly(cookieHeader: string | null, prefixes: readonly string[]): string {
  if (!cookieHeader) return '';
  return cookieHeader.split(';').map((part) => part.trim()).filter((pair) => {
    const eq = pair.indexOf('=');
    if (eq <= 0) return false;
    const name = pair.slice(0, eq);
    return prefixes.some((prefix) => prefix && name.startsWith(prefix));
  }).join('; ');
}

/** Hop-by-hop and Cloudflare-internal headers a relayed request must not carry over. */
const DROP_REQUEST_HEADERS = ['host', 'cf-connecting-ip', 'cf-ray', 'cf-visitor', 'cf-ipcountry', 'cf-worker', 'cf-ew-via', 'x-forwarded-proto', 'x-forwarded-for', 'x-real-ip', 'content-length', 'connection', 'keep-alive', 'transfer-encoding'];

/** `pathname` is one of `paths` (an entry ending with `/` is a prefix, else an exact path). */
export function matchesPathList(pathname: string, paths: readonly string[] | undefined): boolean {
  return (paths ?? []).some((p) => (p.endsWith('/') ? pathname.startsWith(p) : pathname === p));
}

/** The request carries one of `names` as a cookie. */
export function hasAnyCookie(cookieHeader: string | null, names: readonly string[] | undefined): boolean {
  if (!cookieHeader || !names || names.length === 0) return false;
  const present = new Set(cookieHeader.split(';').map((pair) => pair.trim().split('=')[0]));
  return names.some((name) => name && present.has(name));
}

/** True when the path is ours: first segment in `routePrefixes`, or one of `ownPaths`. Same test as every adapter. */
export const isOurPath = isOwnPath;

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The visitor signature the control API verifies: HMAC-SHA256(apiKey, `ts\nhost\nip\ncountry`), base64url. */
export async function signEdge(apiKey: string, fields: { ts: string; host: string; ip: string; country: string }): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(apiKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${fields.ts}\n${fields.host}\n${fields.ip}\n${fields.country}`));
  return base64url(new Uint8Array(sig));
}

/**
 * The relayed request: same method, path, query, headers and body, on the
 * control origin (the server that answered the bundle — for a first-party
 * site `servingHost` is the publisher's own host, i.e. this edge), plus the
 * signed visitor headers.
 */
export async function buildRelayRequest(request: Request, bundle: Pick<EdgeBundle, 'servingHost' | 'ownCookiePrefixes'>, settings: EdgeSettings, now: number = Date.now()): Promise<Request> {
  const url = new URL(request.url);
  const siteHost = settings.siteHost || url.host;
  const target = new URL(url.pathname + url.search, settings.controlOrigin);
  const headers = new Headers();
  request.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (DROP_REQUEST_HEADERS.includes(lower) || CREDENTIAL_HEADERS.includes(lower) || lower === 'cookie') return;
    headers.set(name, value);
  });
  // Only AdSentinel's own cookies travel: the site's (sign-in, session, preferences) stay on its domain.
  const ownCookies = ownCookiesOnly(request.headers.get('cookie'), bundle.ownCookiePrefixes ?? DEFAULT_OWN_COOKIE_PREFIXES);
  if (ownCookies) headers.set('cookie', ownCookies);
  const ip = request.headers.get('cf-connecting-ip') || '';
  const country = ((request as { cf?: { country?: string } }).cf?.country || request.headers.get('cf-ipcountry') || '').toUpperCase();
  const ts = String(now);
  headers.set(EDGE_HEADERS.host, siteHost);
  headers.set(EDGE_HEADERS.ip, ip);
  headers.set(EDGE_HEADERS.country, country);
  headers.set(EDGE_HEADERS.ts, ts);
  headers.set(EDGE_HEADERS.sig, await signEdge(settings.apiKey, { ts, host: siteHost, ip, country }));
  const method = request.method.toUpperCase();
  const body = method === 'GET' || method === 'HEAD' ? undefined : request.body;
  // `duplex` is what a streaming body needs in Node (tests) and is ignored where the Workers runtime does not read it.
  return new Request(target.toString(), { method, headers, body, redirect: 'manual', ...(body ? { duplex: 'half' } : {}) } as RequestInit);
}

/** A response the browser may consume as-is: the worker's headers kept, nothing hop-by-hop added. */
export function relayResponse(upstream: Response): Response {
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
}

/** Where the bundle is cached: one synthetic URL per site host, under the control origin (the bundle URL itself). */
export function bundleCacheKey(settings: EdgeSettings, siteHost: string): string {
  return edgeBundleUrl(settings.controlOrigin, siteHost);
}

export interface BundleSource {
  fetch: typeof fetch;
  /**
   * The Cloudflare `Cache`, for the Worker entry only. A Snippet must NOT get it: on a Pro plan a
   * Snippet has 2 subrequests, and `match` + the bundle fetch + `put` + the page fetch made 4, so every
   * bundle refresh answered the visitor 503.
   */
  cache?: Cache;
}

/** The bundle request never holds a page longer than this (ms). */
const BUNDLE_TIMEOUT_MS = 1_000;

/** A bundle with the time it was fetched from the control API (ms). */
interface HeldBundle {
  bundle: EdgeBundle | null;
  cachedAt: number;
  /** When the last fetch failed or was rejected: no new attempt for 60 s. */
  failedAt?: number;
}

/**
 * The bundles this isolate already holds, by cache key: the first layer, free (no subrequest).
 * `failedAt` throttles retries after a failure, with or without a copy to serve.
 */
const MEMORY = new Map<string, HeldBundle>();

/** Test hook: forget the in-memory layer. */
export function resetBundleMemory(): void {
  MEMORY.clear();
}

/** The copy that may still be served as a fallback (fetched less than 1 h ago), else null. */
function usableFallback(held: HeldBundle | undefined, now: number): EdgeBundle | null {
  return held?.bundle && isFallbackUsable(held.cachedAt, now) ? held.bundle : null;
}

/**
 * The bundle for a site, following the shared caching rule of `@adsentinel/plugin-core`:
 *   - the in-memory copy while fresh (`ttlSeconds`, at most 900 s), then (Worker only) the
 *     Cloudflare `Cache` copy, else fetched with the credentials (1 s timeout);
 *   - on a transient failure (network, timeout, 5xx, malformed body), the last good copy while it is
 *     less than 1 h old, else null (fail-open: no tags);
 *   - on a 401/403/404 (bad credentials, unknown host, site removed), null at once: the copy is dropped
 *     from memory and from the `Cache`;
 *   - after a failure or a rejection, no new attempt for 60 s.
 * A Snippet therefore spends at most ONE subrequest here, and the page fetch is the second.
 */
export async function loadBundle(settings: EdgeSettings, siteHost: string, source: BundleSource): Promise<EdgeBundle | null> {
  const key = bundleCacheKey(settings, siteHost);
  const now = Date.now();
  let held = MEMORY.get(key);
  if (held?.bundle && isBundleFresh(held.bundle, held.cachedAt, now)) return held.bundle;
  if (isRetryBackedOff(held?.failedAt, now)) return usableFallback(held, now);
  if (source.cache) {
    try {
      const cached = await source.cache.match(key);
      if (cached) {
        const body = (await cached.json()) as EdgeBundle & { cachedAt?: number };
        const cachedAt = body.cachedAt || 0;
        if (isBundleFresh(body, cachedAt, now)) {
          MEMORY.set(key, { bundle: body, cachedAt });
          return body;
        }
        // An older copy than the one in memory never replaces it.
        if (!held?.bundle || cachedAt > held.cachedAt) held = { bundle: body, cachedAt };
      }
    } catch {
      /* a corrupt cache entry counts as a miss */
    }
  }
  const result = await fetchEdgeBundleResult({
    controlOrigin: settings.controlOrigin,
    apiId: settings.apiId,
    apiKey: settings.apiKey,
    siteHost,
    fetchImpl: source.fetch,
    timeoutMs: BUNDLE_TIMEOUT_MS,
  });
  if (result.outcome === 'rejected') {
    // The control API no longer serves this site: never serve its old tags again.
    MEMORY.set(key, { bundle: null, cachedAt: 0, failedAt: now });
    if (source.cache) {
      try {
        await source.cache.delete(key);
      } catch {
        /* cache unavailable: the entry expires within the hour anyway */
      }
    }
    return null;
  }
  if (result.outcome === 'failed') {
    // Network error, timeout, 5xx, malformed body: the last good copy while it is less than 1 h old.
    const fallback = usableFallback(held, now);
    MEMORY.set(key, { bundle: fallback, cachedAt: fallback ? (held?.cachedAt ?? 0) : 0, failedAt: now });
    return fallback;
  }
  const bundle = result.bundle;
  MEMORY.set(key, { bundle, cachedAt: now });
  if (source.cache) {
    try {
      // Kept 1 h: the longest the last good bundle may be served during a control-plane outage.
      const entry = new Response(JSON.stringify({ ...bundle, cachedAt: now }), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${FALLBACK_MAX_AGE_SECONDS}` } });
      await source.cache.put(key, entry);
    } catch {
      /* cache full or unavailable */
    }
  }
  return bundle;
}

/** Minimal HTMLRewriter shape, so the injection can be exercised without the runtime. */
export interface HtmlRewriterLike {
  on(selector: string, handlers: { element(element: { prepend(content: string, options?: { html?: boolean }): void }): void }): HtmlRewriterLike;
  transform(response: Response): Response;
}

/** The origin's HTML with the tags at the start of `<head>`; anything that is not an HTML document is untouched. */
export function injectTags(response: Response, tags: string, rewriter: () => HtmlRewriterLike): Response {
  if (!tags) return response;
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (!type.includes('text/html')) return response;
  return rewriter()
    .on('head', { element(element) { element.prepend(tags, { html: true }); } })
    .transform(response);
}

export interface EdgeRuntime {
  fetch: typeof fetch;
  cache?: Cache;
  rewriter?: () => HtmlRewriterLike;
}

/** The request as the origin should see it: the zone's own, or re-targeted at `originOverride`. */
export function originRequest(request: Request, settings: Pick<EdgeSettings, 'originOverride'>): Request {
  if (!settings.originOverride) return request;
  const url = new URL(request.url);
  const target = new URL(url.pathname + url.search, settings.originOverride);
  return new Request(target.toString(), request);
}

/** The whole edge, one request in, one response out. Never throws. */
export async function handleEdgeRequest(request: Request, settings: EdgeSettings, runtime: EdgeRuntime): Promise<Response> {
  const passThrough = () => runtime.fetch(originRequest(request, settings));
  try {
    const url = new URL(request.url);
    const siteHost = settings.siteHost || url.host;
    const bundle = await loadBundle(settings, siteHost, runtime);
    if (!bundle) return passThrough();
    // Relay only for a custom-domain (first-party) site: there the ad stack's requests come to this
    // domain. A hosted site sends them to the shared serving domains, so a request here on a path that
    // looks like AdSentinel's (`/health`, `/resources`, …) is the site's own and must reach its origin.
    // A path the site excludes is never relayed either.
    if (bundle.mode === 'first-party' && isOurPath(url.pathname, bundle) && !matchesPathList(url.pathname, bundle.excludePaths)) {
      const relayed = await buildRelayRequest(request, bundle, settings);
      return relayResponse(await runtime.fetch(relayed));
    }
    const response = await passThrough();
    if (!bundle.active || !bundle.tags || request.method !== 'GET' || !runtime.rewriter) return response;
    if (hasAnyCookie(request.headers.get('cookie'), bundle.skipTagCookies)) return response;
    return injectTags(response, bundle.tags, runtime.rewriter);
  } catch {
    return passThrough();
  }
}

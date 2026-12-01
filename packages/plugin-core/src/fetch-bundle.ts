/**
 * The one network call this package makes: a credentialed GET of the site's
 * edge bundle from the control API.
 *
 * Runtime-agnostic: no cache, just a single fetch (the Cloudflare edge in
 * `@adsentinel/cloudflare` layers its own cache on top of it). Fail-open: any error, any non-2xx, or a malformed body
 * yields no bundle, so the host app is never broken by a control-plane problem.
 */
import { isRejectionStatus } from './cache-policy.js';
import { API_ID_HEADER, API_KEY_HEADER, BUNDLE_PATH } from './constants.js';
import { CONTRACT_VERSION_HEADER, EDGE_BUNDLE_CONTRACT_VERSION } from './contract.js';
import type { EdgeBundle, PluginSettings } from './types.js';

/** The bundle URL for a site under a control origin, with the required `host` query. */
export function edgeBundleUrl(controlOrigin: string, siteHost: string | undefined): string {
  const base = controlOrigin.replace(/\/+$/, '');
  if (!siteHost) return `${base}${BUNDLE_PATH}`;
  return `${base}${BUNDLE_PATH}?host=${encodeURIComponent(siteHost)}`;
}

/** The parsed value has the shape every adapter relies on. Deliberately lenient: extra or newer fields are accepted. */
function isEdgeBundle(value: unknown): value is EdgeBundle {
  if (!value || typeof value !== 'object') return false;
  const bundle = value as Record<string, unknown>;
  return (
    Array.isArray(bundle.routePrefixes) &&
    Array.isArray(bundle.ownPaths) &&
    typeof bundle.servingHost === 'string' &&
    typeof bundle.tags === 'string'
  );
}

/**
 * What one bundle request produced:
 *   - `ok`: a valid bundle;
 *   - `rejected`: the control API refused the site (401/403 bad credentials,
 *     404 unknown host or site removed), so any copy held must be dropped;
 *   - `failed`: anything else (network error, timeout, 5xx, malformed body),
 *     a transient failure during which the last good copy may still serve.
 */
export type EdgeBundleFetchResult =
  | { outcome: 'ok'; bundle: EdgeBundle }
  | { outcome: 'rejected'; status: number }
  | { outcome: 'failed' };

/**
 * The site's edge bundle with the reason when there is none. Never throws.
 *
 * One subrequest, with the exact credential headers the control API checks,
 * plus the contract version this package speaks.
 */
export async function fetchEdgeBundleResult(settings: PluginSettings): Promise<EdgeBundleFetchResult> {
  try {
    const doFetch = settings.fetchImpl ?? fetch;
    const url = edgeBundleUrl(settings.controlOrigin, settings.siteHost);
    const response = await doFetch(url, {
      headers: {
        [API_ID_HEADER]: settings.apiId,
        [API_KEY_HEADER]: settings.apiKey,
        [CONTRACT_VERSION_HEADER]: String(EDGE_BUNDLE_CONTRACT_VERSION),
      },
      ...(settings.timeoutMs ? { signal: AbortSignal.timeout(settings.timeoutMs) } : {}),
    });
    if (isRejectionStatus(response.status)) return { outcome: 'rejected', status: response.status };
    if (!response.ok) return { outcome: 'failed' };
    const body = (await response.json()) as unknown;
    return isEdgeBundle(body) ? { outcome: 'ok', bundle: body } : { outcome: 'failed' };
  } catch {
    return { outcome: 'failed' };
  }
}

/**
 * The site's edge bundle, or null on any failure (fail-open).
 *
 * A network error, a non-2xx status (401/403 bad credential, 404 unknown host,
 * 5xx outage), or a body that is not a bundle all resolve to null. Use
 * {@link fetchEdgeBundleResult} to tell a rejection from a transient failure.
 */
export async function fetchEdgeBundle(settings: PluginSettings): Promise<EdgeBundle | null> {
  const result = await fetchEdgeBundleResult(settings);
  return result.outcome === 'ok' ? result.bundle : null;
}

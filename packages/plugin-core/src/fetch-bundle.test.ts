/**
 * `fetchEdgeBundle` sends the exact credential headers the control API checks, parses
 * a 200 bundle, and fails open (null) on every error path.
 */
import { describe, it, expect, vi } from 'vitest';
import { fetchEdgeBundle, fetchEdgeBundleResult, edgeBundleUrl } from './fetch-bundle.js';
import { API_ID_HEADER, API_KEY_HEADER } from './constants.js';
import { CONTRACT_VERSION_HEADER, EDGE_BUNDLE_CONTRACT_VERSION } from './contract.js';
import type { EdgeBundle, PluginSettings } from './types.js';

const BUNDLE: EdgeBundle = {
  host: 'example.com',
  active: true,
  generation: 3,
  mode: 'first-party',
  origin: 'https://example.com',
  servingHost: 'example.com',
  routePrefixes: ['abc', 'def'],
  ownPaths: ['/sdk.js', '/s/', '/report'],
  tagId: 'tag-123',
  markerPrefix: 'as',
  tags: '<script src="https://example.com/sdk.js"></script><script>window.__as=1</script>',
  ttlSeconds: 300,
};

const SETTINGS: PluginSettings = {
  controlOrigin: 'https://page-kit.io',
  apiId: 'api-id-value',
  apiKey: 'api-key-value',
  siteHost: 'example.com',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('edgeBundleUrl', () => {
  it('builds the bundle path with the host query and trims a trailing slash on the origin', () => {
    expect(edgeBundleUrl('https://page-kit.io/', 'example.com')).toBe(
      'https://page-kit.io/plugin-support/edge-bundle?host=example.com',
    );
  });
});

describe('fetchEdgeBundle', () => {
  it('sends the exact plugin credential headers and the host query', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(BUNDLE)) as unknown as typeof fetch;
    await fetchEdgeBundle({ ...SETTINGS, fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('https://page-kit.io/plugin-support/edge-bundle?host=example.com');
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers[API_ID_HEADER]).toBe('api-id-value');
    expect(headers[API_KEY_HEADER]).toBe('api-key-value');
    expect(headers[CONTRACT_VERSION_HEADER]).toBe(String(EDGE_BUNDLE_CONTRACT_VERSION));
  });

  it('returns the parsed bundle on 200', async () => {
    const fetchImpl = (async () => jsonResponse(BUNDLE)) as unknown as typeof fetch;
    const bundle = await fetchEdgeBundle({ ...SETTINGS, fetchImpl });
    expect(bundle).toEqual(BUNDLE);
  });

  it('aborts after timeoutMs when set, and sends no signal otherwise', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(BUNDLE)) as unknown as typeof fetch;
    await fetchEdgeBundle({ ...SETTINGS, fetchImpl, timeoutMs: 1_000 });
    await fetchEdgeBundle({ ...SETTINGS, fetchImpl });
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit]>;
    expect(calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(calls[1][1].signal).toBeUndefined();
  });

  it('a request that times out is a failure: null (fail-open)', async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    expect(await fetchEdgeBundle({ ...SETTINGS, fetchImpl, timeoutMs: 20 })).toBeNull();
  });

  it('returns null on a network error (fail-open)', async () => {
    const fetchImpl = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    expect(await fetchEdgeBundle({ ...SETTINGS, fetchImpl })).toBeNull();
  });

  it('returns null on 403 (bad credential)', async () => {
    const fetchImpl = (async () => jsonResponse({ error: 'unauthorized' }, 403)) as unknown as typeof fetch;
    expect(await fetchEdgeBundle({ ...SETTINGS, fetchImpl })).toBeNull();
  });

  it('returns null on 500 (control-plane outage)', async () => {
    const fetchImpl = (async () => jsonResponse({ error: 'boom' }, 500)) as unknown as typeof fetch;
    expect(await fetchEdgeBundle({ ...SETTINGS, fetchImpl })).toBeNull();
  });

  it('returns null on a malformed body', async () => {
    const fetchImpl = (async () => jsonResponse({ nonsense: true })) as unknown as typeof fetch;
    expect(await fetchEdgeBundle({ ...SETTINGS, fetchImpl })).toBeNull();
  });
});

describe('fetchEdgeBundleResult', () => {
  it.each([401, 403, 404])('%i is a rejection (the fallback must be dropped)', async (status) => {
    const fetchImpl = (async () => jsonResponse({ error: 'unauthorized' }, status)) as unknown as typeof fetch;
    expect(await fetchEdgeBundleResult({ ...SETTINGS, fetchImpl })).toEqual({ outcome: 'rejected', status });
  });

  it('5xx, network errors and malformed bodies are transient failures', async () => {
    const outage = (async () => jsonResponse({ error: 'boom' }, 503)) as unknown as typeof fetch;
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const malformed = (async () => jsonResponse({ nonsense: true })) as unknown as typeof fetch;
    for (const fetchImpl of [outage, down, malformed]) {
      expect(await fetchEdgeBundleResult({ ...SETTINGS, fetchImpl })).toEqual({ outcome: 'failed' });
    }
  });

  it('a 200 bundle is ok', async () => {
    const fetchImpl = (async () => jsonResponse(BUNDLE)) as unknown as typeof fetch;
    expect(await fetchEdgeBundleResult({ ...SETTINGS, fetchImpl })).toEqual({ outcome: 'ok', bundle: BUNDLE });
  });
});

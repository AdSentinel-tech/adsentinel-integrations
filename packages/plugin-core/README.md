# @adsentinel/plugin-core

The framework-agnostic foundation every AdSentinel framework integration plugin
(`@adsentinel/react`, `@adsentinel/nuxt`, `@adsentinel/express`,
`@adsentinel/vite`, `@adsentinel/webpack`, `@adsentinel/astro`) is built on.

A publisher integrates AdSentinel dynamically by fetching its two serving tags
from the control API and injecting them into the page `<head>`. This package
encapsulates exactly that:

- **Isomorphic** — Node and edge runtimes, global `fetch`, injectable for tests.
- **Fail-open** — a control-plane outage, a bad credential, or malformed HTML
  never throws into the host app.
- **Cached** — a pluggable bundle cache keyed by the site, following the shared
  caching rule (see [Caching your tags](#caching-your-tags)).

You usually do not depend on this package directly: pick the adapter for your
framework, which re-exports the pieces you need. Reach for `plugin-core` only
when writing a new adapter.

## Install

```sh
npm install @adsentinel/plugin-core
```

## What it exports

| Export | Purpose |
| --- | --- |
| `fetchEdgeBundle`, `edgeBundleUrl` | Fetch the serving bundle (tags, paths, generation) from the control API. |
| `fetchEdgeBundleResult` | The same, telling a rejection (401/403/404) from a transient failure. |
| `createBundleCache` | A stale-while-revalidate cache over a pluggable store, applying the caching rule below. |
| `MAX_TTL_SECONDS`, `FALLBACK_MAX_AGE_SECONDS`, `RETRY_AFTER_FAILURE_SECONDS`, `bundleTtlSeconds`, `isBundleFresh`, `isFallbackUsable`, `isRetryBackedOff`, `isRejectionStatus` | The caching rule as constants and pure helpers, for an adapter with its own store. |
| `injectTagsIntoHtml` | Insert the two tags at the start of an HTML `<head>`, as a string transform. |
| `isOwnPath` | Whether a request path belongs to AdSentinel's own serving surface. |
| `API_ID_HEADER`, `API_KEY_HEADER`, `BUNDLE_PATH`, `DEFAULT_CONTROL_ORIGIN`, `DEFAULT_TTL_SECONDS` | The wire constants of the control API's `/plugin-support` surface. |
| `BundleCache`, `BundleStore`, `EdgeBundle`, `PluginSettings`, … | The accompanying TypeScript types. |

## Caching your tags

Every integration applies the same rule, implemented once here:

| Case | Behaviour |
| --- | --- |
| Normal cache | `ttlSeconds` from the bundle (default 300 s), never more than **900 s** (`MAX_TTL_SECONDS`). |
| Outage or error (network, timeout, 5xx, malformed body) | The last good bundle keeps serving for at most **1 hour** after it was fetched (`FALLBACK_MAX_AGE_SECONDS`), then nothing: the page renders without tags. |
| 401 / 403 / 404 (bad credentials, unknown host, site removed) | The held bundle is dropped at once. |
| After a failed or rejected request | No new request for **60 s** (`RETRY_AFTER_FAILURE_SECONDS`). |

`createBundleCache` only serves bundles it fetched itself: a bundle already in an
external `BundleStore` has an unknown age and is ignored until the next fetch.

## Settings

Every adapter resolves a `PluginSettings` object and hands it to this core:

- `apiId` / `apiKey` — the site's plugin credentials.
- `controlOrigin` — the control / serving origin (defaults to
  `https://page-kit.io`).
- `fetchImpl` — an optional `fetch` override, for tests or non-standard runtimes.

## License

See [LICENSE](https://github.com/AdSentinel-tech/adsentinel-integrations/blob/main/LICENSE).

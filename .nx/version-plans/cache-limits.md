---
'@adsentinel/plugin-core': patch
'@adsentinel/cloudflare': patch
'@adsentinel/react': patch
'@adsentinel/nuxt': patch
'@adsentinel/express': patch
'@adsentinel/astro': patch
'@adsentinel/vite': patch
'@adsentinel/webpack': patch
---

Enforce the tag-caching rule in every integration. `@adsentinel/plugin-core`: `createBundleCache` caps `ttlSeconds` at 900 s, serves the last good bundle during a control-plane failure for at most 1 h after it was fetched (it was kept for the life of the process), drops it at once on a 401/403/404, and waits 60 s after a failed or rejected fetch before asking again (it retried on every stale read). New exports: `fetchEdgeBundleResult` (tells a rejection from a transient failure) and the rule as constants and helpers (`MAX_TTL_SECONDS`, `FALLBACK_MAX_AGE_SECONDS`, `RETRY_AFTER_FAILURE_SECONDS`, `bundleTtlSeconds`, `isBundleFresh`, `isFallbackUsable`, `isRetryBackedOff`, `isRejectionStatus`). A bundle already in an external `BundleStore` before the cache fetched it is no longer served (unknown age). `@adsentinel/cloudflare`: the same rule for the Snippet (isolate memory, was unbounded) and the Worker (Cache API copy kept 1 h instead of 24 h, deleted on 401/403/404). `@adsentinel/react`, `@adsentinel/nuxt`, `@adsentinel/express`, `@adsentinel/astro`: inherit the rule through `createBundleCache`; README section "Caching your tags". `@adsentinel/vite`, `@adsentinel/webpack`: build-time, README section only.

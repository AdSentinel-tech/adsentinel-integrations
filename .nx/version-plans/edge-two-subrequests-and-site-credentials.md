---
'@adsentinel/plugin-core': patch
'@adsentinel/cloudflare': patch
---

`@adsentinel/cloudflare`: a Snippet spends at most 2 subrequests (the Cloudflare Pro limit): the site's settings are kept in the isolate's memory for their TTL and the Snippet no longer uses the Cache API; the settings request times out after 1 s and a failed refresh is not retried for 60 s. The edge relays only for a site served first-party, never forwards the site's `Authorization`, `Proxy-Authorization` or `x-as-cookie`, and forwards only AdSentinel's own cookies (`ownCookiePrefixes` from the bundle). It honours the per-site `excludePaths` (never relayed) and `skipTagCookies` (no tags for that visitor) the control API sends. `@adsentinel/plugin-core`: the optional `ownCookiePrefixes`, `excludePaths` and `skipTagCookies` bundle fields (type and JSON Schema; not a contract change), and a `timeoutMs` setting for `fetchEdgeBundle`.

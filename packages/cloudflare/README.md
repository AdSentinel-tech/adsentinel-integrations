# @adsentinel/cloudflare

The AdSentinel publisher edge for a site served through Cloudflare. Installed once on the
publisher's own zone, it:

- for a site served first-party (from its own host), relays to AdSentinel every request
  whose path belongs to AdSentinel, with the visitor's host, IP and country in signed
  `x-as-edge-*` headers. The site's credentials never leave its domain: `Authorization`
  is dropped and only AdSentinel's own cookies travel. A hosted site relays nothing: a
  path on its domain that merely looks like AdSentinel's reaches its origin;
- injects the site's two serving tags at the start of `<head>` of every HTML page the
  origin answers;
- passes everything else through untouched.

Per-site options come with the site's settings from the control API, so the edge never
needs editing to change them: paths of the site that are never relayed
(`excludePaths`), and cookies whose presence means "no tags" for that visitor, such as
ad-free members (`skipTagCookies`).

It is fail-open: if the control API is unreachable or the credentials are wrong, the site
is served exactly as if the edge were not there. The settings request times out after
1 s.

## Caching your tags

The edge follows the same rule as every AdSentinel integration:

- **Normal cache**: the site's settings (and its tags) are kept for their `ttlSeconds`
  (300 s by default), never longer than 900 s, whatever the control API sends.
- **During an AdSentinel outage or error** (network error, timeout, 5xx, malformed
  answer): the last good settings keep serving for at most 1 hour after they were
  fetched; after that, no tags are injected and the page renders without them.
- **Rejected credentials or site** (401, 403, 404: wrong API key, unknown host, site
  removed): the held copy is dropped at once, so old tags are never served.
- **Back-off**: after a failed or rejected request, the edge waits 60 s before asking
  again, so an outage never costs a request per page view.

Snippet: the copy lives in the isolate's memory only (no Cache API). Worker: the copy also
goes to the Cloudflare Cache API, with `max-age=3600` and the time it was fetched, so another
isolate never serves it past the hour; a 401/403/404 deletes it.

Subrequests: a page costs one subrequest (the origin fetch), plus one for the settings once
per TTL. This keeps a Snippet within the 2 subrequests of a Cloudflare Pro plan.

The plugin credentials (API id and key) come from the AdSentinel console
(site → Serving).

## As a Worker

```sh
npm install @adsentinel/cloudflare
cp node_modules/@adsentinel/cloudflare/wrangler.toml.example wrangler.toml
# edit the route, AS_CONTROL_ORIGIN and AS_API_ID
npx wrangler secret put AS_API_KEY
npx wrangler deploy
```

Variables: `AS_CONTROL_ORIGIN`, `AS_API_ID`, `AS_API_KEY` (secret), optional `AS_SITE_HOST`
(defaults to the request host) and `AS_ORIGIN_OVERRIDE`.

## As a Snippet

A Snippet carries its settings baked in. Render one for your site:

```js
import { renderSnippet } from '@adsentinel/cloudflare/snippet-template';

const script = renderSnippet({
  controlOrigin: 'https://page-kit.io',
  apiId: 'as_xxxxxxxxxxxx',
  apiKey: process.env.AS_API_KEY,
  siteHost: 'www.example.com',
});
```

Paste `script` as a new Snippet on the zone with the rule `http.host eq "www.example.com"`.
From a clone of this repository, `node scripts/build-snippet.mjs <host> <api id> <api key>`
writes the same file to `artifacts/`. The generated file contains the API key: do not commit
it.

## Inside your own Worker

```ts
import { handleEdgeRequest } from '@adsentinel/cloudflare';

export default {
  fetch(request: Request, env: Env) {
    return handleEdgeRequest(
      request,
      { controlOrigin: 'https://page-kit.io', apiId: env.AS_API_ID, apiKey: env.AS_API_KEY },
      { fetch, cache: caches.default, rewriter: () => new HTMLRewriter() },
    );
  },
};
```

## Control API

`GET {controlOrigin}/plugin-support/edge-bundle?host=<site host>` with the
`adsentinel-plugin-api-id` / `adsentinel-plugin-api-key` headers, answered with an
`EdgeBundle` (see `@adsentinel/plugin-core`).

## License

See [LICENSE](https://github.com/AdSentinel-tech/adsentinel-integrations/blob/main/LICENSE).

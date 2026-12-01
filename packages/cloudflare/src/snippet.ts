// Cloudflare Snippet entry: settings baked at build time (see `snippet-template` and
// `scripts/build-snippet.mjs`). Rule expression on the publisher zone: `http.host eq "<host>"`.
import { handleEdgeRequest } from './edge.js';
import type { EdgeSettings } from './edge.js';
import { createRewriter } from './cloudflare-runtime.js';

declare const __AS_EDGE_SETTINGS__: EdgeSettings;

export default {
  async fetch(request: Request): Promise<Response> {
    const settings: EdgeSettings = __AS_EDGE_SETTINGS__;
    return handleEdgeRequest(request, settings, {
      fetch: (input, init) => fetch(input, init),
      // No Cloudflare `Cache` here: a Pro-plan Snippet has 2 subrequests (bundle + page); the bundle
      // lives in the isolate's memory instead (edge.ts `loadBundle`).
      rewriter: createRewriter,
    });
  },
};

`posthog-1.467.13.js` is `dist/module.slim.no-external.js` from
[posthog-js](https://www.npmjs.com/package/posthog-js) 1.467.13, without its
source map comment.

"slim" has no session recording, click capture, heatmaps or surveys in it, and
"no-external" cannot download them, so none of them can be turned on from
PostHog's own settings. Keep to this build. The version is in the file name so
that a new one is never answered from a cache: change it in `site/analytics.js`.

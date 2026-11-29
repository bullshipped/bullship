# Landing page

The page for bullship.app: one static HTML file with its fonts and screenshots in `public/`, and
no build step. Open `public/index.html` in a browser to work on it.

The docs at bullship.app/docs are built into `public/docs/` (ignored by git) from `apps/docs`.
Each release deploys both from its tag: the `site` job in `.github/workflows/release-image.yml`
(RELEASING.md step 9). Main runs ahead of the release, so to deploy by hand, build from the tag,
signed in to the Cloudflare account that holds the bullship.app zone:

```sh
git worktree add /tmp/site "$(git tag --sort=-v:refname | head -1)" && cd /tmp/site
pnpm install --frozen-lockfile && pnpm --filter @bullship/docs build
cd apps/landing && npx wrangler deploy
```

Deploying without building the docs first ships the landing page without them. `wrangler.jsonc` serves `public/` as Workers static assets with no
Worker script, so every request is a free static asset request.

`llms.txt` is the short description agents read, with links to the docs' Markdown pages;
`robots.txt` names this page's `sitemap.xml` and the docs' own. Keep `llms.txt` in step when the
install or MCP commands change.

`bd85b30f498e214c63be45ac78e85108.txt` is the IndexNow key, which proves to Bing and the other
IndexNow engines that a list of changed URLs comes from bullship.app. After a deploy that adds or
changes pages, send them the sitemap's URLs:

```sh
curl -sS https://api.indexnow.org/indexnow -H 'Content-Type: application/json' -d "$(
  { curl -s https://bullship.app/sitemap.xml; curl -s https://bullship.app/docs/sitemap-0.xml; } |
  grep -o '<loc>[^<]*' | cut -c6- | jq -Rsc '{host: "bullship.app", key: "bd85b30f498e214c63be45ac78e85108", urlList: split("\n")[:-1]}')"
```

Cloudflare's Crawler Hints, on for the zone, also tells them when a cached page changes.

The screenshots are the real app running `pnpm workload`. Retake them when the app's look changes.

# Landing page

The page for bullship.app: one static HTML file with its fonts and screenshots in `public/`, and
no build step. Open `public/index.html` in a browser to work on it.

The docs at bullship.app/docs are built into `public/docs/` (ignored by git) from `apps/docs`, so
build them first, then deploy with `npx wrangler deploy` from this directory, signed in to the
Cloudflare account that holds the bullship.app zone:

```sh
pnpm --filter @bullship/docs build
cd apps/landing && npx wrangler deploy
```

Deploying without building the docs first ships the landing page without them. `wrangler.jsonc` serves `public/` as Workers static assets with no
Worker script, so every request is a free static asset request.

`llms.txt` is the short description agents read, with links to the docs' Markdown pages;
`robots.txt` names this page's `sitemap.xml` and the docs' own. Keep `llms.txt` in step when the
install or MCP commands change.

The screenshots are the real app running `pnpm workload`. Retake them when the app's look changes.

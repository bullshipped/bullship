# Docs

The Bullship docs: [Starlight](https://starlight.astro.build) on Astro, in the app's and the
landing page's Geist look. Pages are Markdown and MDX in `src/content/docs/`; the sidebar is in
`astro.config.mjs`, and the look is `src/styles/bullship.css` plus three small header components
in `src/components/`.

```sh
pnpm --filter @bullship/docs dev       # http://localhost:4321/docs/
pnpm --filter @bullship/docs build     # static site in dist/
pnpm --filter @bullship/docs preview   # serves dist/ at /docs/
```

The site is built for `https://bullship.app/docs` (`site` and `base` in `astro.config.mjs`), and
links between pages start with `/docs/`. The output is static files with no server code, so it
can be served as Workers static assets like the landing page.

Facts here come from the code, the README, CHANGELOG.md and SECURITY.md. When a setting, route or
default changes, change its page too.

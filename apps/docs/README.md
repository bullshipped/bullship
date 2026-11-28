# Docs

The Bullship docs: [Starlight](https://starlight.astro.build) on Astro, in the app's and the
landing page's Geist look. Pages are Markdown and MDX in `src/content/docs/`; the sidebar is in
`astro.config.mjs`, and the look is `src/styles/bullship.css` plus three small header components
in `src/components/`.

```sh
pnpm --filter @bullship/docs dev       # http://localhost:4321/docs/
pnpm --filter @bullship/docs build     # into apps/landing/public/docs/
pnpm --filter @bullship/docs preview   # serves the build at /docs/
```

The site is served at `https://bullship.app/docs` by the landing page's Worker (`site`, `base`
and `outDir` in `astro.config.mjs`), and links between pages start with `/docs/`. The build is
static files written into the landing page's `public/docs/`, so deploying the landing page ships
the docs too; see `apps/landing/README.md`.

Facts here come from the code, the README, CHANGELOG.md and SECURITY.md. When a setting, route or
default changes, change its page too.

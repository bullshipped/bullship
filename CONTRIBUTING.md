# Contributing

Thanks for helping with Bullship. Bug reports and pull requests are welcome on
[GitHub](https://github.com/bullshipped/bullship). For anything larger than a fix, open an issue
first so we can agree on the change before you build it. Security issues go privately, as
[SECURITY.md](SECURITY.md) describes, not in a public issue.

## Run it from source

With Node 24 or newer, pnpm (`npm install -g pnpm`) and a Redis on `localhost:6379`:

```sh
git clone https://github.com/bullshipped/bullship && cd bullship
pnpm install
pnpm dev                                                   # http://localhost:5173
```

`pnpm dev` runs the API with reload on :3200 and Vite on :5173. It answers at any host name, so it
works behind a portal or tunnel. The first visit asks for the admin account; accounts are kept in
`~/.bullship` unless `BULLSHIP_DATA_DIR` says otherwise. `pnpm workload` runs a demo workload with
a failing queue and a queue without workers, so there is something to look at, and `pnpm test`
runs the integration tests against `REDIS_URL`.

`pnpm build` bundles the server and the UI into `apps/server/dist`, and `pnpm start` runs it the
way it ships, on http://localhost:3200. To build and run the Docker image yourself:

```sh
docker build -t bullship .
docker run -p 3200:3200 -v bullship-data:/data -e REDIS_URL=redis://your-redis:6379 bullship
```

`docker compose up -d` builds the image from this checkout and starts it with an empty Redis;
connections go in a `.env` file next to `compose.yaml`, such as
`BULLSHIP_REDIS_URL_PRODUCTION=redis://host.docker.internal:6379`.

## Before you open a pull request

```sh
pnpm format
pnpm check
```

`pnpm check` runs the format check, the typecheck, type-aware Oxlint and the integration tests,
which need a Redis at `REDIS_URL` (default `redis://localhost:6379`). Fix lint warnings rather
than disabling rules. When a change affects what people see or set, update the docs in
`apps/docs` and add a line under Unreleased in [CHANGELOG.md](CHANGELOG.md).

## Layout

A pnpm workspace:

- `apps/server` (the `bullship` package): the Hono API. `queues.ts` reads BullMQ's keys
  directly; `scripts.ts` has the Lua that measures, truncates, filters and groups inside Redis;
  `redis-pool.ts` owns connections; `cache.ts` is the size-capped cache every in-memory result
  goes through. Writes use BullMQ's own `Queue` on the shared client and drop it afterwards;
  BullMQ is loaded on the first write. `pnpm build` bundles the server with Rolldown into
  `dist/`, copies the UI into `dist/public` and writes brotli and gzip copies of it.
- `apps/web`: the React UI, built with Vite, in the Geist look (light and dark; light follows
  the system until the user picks a theme in the sidebar). Colors and fonts live in
  `looks/geist.css`; sizes and spacing in `tokens.css`; components in `styles.css` use only
  those variables. To try another look, add `looks/<name>.css` defining the same variables and
  change the import in `main.tsx`. The home screen, queue page (with its Jobs, Errors, Workers,
  Schedulers and Settings tabs) and job page follow the chosen designs.
- `apps/docs`: the docs at bullship.app/docs, in Starlight (see its README).
- `apps/landing`: the page at bullship.app, one static HTML file (see its README).
- `packages/shared`: response types and constants shared by the API and the UI.
- `bench`: seeding, the demo workload, the memory benchmark and the MCP evaluation (see
  [bench/README.md](bench/README.md)).

# Releasing Bullship

A release is a version in `apps/server/package.json`, a CHANGELOG entry, a git tag, the
`bullship` package on npm and an image on GHCR. Pushing the tag publishes both from GitHub
Actions; npm, the MCP Registry, the demo and bullship.app wait for a reviewer of the `release`
environment.

The short way, from an up-to-date, clean main, once the CHANGELOG's **Unreleased** section says
what the release changes, and nothing still calls what ships in it "the next release": the
README (under **For AI agents**; the npm page is the root README as it was at publish, copied in
by `prepack`) and the landing page's Agents section, which counts 0.1.2's 14 MCP tools. The docs
need no such pass: bullship.app deploys them from the tag (step 9):

```sh
pnpm release 0.1.3 --dry-run   # checks everything, shows the changes, changes nothing
pnpm release 0.1.3
```

It does steps 1 and 4: moves the Unreleased entries under `0.1.3 (<today>)`, sets the version in
`apps/server/package.json`, commits "Release 0.1.3", tags `v0.1.3` and pushes the commit and the
tag together. It refuses to run off main, with uncommitted changes, when main differs from
origin/main, when the tag exists, when the version isn't newer, or when Unreleased is empty. The
tag's CI run covers steps 2 and 3 (`pnpm check` with Redis, and installing the packed package),
and nothing publishes unless it passes. Then approve the jobs under the run's **Review
deployments** (steps 5 to 8). The steps in full:

1. Move the CHANGELOG's **Unreleased** entries under the new version, and set `version` in
   `apps/server/package.json`.
2. `pnpm install --frozen-lockfile && pnpm check` against a local Redis. All must pass.
3. `pnpm build`, then check the package as people get it:
   `cd apps/server && npm pack && npm install -g ./bullship-<version>.tgz && REDIS_URL=… bullship`.
4. Commit, tag `v<version>`, push the commit and the tag.
5. npm: pushing the tag runs the `npm` job in `.github/workflows/release-image.yml` once CI
   passes. Approve it under the run's **Review deployments** (`release` environment). It builds
   from a clean install and runs `npm publish` with trusted publishing: no npm token, and npm adds
   a provenance attestation. A prerelease version goes under the `next` dist-tag; a version
   already on npm is skipped. It stops when the tag doesn't match `apps/server/package.json`.
   Tags up to v0.1.2 predate the job; publish those by hand from the tag
   (`pnpm build`, then `cd apps/server && npm publish --access public`).

   One-time setup, by an owner of the npm package: npmjs.com → **bullship** → **Settings** →
   **Trusted Publisher** → **GitHub Actions**, with organization `bullshipped`, repository
   `bullship`, workflow filename `release-image.yml`, environment `release`, and **npm publish**
   allowed. npm doesn't check these fields when they're saved; a mismatch shows only as an
   `ENEEDAUTH` error in the job. Then, under **Publishing access**, choose **Require two-factor
   authentication and disallow tokens**: publishing from a laptop still works with 2FA, and no
   token can publish.
6. Image: pushing the tag runs `.github/workflows/release-image.yml`, which builds for amd64
   and arm64 and pushes `ghcr.io/bullshipped/bullship:<version>`, `:<major>.<minor>` and, for a
   release without a prerelease suffix, `:latest`. It stops when the tag doesn't match the version
   in `apps/server/package.json`. On the first release, set the package to public in the
   organization's Packages settings: a new GHCR package starts private, whatever the repository's
   visibility.
7. MCP Registry: the same workflow's `mcp-registry` job publishes `server.json` as
   `io.github.bullshipped/bullship` once CI passes and a `release` reviewer approves it. It gives
   `server.json` the tag's version, so there is nothing to bump, and skips a version already in
   the Registry. It signs in with the job's GitHub OIDC token, the only way the Registry accepts
   the organization's namespace without a personal token. To publish by hand instead:
   `mcp-publisher login github --token <classic PAT with read:org>` as an owner of bullshipped,
   then `mcp-publisher publish`. `mcpName` in `apps/server/package.json` names the same entry, so
   `server.json` may also list the npm package under `packages`.
8. Demo: the same workflow's `demo` job deploys the tag to https://demo.bullship.app (the app
   `bullship` on the Amp Box `muros/bullship-demo`) once CI passes, whether or not the image job
   does. It waits for a reviewer of the `release` environment to approve it under the run's
   **Review deployments**. It fails when the Box rolled back because the new release didn't
   start, when the Box doesn't run the tagged commit afterwards, when Bullship answers anything
   but 200 for `Host: demo.bullship.app` (a 421 means `BULLSHIP_URL` or `BULLSHIP_ALLOWED_HOSTS`
   is wrong), and when the demo is public but `.amp/box.yaml` doesn't set `BULLSHIP_AUTH: viewer`.
9. Site: the same workflow's `site` job deploys the tag's landing page and docs to
   https://bullship.app once the image and npm jobs are done, so it shows up for approval after
   them. It fails when https://bullship.app/docs/install/ doesn't show `bullship@<version>`
   afterwards, and skips prerelease tags. It needs `CLOUDFLARE_API_TOKEN` in the `release`
   environment: a Cloudflare API token with **Account › Workers Scripts › Edit** on the account
   that holds bullship.app.

## The site

bullship.app moves only when a release is tagged, like the demo, so main can document what isn't
released yet. The Install page takes its version from `apps/server/package.json`. To fix the live
site between releases, cut a patch release, or deploy a branch made from the latest tag with the
fix cherry-picked, by hand as in `apps/landing/README.md`. Tags up to v0.1.2 have no `site` job,
and don't deploy v0.1.2's own docs: they still say Bullship sends 46 Redis commands a minute at
idle, which is wrong.

## The demo

The demo moves only when a release is tagged. Between releases it doesn't follow main. To put main
on it by hand, from a clean checkout of a pushed main:

```sh
amp boxes deploy --branch main
```

Pass `--branch` every time: a release deploy saves its tag as the app's branch, so a bare
`amp boxes deploy` can build that tag again. To redeploy a release, rerun its `demo` job, or run
`amp boxes deploy --branch v<version>`. A tag runs the workflow as it is at the tagged commit, so
tags up to v0.1.2 have no `demo` job; the first release after it is the first the job deploys.
Don't put an older release on the demo: it would drop fixes the public demo runs. The demo is
public (`--public`, saved in `.amp/box-deploy.json`), which needs `BULLSHIP_AUTH: viewer` in
`.amp/box.yaml`; later deploys keep it public.

The `demo` job signs in to Amp as a service account of the Muros workspace with the `AMP_API_KEY`
secret of the `release` environment. To set it up or replace the key:

1. A Muros admin opens [Workspace Settings → Service Accounts](https://ampcode.com/workspace/service-accounts),
   creates an account named `bullship-github-release` with **Generate a Full-Access Key** on,
   and copies the key, which Amp shows once.
2. In GitHub, **Settings → Environments → release → Environment secrets → Add environment
   secret**: name `AMP_API_KEY`, the key as its value. Not a repository secret: those reach every
   workflow on main.
3. In the same environment, **Deployment branches and tags → Selected branches and tags → Add
   deployment branch or tag rule**: type **Tag**, pattern `v*`.

The key can deploy to and run commands on every box of the Muros workspace, and the deploy's
build (`pnpm install`, `pnpm build`) runs with it in its environment. To stop it, choose
**Disable** in the account's **⋮** menu.

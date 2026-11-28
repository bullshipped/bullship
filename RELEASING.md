# Releasing Bullship

A release is a version in `apps/server/package.json`, a CHANGELOG entry, a git tag, the
`bullship` package on npm and an image on GHCR. Publishing to npm needs the maintainers' npm
credentials; the image is published by GitHub Actions.

1. Move the CHANGELOG's **Unreleased** entries under the new version, and set `version` in
   `apps/server/package.json`.
2. `pnpm install --frozen-lockfile && pnpm check` against a local Redis. All must pass.
3. `pnpm build`, then check the package as people get it:
   `cd apps/server && npm pack && npm install -g ./bullship-<version>.tgz && REDIS_URL=… bullship`.
4. Commit, tag `v<version>`, push the commit and the tag.
5. npm: `cd apps/server && npm publish --provenance --access public`.
6. Image: pushing the tag runs `.github/workflows/release-image.yml`, which builds for amd64
   and arm64 and pushes `ghcr.io/bullshipped/bullship:<version>`, `:<major>.<minor>` and, for a
   release without a prerelease suffix, `:latest`. It stops when the tag doesn't match the version
   in `apps/server/package.json`. On the first release, set the package to public in the
   organization's Packages settings: a new GHCR package starts private, whatever the repository's
   visibility.
7. MCP Registry: set `version` in `server.json` to the new version, then
   `mcp-publisher login github` (as a member of bullshipped) and `mcp-publisher publish`. The
   entry is `io.github.bullshipped/bullship`, which the `mcpName` in `apps/server/package.json`
   also names, so `server.json` may list the npm package under `packages` once a version with
   that field is published.

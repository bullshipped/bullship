# Releasing Bullship

A release is a version in `apps/server/package.json`, a CHANGELOG entry, a git tag, the
`bullship` package on npm and an image on GHCR. Publishing needs the maintainers' npm and GHCR
credentials.

1. Move the CHANGELOG's **Unreleased** entries under the new version, and set `version` in
   `apps/server/package.json`.
2. `pnpm install --frozen-lockfile && pnpm check` against a local Redis. All must pass.
3. `pnpm build`, then check the package as people get it:
   `cd apps/server && npm pack && npm install -g ./bullship-<version>.tgz && REDIS_URL=… bullship`.
4. Commit, tag `v<version>`, push the commit and the tag.
5. npm: `cd apps/server && npm publish --provenance --access public`.
6. Image, for amd64 and arm64:
   ```sh
   docker buildx build --platform linux/amd64,linux/arm64 \
     -t ghcr.io/muros/bullship:<version> -t ghcr.io/muros/bullship:latest --push .
   ```

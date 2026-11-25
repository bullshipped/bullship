# Bullship

Before you finish a change, run `pnpm format`, then `pnpm check` (format check, typecheck,
type-aware Oxlint, and the integration tests, which need a Redis at `REDIS_URL`, default
`redis://localhost:6379`). Fix lint warnings rather than disabling rules; `.oxlintrc.json` turns
off `no-floating-promises` only in tests, because `node:test` returns promises from `test` and
`describe`.

`pnpm format` runs Oxfmt on the TypeScript sources with `.oxfmtrc.json`; CSS, Markdown, JSON and
YAML are left as written.

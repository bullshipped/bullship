# Bullship

Before you finish a change, run `pnpm check` (typecheck, type-aware Oxlint, and the integration
tests, which need a Redis at `REDIS_URL`, default `redis://localhost:6379`). Fix lint warnings
rather than disabling rules; `.oxlintrc.json` turns off `no-floating-promises` only in tests,
because `node:test` returns promises from `test` and `describe`.

`pnpm format` runs Oxfmt with `.oxfmtrc.json`. The existing code has not had its one-time
reformat yet, so format only the files you change until it has.

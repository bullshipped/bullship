---
title: Read-only mode
description: Show Bullship to anyone, such as a public demo or an office wallboard, without letting them change anything.
---

Set `BULLSHIP_AUTH=viewer` to run a Bullship that nobody signs in to and nobody can change:

```sh
BULLSHIP_AUTH=viewer REDIS_URL=redis://redis:6379 bullship
```

```txt
Bullship listening on http://localhost:3200
  connection default (prefix "bull")
  sign-in is off (BULLSHIP_AUTH=viewer): everyone who can open Bullship is a viewer and changes nothing
```

Visitors see every queue, job and error, and the sidebar says **Read only**. Then:

- Every write answers `403`, such as retrying a job or pausing a queue:
  `{"error":"This needs the operator role; you are a viewer."}`
- Connections can't be added, changed or tested, as with `BULLSHIP_CONNECTIONS_EDITABLE=false`.
- There are no API tokens; the API and MCP answer without one, with viewer access.
- `/api/metrics` is open until you set `BULLSHIP_METRICS_TOKEN`.
- `/api/health` answers only `{"ok":true}`, so visitors don't see the server's memory or caches.

:::caution[Visitors see your job data]
Payloads, logs and stack traces are shown apart from the fields [Redaction](/docs/redaction/)
hides. Use read-only mode only on data you'd publish, such as a demo workload, or check the
redaction list first.
:::

---
title: Security
description: How Bullship protects its accounts and your Redis, what it stores, and how to report a vulnerability.
---

## Before you expose it

1. **Create the admin account right after the first start.** Until it exists, anyone who can open
   Bullship can create it.
2. **Keep the data directory on a named volume, or the data in PostgreSQL.** A container that
   loses its data directory loses its accounts, and the next visitor could create the admin
   account again. The image's own `VOLUME /data` is anonymous and isn't reused by a new container.
   Bullship warns at start when `/data` isn't on a volume. Where there is no lasting disk, set
   [`DATABASE_URL`](/docs/data-and-backups/#in-postgresql) and `BULLSHIP_ADMIN_EMAIL` with
   `BULLSHIP_ADMIN_PASSWORD`, so the admin exists before anyone can open Bullship.
3. **Serve it over HTTPS** with [`BULLSHIP_URL`](/docs/reverse-proxy/) set to the `https://`
   address, so cookies are `Secure` and HSTS is on.
4. **Set `BULLSHIP_TRUSTED_PROXIES`** behind a proxy, so sign-in rate limits count each person.
5. **Decide who may add connections.** `BULLSHIP_CONNECTIONS_EDITABLE=false` or
   `BULLSHIP_BLOCK_PRIVATE_ADDRESSES=true` (see [Connections](/docs/connections/#locking-connections-down)).
6. **Check [Redaction](/docs/redaction/)** against the fields your jobs carry.

With `BULLSHIP_AUTH=false`, everyone who reaches Bullship is an admin; use it only behind a proxy
that signs people in, on a private network.

## Requests

- The server checks the [role](/docs/auth-and-roles/) on every request.
- Requests are capped at 1 MB (16 MB for editing a job's data) before anything reads them.
- Writes must come from Bullship's own page: the server refuses ones a browser sends from another
  site, and form or text bodies.
- Pages carry a Content-Security-Policy that forbids framing them, `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`, plus HSTS when
  `BULLSHIP_URL` is `https`.
- Sign-in is rate limited per client address, and sessions are cookies that last 7 days.
- `/api/health` answers `{"ok":true}` to anyone and its details only to someone signed in.
- Deleting in bulk asks for the queue's name: drain and obliterate need `{"confirm":"<queue>"}` in
  the request, which the app sends for you.

## Host names

Bullship answers only at host names it is meant to be reached at, so another site can't point its
own name at Bullship's address and use it through a visitor's browser (DNS rebinding). It answers
at:

- `BULLSHIP_URL`'s host, and those in `BULLSHIP_ALLOWED_HOSTS`;
- IP addresses, and names without a dot, such as `localhost` or a Docker service name;
- names under `.localhost`, `.local`, `.internal` and `.home.arpa`.

Any other name gets `421` and a line in the log saying what to set. Add your names to
`BULLSHIP_ALLOWED_HOSTS`, comma-separated, or set it to `*` to allow any. Requests from a proxy in
`BULLSHIP_TRUSTED_PROXIES` may name any host.

## Your Redis

- Job writes act only on jobs found in one of the queue's states, never on the queue's own keys.
- Job filters search every job in a tab, but one Lua script reads at most 5,000 jobs or 16 MB of
  job data, and heavy reads run one at a time per connection, so Redis stays responsive to your
  workers while people use Bullship. One person may have 8 heavy reads waiting per connection;
  past that they get `429` with `Retry-After`, so nobody's views wait behind someone else's flood.
- An [API token](/docs/api-tokens/) deletes only with **Can delete** on, which is off for new
  tokens, over the API and MCP alike.
- The only delete over MCP is `remove_jobs`, for operator tokens with **Can delete**: failed jobs
  with one exact name or error, at most 1,000 a call, removed only when a second call confirms the
  count the first one gave. Nothing over MCP removes queues or jobs in other states.

See [What Bullship needs from Redis](/docs/redis/) for the commands it uses and an ACL.

## What is stored where

- Accounts and sessions are in `auth.db` (Better Auth on Node's built-in SQLite); passwords are
  scrypt hashes, API tokens SHA-256 hashes.
- Bullship creates the data directory readable only by its own user (`0700`) and every file in
  it as `0600`, and warns when others can open the directory.
- With `BULLSHIP_SECRET_KEY`, saved connection URLs and alert destinations are encrypted with
  AES-256-GCM, under a key stretched with scrypt and a random per-install salt in `secret-salt`.
  Keep the key outside the data directory.
- Every change people make is in **Settings › Activity** for 90 days, with the person's name,
  account id and email. Admins can't act as someone else.
- With [traces](/docs/traces/) on, spans are in `traces.db`, redacted before
  they are written; only senders with `BULLSHIP_TRACES_TOKEN` can add them, and requests, traces
  and the file are capped.
- Bullship sends no telemetry.

## Reporting a vulnerability

Please report vulnerabilities privately, not in public issues: open a
[private report on GitHub](https://github.com/bullshipped/bullship/security/advisories/new)
(Security › Report a vulnerability) with what you found, how to reproduce it, and the Bullship
version (**Settings › General** shows it). If you can't use GitHub, email
**security@bullship.app**. You should hear back within three working days.

Only the newest release gets fixes. Bullship is 0.x, so upgrade to the newest release before
reporting. Fixes are announced in the
[changelog](https://github.com/bullshipped/bullship/blob/main/CHANGELOG.md) once they're out.

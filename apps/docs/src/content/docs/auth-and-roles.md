---
title: Sign-in and roles
description: Accounts, the three roles, passwords and sessions, and turning sign-in off.
---

Everyone signs in with an email and password. The first account made on a new instance is the
admin; nobody can sign themselves up after that. Admins add people in **Settings › Members** and
set a first password that they pass on themselves. Bullship emails nobody unless
[`BULLSHIP_SMTP_URL`](/docs/configuration/#email) is set.

## Google and GitHub sign-in

People can also sign in with Google or GitHub, through an OAuth app your team makes for its own
Bullship. The sign-in page shows a button for each provider you set up, and none otherwise. Each
needs [`BULLSHIP_URL`](/docs/configuration/#sign-in-and-access), because the provider sends people
back only to the callback address registered with it.

### Google

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), set up the
   OAuth consent screen. With Google Workspace, choose **Internal**: Google then lets only your
   Workspace's people through, before Bullship checks anything.
2. Under **Credentials**, create an **OAuth client ID** of type **Web application**, with this
   authorized redirect URI (your `BULLSHIP_URL` followed by `/api/auth/callback/google`):
   ```text
   https://bullship.example.com/api/auth/callback/google
   ```
3. Give Bullship the client ID and secret:
   ```sh
   BULLSHIP_URL=https://bullship.example.com
   BULLSHIP_GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
   BULLSHIP_GOOGLE_CLIENT_SECRET=GOCSPX-…
   ```

### GitHub

1. Make the OAuth app in your organization's settings, under **Developer settings › OAuth Apps ›
   New OAuth App**, so the organization owns it. Set **Homepage URL** to your `BULLSHIP_URL` and
   **Authorization callback URL** to:
   ```text
   https://bullship.example.com/api/auth/callback/github
   ```
2. Generate a client secret, and give Bullship both:
   ```sh
   BULLSHIP_URL=https://bullship.example.com
   BULLSHIP_GITHUB_CLIENT_ID=Ov23li…
   BULLSHIP_GITHUB_CLIENT_SECRET=…
   ```

### Who can sign in with them

Setting up a provider lets nobody new in. By default Google and GitHub sign in only people who
already have a Bullship account and connected Google or GitHub to it themselves: signed in, in
**Settings › Your account**, with **Connect** on the provider's row. The row then says which Google
or GitHub account is connected, and **Disconnect** removes it. A Google or GitHub account never joins
a Bullship account because the two emails match, since Bullship's emails aren't verified and people
change their own.

To let your team join on their own, add an allowlist. People who join through it are viewers; an
admin gives them more in **Settings › Members**.

| Variable | Who may join |
| --- | --- |
| `BULLSHIP_GOOGLE_DOMAINS` | Google Workspace accounts of these domains, comma-separated, such as `acme.com,acme.co.uk`. Checked by the `hd` claim Google signs, so a personal Google account that uses a work address doesn't count |
| `BULLSHIP_GITHUB_ORG` | Active members of this GitHub organization; a pending invitation doesn't count. Bullship then also asks GitHub for `read:org`, and checks membership at every sign-in |

- Someone whose email already has a Bullship account is told to sign in with their password and
  connect the provider, instead of getting a second account.
- Google and GitHub never create the first account. The first admin still comes from the welcome
  screen or [`BULLSHIP_ADMIN_EMAIL`](/docs/configuration/#storage-and-the-server).
- Leaving the Workspace or organization stops the next sign-in, not a session already open, which
  lasts up to 7 days. To end it at once, remove or ban the person in **Settings › Members**.
- If the GitHub organization restricts OAuth apps, approve Bullship's app in the organization's
  settings (or make it there), or GitHub won't say who its members are and nobody joins.
- Joining, connecting and disconnecting are recorded in **Settings › Activity**.

Keep the client secrets where you keep your other secrets, not in a file in your repository.
Bullship asks Google only for the person's name, email and account id, and GitHub only for their
profile and email addresses, and it keeps none of the tokens either one returns.

## Roles

Each person has one of three roles, the same on every connection:

| Role | Can |
| --- | --- |
| Viewer | See queues, jobs, logs and settings |
| Operator | Also retry, promote and remove jobs, add jobs, change a job's delay or priority, pause and resume queues, create alert rules, and run bulk actions |
| Admin | Also add and remove connections, manage alert destinations and redaction, change settings, and manage people |

The server checks the role on every request: reads need a viewer, any other change to a queue
needs an operator, and connections, alert destinations, settings and people need an admin. A
request above your role answers `403` and says which role it needs:

```json
{"error":"This needs the operator role; you are a viewer."}
```

In the app, actions your role can't take stay visible but disabled, labeled with the role they
need. Bullship always keeps one admin: the last one can't be demoted or removed.

## Passwords and sessions

- Anyone can change their own password, in **Settings › Your account**. It asks for the current
  one, and by default signs them out on their other devices. Their [API tokens](/docs/api-tokens/)
  keep working; revoke those one by one in **Settings › API tokens**.
- Someone who joined with Google or GitHub has no password. They can set one in the same place,
  without a current password, within 10 minutes of signing in: a session left open longer can't
  add a password. After that they change it like anyone else.
- An admin can reset someone's password in **Settings › Members**, which signs that person out
  everywhere.
- With `BULLSHIP_SMTP_URL` and `BULLSHIP_URL` set, the sign-in page offers **Forgot your
  password?**. The emailed link works once, for 30 minutes, and using it signs the person out
  everywhere.
- Sessions are cookies that last 7 days. Passwords are stored as scrypt hashes in `auth.db`.
- Sign-in is rate limited per client address. Behind a proxy, set
  [`BULLSHIP_TRUSTED_PROXIES`](/docs/reverse-proxy/) so it counts each person, not the proxy.

## Activity

Every change someone makes (job and queue actions, limits, alert rules, connections, people,
tokens, people's own name, email and password, and connecting Google or GitHub) is recorded in **Settings › Activity**, for admins, for
90 days. Each entry keeps the person's name with their account id and email, since a name is
whatever they typed. Admins can't sign in as someone else, so an entry is always the work of the
person it names. **Settings › Members** shows when each person last used Bullship.

## Turning sign-in off

`BULLSHIP_AUTH` has three values:

| Value | Who can do what |
| --- | --- |
| `true` (default) | Everyone signs in and has their role |
| `false` | No sign-in. Everyone who can open Bullship is an admin. For a Bullship behind a proxy that already signs people in, on a private network |
| `viewer` | No sign-in. Everyone is a viewer and nothing can be changed. See [Read-only mode](/docs/read-only-mode/) |

With sign-in off, the API and MCP need no token, like the app, and API tokens can't be made.

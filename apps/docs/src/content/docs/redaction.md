---
title: Redaction
description: Hide secrets and personal data in job payloads from everyone, admins included.
---

**Settings › Redaction** lists job fields nobody sees in Bullship, admins included. The server
replaces hidden values with "••• hidden" before anything leaves it, so the app, the API and
[MCP](/docs/mcp/) all get the same hidden copy.

## What's hidden out of the box

Common secret names are on the list from the start: `password`, `token`, `apiKey`,
`authorization`, `cookie`, `ssn` and others. An admin can turn any of them off and add their own.

## Names and paths

| Entry | Hides |
| --- | --- |
| `iban` | A key named `iban` at any depth. Case and punctuation are ignored, so `api_key` also hides `apiKey` and `API-KEY` |
| `data.customer.ssn` | That one place in the job's data |
| `returnvalue.receipt` | That one place in the return value |
| `data.cards.*.number` | `number` in every item of `cards`; `*` is any one key or list item |

## Where it applies

- Job data, return values and progress.
- Logs, errors and stack traces: the value after a hidden name, such as `password=…` or
  `Authorization: Bearer …`, and the password in URLs, such as `postgres://app:…@db`.
- Error groups on the Errors tab, and their fingerprints.
- A payload too big to show whole is cut off at the first hidden name, and anything nested more
  than 64 levels deep is hidden.

"Data contains" search runs on the payload with hidden values emptied, so guessing a secret finds
nothing. Jobs whose data has hidden fields can't be edited or duplicated in Bullship, because saving
would write the dots back into Redis.

## What it doesn't cover

Queue names and job names are not redacted, nor are secrets in free text without a name before
them, such as a bare token in an error message. The list is saved in `redaction.json` in the data
directory; back it up with the rest.

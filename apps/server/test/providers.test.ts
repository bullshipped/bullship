// Sign-in with Google and GitHub, through the real API, against the local stand-in for both
// providers (stand-in.ts): what the browser may choose, where every outcome sends it, and the
// state that ties a callback to the browser that started it. Needs no Redis.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { Hono } from 'hono'
import { AlertService } from '../src/alerts.ts'
import { createApi } from '../src/app.ts'
import { AuditLog } from '../src/audit.ts'
import { createAuth } from '../src/auth.ts'
import { loadConfig } from '../src/config.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { ConnectionStore } from '../src/connections.ts'
import { QueueService } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'
import { CLIENTS, routeProviders, startStandIn, type GitHubIdentity, type GoogleIdentity } from './stand-in.ts'

const base = 'https://bullship.test'
const standIn = await startStandIn()
const unroute = routeProviders(standIn.origin)
const dirs: string[] = []
const pool = new RedisPool([])

async function makeApp(providers: Parameters<typeof createAuth>[0]['providers']) {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullship-providers-'))
  dirs.push(dataDir)
  const service = new QueueService(pool)
  const audit = await AuditLog.open(dataDir)
  const auth = await createAuth({ enabled: true, dataDir, url: base, providers, activity: (e) => audit.record(e) })
  const app = new Hono().route(
    '/api',
    createApi(
      pool,
      service,
      await ConnectionStore.open([], pool, { dataDir, editable: true }),
      auth,
      await AlertService.open(pool, service, { dataDir }),
      new ConnectionMonitor(pool, service),
      { url: base, dataDir, audit }
    )
  )
  /** Settings › Activity, oldest first, as rows of the audit table. */
  const activity = async () => (await audit.list()).entries.reverse()
  return { app, db: new DatabaseSync(join(dataDir, 'auth.db')), activity }
}
const { app, db } = await makeApp(CLIENTS)

after(async () => {
  unroute()
  await standIn.close()
  await pool.close()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** A browser: it keeps its cookies, and sends Origin on writes, as a real one does. Each has an
 * address of its own, so sign-in's rate limit (3 in 10 s per address) counts each separately. */
let browsers = 0
function browser(on = app) {
  const jar = new Map<string, string>()
  const socket = { remoteAddress: `10.0.0.${++browsers}`, remoteFamily: 'IPv4', remotePort: 50000 }
  const request = async (url: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await on.request(
      url.startsWith('http') ? url : `${base}/api${url}`,
      {
        method: init.method ?? (init.body ? 'POST' : 'GET'),
        headers: {
          ...(init.body !== undefined && { 'content-type': 'application/json', origin: base }),
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      },
      { incoming: { socket } }
    )
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';')
      const at = pair!.indexOf('=')
      const value = pair!.slice(at + 1)
      if (value) jar.set(pair!.slice(0, at), value)
      else jar.delete(pair!.slice(0, at))
    }
    return res
  }
  return {
    request,
    jar,
    /** Starts signing in with a provider and returns the authorize URL the page would open. */
    async start(provider: string, extra: object = {}) {
      const res = await request('/auth/sign-in/social', { body: { provider, ...extra } })
      return { status: res.status, url: ((await res.json()) as { url?: string }).url }
    },
    /** The whole round trip: start, the provider's page, and the callback. Returns where it lands. */
    async signIn(provider: 'google' | 'github', identity: GoogleIdentity | GitHubIdentity | null) {
      const { url } = await this.start(provider)
      standIn.next(provider as 'google', identity as GoogleIdentity | null)
      const res = await request(await standIn.authorize(url!))
      return res.headers.get('location')
    },
    /** Connect, signed in: start it, the provider's page, the callback. Returns where it lands. */
    async connect(provider: 'google' | 'github', identity: GoogleIdentity | GitHubIdentity, extra: object = {}) {
      const res = await request('/auth/link-social', { body: { provider, ...extra } })
      const { url } = (await res.json()) as { url?: string }
      if (!url) return `refused ${res.status}`
      standIn.next(provider as 'google', identity as GoogleIdentity)
      return (await request(await standIn.authorize(url))).headers.get('location')
    },
    async me() {
      return ((await (await request('/me')).json()) as { user: { email: string; role: string } | null }).user
    },
  }
}

const ada: GoogleIdentity = { sub: 'g-ada', email: 'ada@acme.dev', email_verified: true, name: 'Ada', hd: 'acme.dev' }

// The first account, made with a password as before; Ada then connects her Google account herself.
const setup = browser()
await setup.request('/auth/sign-up/email', {
  body: { name: 'Ada', email: 'ada@acme.dev', password: 'correct horse battery' },
})
assert.equal(await setup.connect('google', ada, { callbackURL: 'https://evil.example/' }), `${base}/?connected=google`)

test('the sign-in page offers only the providers this Bullship set up', async () => {
  assert.deepEqual(((await (await browser().request('/me')).json()) as { providers?: string[] }).providers, [
    'google',
    'github',
  ])
  const googleOnly = await makeApp({ google: CLIENTS.google })
  assert.deepEqual(
    ((await (await browser(googleOnly.app).request('/me')).json()) as { providers?: string[] }).providers,
    ['google']
  )
  assert.notEqual((await browser(googleOnly.app).start('github')).status, 200)
  const none = await makeApp(undefined)
  assert.equal(
    ((await (await browser(none.app).request('/me')).json()) as { providers?: string[] }).providers,
    undefined
  )
  assert.notEqual((await browser(none.app).start('google')).status, 200)
})

test('a linked Google account signs in, and Bullship keeps none of Google’s tokens', async () => {
  const b = browser()
  assert.equal(await b.signIn('google', ada), `${base}/`)
  assert.equal((await b.me())?.email, 'ada@acme.dev')
  const kept = db
    .prepare(`SELECT "accessToken", "refreshToken", "idToken" FROM account WHERE "providerId" = 'google'`)
    .get()
  assert.deepEqual({ ...kept }, { accessToken: null, refreshToken: null, idToken: null })
})

test('the browser names only the provider: where to return, scopes and extra parameters are the server’s', async () => {
  const b = browser()
  const { url } = await b.start('google', {
    callbackURL: 'https://evil.example/',
    errorCallbackURL: 'https://evil.example/',
    newUserCallbackURL: 'https://evil.example/',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    additionalParams: { hd: 'evil.example' },
    loginHint: 'victim@acme.dev',
  })
  const authorize = new URL(url!)
  assert.equal(authorize.origin + authorize.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(authorize.searchParams.get('redirect_uri'), `${base}/api/auth/callback/google`)
  assert.equal(authorize.searchParams.get('scope'), 'email profile openid')
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256')
  for (const p of ['hd', 'login_hint']) assert.equal(authorize.searchParams.get(p), null, p)
  // …and wherever the body said, the callback returns to Bullship.
  standIn.next('google', ada)
  const res = await b.request(await standIn.authorize(url!))
  assert.equal(res.headers.get('location'), `${base}/`)

  const github = new URL((await b.start('github', { scopes: ['repo', 'admin:org'] })).url!)
  assert.equal(github.searchParams.get('scope'), 'read:user user:email')
})

test('an ID token from the browser signs nobody in', async () => {
  const claims = Buffer.from(JSON.stringify({ ...ada, aud: CLIENTS.google.clientId })).toString('base64url')
  const b = browser()
  const res = await b.request('/auth/sign-in/social', {
    body: { provider: 'google', idToken: { token: `e30.${claims}.c2ln` } },
  })
  assert.equal(((await res.json()) as { token?: string }).token, undefined)
  assert.equal(await b.me(), null)
})

test('a callback counts only once, only in the browser that started it, and only for 10 minutes', async () => {
  const fail = (to: string | null) => new URL(to!).searchParams.get('error')

  // Replayed: the state was used up by the first callback.
  const b = browser()
  const { url } = await b.start('google')
  standIn.next('google', ada)
  const back = await standIn.authorize(url!)
  assert.equal((await b.request(back)).headers.get('location'), `${base}/`)
  const replay = browser()
  for (const [k, v] of b.jar) if (k.endsWith('state')) replay.jar.set(k, v)
  assert.equal(fail((await replay.request(back)).headers.get('location')), 'state_mismatch')

  // Another browser: someone sends a victim the callback link of a sign-in they started (login CSRF).
  const attacker = browser()
  const started = await attacker.start('google')
  standIn.next('google', ada)
  const link = await standIn.authorize(started.url!)
  const victim = browser()
  assert.equal(fail((await victim.request(link)).headers.get('location')), 'state_mismatch')
  assert.equal(await victim.me(), null)

  // No state at all, and a made-up one.
  assert.equal(
    fail((await browser().request(`${base}/api/auth/callback/google?code=x`)).headers.get('location')),
    'state_not_found'
  )
  assert.equal(
    fail((await browser().request(`${base}/api/auth/callback/google?code=x&state=made-up`)).headers.get('location')),
    'state_mismatch'
  )

  // Too late: a state older than 10 minutes, with its cookie still there.
  const slow = browser()
  const late = await slow.start('google')
  const state = new URL(late.url!).searchParams.get('state')!
  const row = db.prepare(`SELECT value FROM verification WHERE identifier LIKE ?`).get(`%${state}%`) as {
    value: string
  }
  db.prepare(`UPDATE verification SET value = ? WHERE identifier LIKE ?`).run(
    JSON.stringify({ ...JSON.parse(row.value), expiresAt: Date.now() - 1 }),
    `%${state}%`
  )
  standIn.next('google', ada)
  assert.equal(fail((await slow.request(await standIn.authorize(late.url!))).headers.get('location')), 'state_mismatch')
  assert.equal(await slow.me(), null)
})

test('every way a sign-in fails ends on Bullship’s sign-in page, signed out, saying which provider', async () => {
  // Cancel on Google's page.
  const cancelled = browser()
  assert.equal(await cancelled.signIn('google', null), `${base}/?via=google&error=access_denied`)
  assert.equal(await cancelled.me(), null)

  // A code Google refuses (made up, or used already).
  const b = browser()
  const { url } = await b.start('google')
  const state = new URL(url!).searchParams.get('state')!
  const res = await b.request(`${base}/api/auth/callback/google?code=made-up&state=${state}`)
  assert.equal(res.headers.get('location'), `${base}/?via=google&error=invalid_code`)
  assert.equal(await b.me(), null)

  // An error from the provider with a description written to look like Bullship's own message:
  // it goes back in the address only, and the page shows its own words for known codes.
  const odd = browser()
  const started = await odd.start('google')
  const s = new URL(started.url!).searchParams.get('state')!
  const to = (
    await odd.request(
      `${base}/api/auth/callback/google?state=${s}&error=server_error&error_description=${encodeURIComponent('Call 555')}`
    )
  ).headers.get('location')!
  assert.equal(new URL(to).origin, base)
  assert.equal(await odd.me(), null)
})

test('a Google account linked to nobody gets no account and no session', async () => {
  const before = (db.prepare('SELECT count(*) AS n FROM "user"').get() as { n: number }).n
  const b = browser()
  const to = await b.signIn('google', {
    sub: 'g-new',
    email: 'new@acme.dev',
    email_verified: true,
    name: 'New',
    hd: 'acme.dev',
  })
  assert.match(to!, /^https:\/\/bullship\.test\/\?via=google&error=/)
  assert.equal(await b.me(), null)
  assert.equal((db.prepare('SELECT count(*) AS n FROM "user"').get() as { n: number }).n, before)
  // Not even when the email matches an existing account, whose email nobody verified.
  const same = browser()
  await same.signIn('google', { ...ada, sub: 'g-someone-else' })
  assert.equal(await same.me(), null)
})

test('the provider-token endpoints answer 404, and only Google or GitHub can be disconnected', async () => {
  const b = browser()
  await b.signIn('google', ada)
  for (const path of ['get-access-token', 'refresh-token'])
    assert.equal((await b.request(`/auth/${path}`, { body: { providerId: 'google' } })).status, 404, path)
  assert.equal((await b.request('/auth/account-info')).status, 404)
  assert.equal((await b.request('/auth/unlink-account', { body: { providerId: 'credential' } })).status, 404)
})

test('Connect links only the account of whoever is signed in, and never by email', async () => {
  // Signed out, Connect starts nothing.
  assert.match((await browser().connect('google', ada)) ?? '', /^refused 40[13]$/)
  // An identity already linked to Ada can't be connected to someone else.
  const made = await setup.request('/auth/admin/create-user', {
    body: { name: 'Bob', email: 'bob@acme.dev', password: 'correct horse battery', role: 'operator' },
  })
  assert.equal(made.status, 200)
  const bob = browser()
  await bob.request('/auth/sign-in/email', { body: { email: 'bob@acme.dev', password: 'correct horse battery' } })
  const stolen = await bob.connect('google', ada)
  assert.match(stolen!, /error=account_already_linked_to_different_user/)
  // His own Google account, under another address, connects; then it signs him in, as himself.
  const bobGoogle = { sub: 'g-bob', email: 'bob.personal@gmail.com', email_verified: true, name: 'Bob' }
  assert.equal(await bob.connect('google', bobGoogle), `${base}/?connected=google`)
  // Settings › Your account says which Google account it is: its own address, not Bob's Bullship one.
  const connected = async () => ((await (await bob.request('/account')).json()) as { connected: unknown }).connected
  assert.deepEqual(await connected(), [{ provider: 'google', email: 'bob.personal@gmail.com' }])
  const again = browser()
  assert.equal(await again.signIn('google', bobGoogle), `${base}/`)
  assert.deepEqual(await again.me().then((u) => [u?.email, u?.role]), ['bob@acme.dev', 'operator'])
  // Disconnected, it signs nobody in.
  const unlinked = await bob.request('/auth/unlink-account', { body: { providerId: 'google' } })
  assert.equal(unlinked.status, 200, await unlinked.clone().text())
  assert.deepEqual(await connected(), [])
  const after = browser()
  await after.signIn('google', bobGoogle)
  assert.equal(await after.me(), null)
})

test('with BULLSHIP_GOOGLE_DOMAINS, only Workspace accounts of those domains join, as viewers', async () => {
  const acme = await makeApp({ google: { ...CLIENTS.google, domains: ['acme.dev'] } })
  const first = browser(acme.app)
  await first.request('/auth/sign-up/email', {
    body: { name: 'Ada', email: 'ada@acme.dev', password: 'correct horse battery' },
  })
  const users = () => (acme.db.prepare('SELECT count(*) AS n FROM "user"').get() as { n: number }).n

  const grace = browser(acme.app)
  const g = { sub: 'g-grace', email: 'grace@acme.dev', email_verified: true, name: 'Grace', hd: 'acme.dev' }
  assert.equal(await grace.signIn('google', g), `${base}/`)
  assert.deepEqual(await grace.me().then((u) => [u?.email, u?.role]), ['grace@acme.dev', 'viewer'])
  const joined = (await acme.activity()).at(-1)!
  assert.deepEqual(
    [joined.who, joined.email, joined.action, joined.detail],
    ['Grace', 'grace@acme.dev', 'join with Google', 'Google Workspace acme.dev']
  )

  const refused = async (identity: GoogleIdentity, error: string) => {
    const before = users()
    const b = browser(acme.app)
    assert.equal(await b.signIn('google', identity), `${base}/?via=google&error=${error}`, identity.email)
    assert.equal(await b.me(), null)
    assert.equal(users(), before)
  }
  // A personal Google account, even one that shows a work address: Google signs no hd for it.
  await refused({ sub: 'g-m1', email: 'mallory@gmail.com', email_verified: true, name: 'M' }, 'not_allowed')
  await refused({ sub: 'g-m2', email: 'mallory@acme.dev', email_verified: true, name: 'M' }, 'not_allowed')
  // Another Workspace, and one whose domain only ends like it.
  await refused({ sub: 'g-m3', email: 'm@evil.dev', email_verified: true, name: 'M', hd: 'evil.dev' }, 'not_allowed')
  await refused(
    { sub: 'g-m4', email: 'm@x.acme.dev', email_verified: true, name: 'M', hd: 'notacme.dev' },
    'not_allowed'
  )
  await refused({ ...g, sub: 'g-m5', email: 'new@acme.dev', email_verified: false }, 'email_not_verified')
  // Ada's address, from a Workspace account not connected to her account: told to connect it, not linked.
  await refused({ ...g, sub: 'g-ada-2', email: 'ada@acme.dev' }, 'account_not_linked')
})

test('someone who joined with Google sets a first password only right after signing in; changing it keeps API tokens', async () => {
  const acme = await makeApp({ google: { ...CLIENTS.google, domains: ['acme.dev'] } })
  await browser(acme.app).request('/auth/sign-up/email', {
    body: { name: 'Ada', email: 'ada@acme.dev', password: 'correct horse battery' },
  })
  const g = { sub: 'g-grace', email: 'grace@acme.dev', email_verified: true, name: 'Grace', hd: 'acme.dev' }
  const account = async (b: ReturnType<typeof browser>) =>
    (await (await b.request('/account')).json()) as { hasPassword: boolean }
  const post = async (b: ReturnType<typeof browser>, path: string, body: object) => {
    const res = await b.request(path, { body })
    return { status: res.status, body: (await res.json()) as { error?: string; code?: string; token?: string } }
  }

  // A sign-in from more than 10 minutes ago can't add a password: it may be a laptop left open.
  const stale = browser(acme.app)
  await stale.signIn('google', g)
  assert.equal((await account(stale)).hasPassword, false)
  const old = new Date(Date.now() - 11 * 60_000).toISOString()
  acme.db.prepare('UPDATE session SET "createdAt" = ?').run(old)
  assert.equal(
    (await post(stale, '/auth/set-password', { newPassword: 'grace first password' })).body.code,
    'SIGN_IN_AGAIN'
  )
  // Nor does Change password work for her: there is no current password to give.
  assert.equal(
    (await post(stale, '/auth/change-password', { currentPassword: 'x', newPassword: 'grace first password' })).status,
    400
  )

  const grace = browser(acme.app)
  await grace.signIn('google', g)
  assert.equal((await post(grace, '/auth/set-password', { newPassword: 'short' })).status, 400)
  assert.equal((await post(grace, '/auth/set-password', { newPassword: 'grace first password' })).status, 200)
  assert.equal((await account(grace)).hasPassword, true)
  // Once set, it is changed, never set again without the current one.
  assert.equal((await post(grace, '/auth/set-password', { newPassword: 'someone else picks' })).status, 400)
  assert.equal(
    (
      await browser(acme.app).request('/auth/sign-in/email', {
        body: { email: 'grace@acme.dev', password: 'grace first password' },
      })
    ).status,
    200
  )

  // Changing it signs out her other sessions, and leaves her API tokens working.
  const token = (await post(grace, '/tokens', { name: 'ci', role: 'viewer', days: 30 })).body.token!
  const withToken = async () =>
    (await acme.app.request(`${base}/api/connections`, { headers: { authorization: `Bearer ${token}` } })).status
  assert.equal(await withToken(), 200)
  const changed = await post(grace, '/auth/change-password', {
    currentPassword: 'grace first password',
    newPassword: 'grace second password',
    revokeOtherSessions: true,
  })
  assert.equal(changed.status, 200)
  assert.equal(await stale.me(), null, 'her other sessions end')
  assert.equal(await withToken(), 200, 'her API tokens keep working')

  const rows = (await acme.activity()).filter((e) => e.email === 'grace@acme.dev')
  assert.deepEqual(
    rows.filter((e) => e.action !== 'add API token').map((e) => [e.action, e.detail ?? null]),
    [
      ['join with Google', 'Google Workspace acme.dev'],
      ['set own password', null],
      ['change own password', 'signed out other sessions'],
    ]
  )
  assert.doesNotMatch(JSON.stringify(rows), /grace (first|second) password/, 'no password is ever logged')
})

test('with BULLSHIP_GITHUB_ORG, only its active members join; a pending invitation doesn’t count', async () => {
  const acme = await makeApp({ github: { ...CLIENTS.github, org: 'acme' } })
  await browser(acme.app).request('/auth/sign-up/email', {
    body: { name: 'Ada', email: 'ada@acme.dev', password: 'correct horse battery' },
  })
  const person = (id: number, extra: Partial<GitHubIdentity>): GitHubIdentity => ({
    id,
    login: `u${id}`,
    name: null,
    emails: [{ email: `u${id}@example.com`, primary: true, verified: true }],
    ...extra,
  })
  const member = browser(acme.app)
  assert.equal(await member.signIn('github', person(1, { orgs: ['acme'] })), `${base}/`)
  assert.equal((await member.me())?.role, 'viewer')
  for (const [who, error] of [
    [person(2, { invitedTo: ['acme'] }), 'not_allowed'],
    [person(3, { orgs: ['other'] }), 'not_allowed'],
    [
      person(4, { orgs: ['acme'], emails: [{ email: 'u4@example.com', primary: true, verified: false }] }),
      'email_not_verified',
    ],
  ] as const) {
    const b = browser(acme.app)
    assert.equal(await b.signIn('github', who), `${base}/?via=github&error=${error}`, who.login)
    assert.equal(await b.me(), null)
  }
  // Leaving the organization stops the next sign-in, though the account stays.
  const left = browser(acme.app)
  assert.equal(await left.signIn('github', person(1, { orgs: [] })), `${base}/?via=github&error=not_allowed`)
  assert.equal(await left.me(), null)
})

test('Google and GitHub never make the first account, allowlisted or not', async () => {
  const empty = await makeApp({ google: { ...CLIENTS.google, domains: ['acme.dev'] } })
  const b = browser(empty.app)
  const { url } = await b.start('google')
  standIn.next('google', ada)
  const res = await b.request(await standIn.authorize(url!))
  assert.equal(res.headers.get('location'), `${base}/?error=no_admin_yet`)
  assert.equal(await b.me(), null)
  assert.equal((empty.db.prepare('SELECT count(*) AS n FROM "user"').get() as { n: number }).n, 0)
})

test('Google and GitHub sign-in need both halves of the OAuth app, BULLSHIP_URL, and sign-in on', () => {
  assert.deepEqual(
    loadConfig({
      BULLSHIP_URL: base,
      BULLSHIP_GOOGLE_CLIENT_ID: 'id',
      BULLSHIP_GOOGLE_CLIENT_SECRET: 'x',
      BULLSHIP_GOOGLE_DOMAINS: 'Acme.dev, acme.co.uk',
    }).providers.google?.domains,
    ['acme.dev', 'acme.co.uk']
  )
  assert.throws(() => loadConfig({ BULLSHIP_GOOGLE_DOMAINS: 'acme.dev' }), /without BULLSHIP_GOOGLE_CLIENT_ID/)
  assert.throws(() => loadConfig({ BULLSHIP_GITHUB_ORG: 'acme' }), /without BULLSHIP_GITHUB_CLIENT_ID/)
  assert.throws(
    () =>
      loadConfig({
        BULLSHIP_URL: base,
        BULLSHIP_GOOGLE_CLIENT_ID: 'i',
        BULLSHIP_GOOGLE_CLIENT_SECRET: 's',
        BULLSHIP_GOOGLE_DOMAINS: '*',
      }),
    /not a domain name/
  )
  const google = { BULLSHIP_GOOGLE_CLIENT_ID: 'id', BULLSHIP_GOOGLE_CLIENT_SECRET: 'x' }
  assert.deepEqual(loadConfig({ ...google, BULLSHIP_URL: base }).providers, {
    google: { clientId: 'id', clientSecret: 'x' },
  })
  assert.deepEqual(loadConfig({}).providers, {})
  assert.throws(() => loadConfig({ BULLSHIP_GITHUB_CLIENT_ID: 'id', BULLSHIP_URL: base }), /together/)
  assert.throws(() => loadConfig(google), /needs BULLSHIP_URL/)
  assert.throws(() => loadConfig({ ...google, BULLSHIP_URL: base, BULLSHIP_AUTH: 'false' }), /sign-in is off/)
})

// Upgrading with existing data: the published release in BULLSHIP_UPGRADE_FROM (default 0.1.0, the
// first, whose tables later versions add columns to) runs on a fresh data directory and gets an
// admin, a viewer, an API token, a saved connection, a signed webhook destination and an alert
// rule through its API. Then this checkout starts on the same directory and everything must still
// work. The old release is installed from npm once into the temp directory and reused after.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Redis } from 'ioredis'

const from = process.env.BULLSHIP_UPGRADE_FROM || '0.1.0'
const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bsupgrade${process.pid}`
const dataDir = mkdtempSync(join(tmpdir(), 'bullship-upgrade-'))
const running: ChildProcess[] = []

after(async () => {
  for (const p of running) p.kill('SIGKILL')
  const redis = new Redis(url)
  const keys = await redis.keys(`${prefix}*`)
  if (keys.length) await redis.del(...keys)
  await redis.quit()
  rmSync(dataDir, { recursive: true, force: true })
})

function oldRelease(): string {
  const dir = join(tmpdir(), `bullship-release-${from}`)
  const server = join(dir, 'node_modules/bullship/dist/server.js')
  if (!existsSync(server)) {
    mkdirSync(dir, { recursive: true })
    execFileSync('npm', ['install', '--no-audit', '--no-fund', '--silent', '--prefix', dir, `bullship@${from}`], {
      stdio: 'inherit',
    })
  }
  return server
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

/** Starts a Bullship on the shared data directory and waits until it answers. */
async function start(script: string) {
  const port = await freePort()
  let log = ''
  const child = spawn(process.execPath, [script], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      REDIS_URL: url,
      BULLSHIP_PREFIX: prefix,
      BULLSHIP_DATA_DIR: dataDir,
      BULLSHIP_SECRET_KEY: 'upgrade-test-key-that-is-long-enough-0123456789',
      BULLSHIP_HISTORY_DAYS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  running.push(child)
  child.stdout!.on('data', (d) => (log += d))
  child.stderr!.on('data', (d) => (log += d))
  const base = `http://localhost:${port}`
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) throw new Error(`${script} exited ${child.exitCode}:\n${log}`)
    const ok = await fetch(`${base}/api/health`).then(
      (r) => r.ok,
      () => false
    )
    if (ok) break
    if (i > 150) throw new Error(`${script} did not answer in 15 s:\n${log}`)
    await new Promise((r) => setTimeout(r, 100))
  }
  const call = async (
    path: string,
    opts: { method?: string; body?: unknown; cookie?: string; token?: string } = {}
  ) => {
    const res = await fetch(`${base}/api${path}`, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers: {
        origin: base,
        'content-type': 'application/json',
        ...(opts.cookie && { cookie: opts.cookie }),
        ...(opts.token && { authorization: `Bearer ${opts.token}` }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    })
    const text = await res.text()
    let body: any
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
    return { status: res.status, body, cookie }
  }
  const stop = async () => {
    child.kill('SIGTERM')
    if (child.exitCode === null) await new Promise((r) => child.once('exit', r))
  }
  return { call, stop, log: () => log }
}

const password = 'correct horse battery'

test(`a data directory written by ${from} works after upgrading to this version`, { timeout: 180_000 }, async () => {
  const old = await start(oldRelease())
  const admin = await old.call('/auth/sign-up/email', {
    body: { name: 'Ada', email: 'ada@example.com', password },
  })
  assert.ok(admin.status < 300, JSON.stringify(admin.body))
  const cookie = admin.cookie
  const viewer = await old.call('/auth/admin/create-user', {
    cookie,
    body: { name: 'Vic', email: 'vic@example.com', password, role: 'viewer' },
  })
  assert.ok(viewer.status < 300, JSON.stringify(viewer.body))
  const token = await old.call('/tokens', { cookie, body: { name: 'ci', role: 'operator', days: 30 } })
  assert.ok(token.status < 300, JSON.stringify(token.body))
  const conn = await old.call('/connections', { cookie, body: { name: 'Second', url, prefix: `${prefix}b` } })
  assert.ok(conn.status < 300, JSON.stringify(conn.body))
  const hook = await old.call('/destinations', {
    cookie,
    body: { kind: 'webhook', label: 'Hook', target: 'https://hooks.example.com/bullship/abc', secret: 's3cret' },
  })
  assert.ok(hook.status < 300, JSON.stringify(hook.body))
  // Unnamed, so it was labelled with its whole host name.
  const unnamed = await old.call('/destinations', {
    cookie,
    body: { kind: 'webhook', target: 'https://eo9hooksubdomain77.m.example.io/' },
  })
  assert.ok(unnamed.status < 300, JSON.stringify(unnamed.body))
  const rule = await old.call('/c/default/alerts', {
    cookie,
    body: {
      name: 'Failures',
      metric: 'failed',
      scope: { kind: 'all' },
      op: 'above',
      threshold: 5,
      windowMs: 300_000,
      destinations: [hook.body.id],
      repeatMs: 0,
    },
  })
  assert.ok(rule.status < 300, JSON.stringify(rule.body))
  await old.stop()

  const now = await start(join(import.meta.dirname, '../src/index.ts'))
  // The session from before the upgrade still signs Ada in, and so does her password.
  assert.equal((await now.call('/me', { cookie })).body.user?.email, 'ada@example.com', now.log())
  const vic = await now.call('/auth/sign-in/email', { body: { email: 'vic@example.com', password } })
  assert.ok(vic.status < 300, JSON.stringify(vic.body))
  assert.equal((await now.call('/me', { cookie: vic.cookie })).body.user.role, 'viewer')
  assert.equal((await now.call('/c/default/queues/q/pause', { method: 'POST', cookie: vic.cookie })).status, 403)

  // The token keeps its role and Can delete; one made before Can delete existed keeps deleting, as it always could.
  const t = token.body.token as string
  const canDelete: boolean = token.body.info?.canDelete ?? true
  assert.equal((await now.call('/connections', { token: t })).status, 200)
  assert.notEqual((await now.call('/c/default/queues/q/pause', { method: 'POST', token: t })).status, 403)
  const removal = await now.call('/c/default/queues/q/jobs-bulk/remove', { token: t, body: { ids: ['1'] } })
  assert.equal(removal.status === 403, !canDelete, JSON.stringify(removal.body))
  const listed = (await now.call('/tokens', { cookie })).body.tokens as any[]
  assert.deepEqual(
    listed.map((x) => [x.name, x.role, x.canDelete]),
    [['ci', 'operator', canDelete]]
  )

  // The saved connection opens with its sealed URL.
  const conns = (await now.call('/connections', { cookie })).body.connections as any[]
  const second = conns.find((c) => c.name === 'Second')
  assert.ok(second, JSON.stringify(conns))
  assert.equal((await now.call(`/c/${second.id}/queues`, { cookie })).status, 200)

  // The destination keeps its secret and the rule still points at it. A label that was a whole
  // host name keeps only the site's, and a viewer sees no part of either target.
  const dests = (await now.call('/destinations', { cookie })).body as any[]
  assert.deepEqual(
    dests.map((d) => [d.id, d.kind, d.label, d.signed, d.rules]),
    [
      [hook.body.id, 'webhook', 'Hook', true, 1],
      [unnamed.body.id, 'webhook', 'example.io', false, 0],
    ]
  )
  const seen = JSON.stringify((await now.call('/destinations', { cookie: vic.cookie })).body)
  assert.ok(!seen.includes('hooks.example.com') && !seen.includes('eo9hooksubdomain77'), seen)
  const rules = (await now.call('/c/default/alerts', { cookie })).body.rules as any[]
  assert.deepEqual(
    rules.map((r) => [r.name, r.destinations]),
    [['Failures', [hook.body.id]]]
  )
  // Writes made before the upgrade are still in the activity log, and new ones add to it.
  const activity = (await now.call('/activity', { cookie })).body.entries as any[]
  assert.ok(activity.length > 0, 'the activity log from before the upgrade')
  await now.stop()
})

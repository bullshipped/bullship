// Alert rules against a real Redis (REDIS_URL): readings, firing per queue, repeat reminders and
// resolving, with notifications delivered to a local HTTP endpoint standing in for a webhook.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { connect, createServer as createNetServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Queue, Worker } from 'bullmq'
import { Redis } from 'ioredis'
import { replay, type AlertScope, type AlertSeries, type WebhookBody } from '@bullship/shared'
import { AlertService } from '../src/alerts.ts'
import { createMailer } from '../src/mail.ts'
import { QueueService } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bsalert${process.pid}`
const redis = new Redis(url)
const pool = new RedisPool([{ id: 't', name: 'Test', url, prefix }])
const dataDir = mkdtempSync(join(tmpdir(), 'bullship-alerts-'))
const received: WebhookBody[] = []
const SECRET = 'hook-secret'
const sink = createServer((req, res) => {
  let body = ''
  req.on('data', (c: Buffer) => (body += c))
  req.on('end', () => {
    // Bullship signs the exact body it sends; drop anything whose signature doesn't match.
    const sig = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`
    if (req.headers['x-bullship-signature'] === sig) received.push(JSON.parse(body) as WebhookBody)
    res.end('ok')
  })
})
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve))
const alerts = await AlertService.open(pool, new QueueService(pool), { dataDir })

after(async () => {
  const keys = await redis.keys(`${prefix}:*`)
  if (keys.length) await redis.del(...keys)
  redis.disconnect()
  sink.close()
  await pool.close()
  rmSync(dataDir, { recursive: true, force: true })
})

async function failures(queue: string, n: number, at: number) {
  await redis.hset(`${prefix}:${queue}:meta`, 'opts.maxLenEvents', '10000')
  for (let i = 0; i < n; i++) await redis.zadd(`${prefix}:${queue}:failed`, at, `${at}-${i}`)
}

test('a rule over every queue fires on the queue over its threshold only, reminds, then resolves', async (t) => {
  const now = Date.now()
  await failures('a', 5, now - 10_000)
  await failures('b', 1, now - 10_000)
  // Old failures outside the 5-minute window don't count.
  await failures('b', 9, now - 20 * 60_000)
  const hook = await alerts.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
    secret: SECRET,
  })
  const rule = await alerts.create(
    't',
    {
      name: 'Failures',
      metric: 'failed',
      scope: { kind: 'all' },
      op: 'above',
      threshold: 2,
      windowMs: 5 * 60_000,
      destinations: [hook.id],
      repeatMs: 30 * 60_000,
    },
    'tester'
  )

  await alerts.tick()
  let view = (await alerts.list('t')).rules.find((r) => r.id === rule.id)!
  assert.equal(view.status, 'firing')
  assert.deepEqual(view.firingOn, ['a'])
  assert.equal(view.value, 5)
  assert.deepEqual(
    received.map((r) => [r.event, r.rule, r.connection, r.queue, r.value, r.threshold, r.window]),
    [['alert.fired', 'Failures', 'Test', 'a', 5, 2, '5 min']]
  )

  // Still firing: no new notice until the repeat interval has passed.
  await alerts.tick()
  assert.equal(received.length, 1)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 60_000 })
  await failures('a', 5, Date.now() - 10_000)
  await alerts.tick()
  assert.equal(received.length, 2)
  assert.equal(received[1].event, 'alert.fired')

  // The failures age out of the window: it resolves and says so once.
  t.mock.timers.setTime(Date.now() + 10 * 60_000)
  await alerts.tick()
  view = (await alerts.list('t')).rules.find((r) => r.id === rule.id)!
  assert.equal(view.status, 'ok')
  assert.equal(received.length, 3)
  assert.equal(received[2].event, 'alert.resolved')
  const events = (await alerts.detail('t', rule.id)).events.map((e) => e.kind)
  assert.deepEqual(events, ['resolved', 'fired'])
  t.mock.timers.reset()
})

test('replaying a series counts rising crossings, not readings above the threshold', () => {
  const s: AlertSeries = { start: 0, hi: [0, 60, 70, 10, null, 80, 0], lo: [] }
  assert.deepEqual(replay(s, 'above', 50), { times: 2, last: 5 * 15 * 60_000 })
  assert.deepEqual(replay(s, 'above', 100), { times: 0, last: undefined })
})

test('a notice that could not be sent is sent again later; a rule whose queues went away resolves', async (t) => {
  let failing = true
  const got: WebhookBody[] = []
  const flaky = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c))
    req.on('end', () => {
      if (failing) return res.writeHead(500).end()
      got.push(JSON.parse(body) as WebhookBody)
      res.end('ok')
    })
  })
  await new Promise<void>((resolve) => flaky.listen(0, '127.0.0.1', resolve))
  t.after(() => flaky.close())
  const hook = await alerts.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(flaky.address() as AddressInfo).port}/`,
  })
  await redis.hset(`${prefix}:p.x:meta`, 'opts.maxLenEvents', '10000')
  await redis.rpush(`${prefix}:p.x:wait`, '1', '2', '3')
  const rule = await alerts.create(
    't',
    {
      name: 'Backlog',
      metric: 'waiting',
      scope: { kind: 'match', pattern: 'p.*' },
      op: 'above',
      threshold: 0,
      windowMs: 0,
      destinations: [hook.id],
      repeatMs: 0,
    },
    'tester'
  )
  const kinds = async () => (await alerts.detail('t', rule.id)).events.map((e) => e.kind)

  // Past the clock the test above left behind, so its cached queue list has expired.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60 * 60_000 })
  await alerts.tick()
  assert.deepEqual(await kinds(), ['fired'])
  assert.equal((await alerts.detail('t', rule.id)).events[0].failed.length, 1)

  // The endpoint recovers. The retry waits for its backoff (30 s), then goes out once.
  failing = false
  await alerts.tick()
  assert.equal(got.length, 0)
  t.mock.timers.setTime(Date.now() + 31_000)
  await alerts.tick()
  assert.deepEqual(
    got.map((b) => [b.event, b.queue]),
    [['alert.fired', 'p.x']]
  )
  assert.deepEqual(await kinds(), ['delivered', 'fired'])
  await alerts.tick()
  assert.equal(got.length, 1)

  // The only matching queue is removed: the rule resolves and says so, instead of firing forever.
  await redis.del(`${prefix}:p.x:meta`, `${prefix}:p.x:wait`)
  t.mock.timers.setTime(Date.now() + 15_000)
  await alerts.tick()
  assert.equal((await alerts.list('t')).rules.find((r) => r.id === rule.id)!.status, 'ok')
  assert.deepEqual(
    got.map((b) => b.event),
    ['alert.fired', 'alert.resolved']
  )
  assert.equal((await kinds())[0], 'resolved')
  t.mock.timers.reset()
  await alerts.remove('t', rule.id)
})

test('a Redis that does not answer fires the unreachable rule', async () => {
  pool.add({ id: 'gone', name: 'Gone', url: 'redis://127.0.0.1:1', prefix })
  const hook = await alerts.addDestination({ kind: 'webhook', target: 'http://127.0.0.1:1/', label: 'nowhere' })
  const rule = await alerts.create(
    'gone',
    {
      name: 'Down',
      metric: 'down',
      scope: { kind: 'connection' },
      op: 'above',
      threshold: 0,
      windowMs: 0,
      destinations: [hook.id],
      repeatMs: 0,
    },
    'tester'
  )
  await alerts.tick()
  const view = (await alerts.list('gone')).rules.find((r) => r.id === rule.id)!
  assert.deepEqual([view.status, view.value], ['firing', 1])
  await alerts.remove('gone', rule.id)
  await pool.remove('gone')
})

test('email destinations send through BULLSHIP_SMTP_URL, and are refused without it', async (t) => {
  // A minimal SMTP server that keeps what it is sent.
  const mails: string[] = []
  const smtp = createNetServer((sock) => {
    let data = false
    let msg = ''
    sock.write('220 test\r\n')
    sock.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\r\n').slice(0, -1)) {
        if (data && line === '.') {
          data = false
          mails.push(msg)
          msg = ''
          sock.write('250 OK\r\n')
        } else if (data) msg += `${line}\n`
        else if (/^DATA/i.test(line)) {
          data = true
          sock.write('354 go\r\n')
        } else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n')
        else sock.write('250 OK\r\n')
      }
    })
  })
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))
  t.after(() => smtp.close())
  const mail = createMailer(`smtp://127.0.0.1:${(smtp.address() as AddressInfo).port}`, 'Bullship <alerts@example.com>')
  const withMail = await AlertService.open(pool, new QueueService(pool), { dataDir, mail })

  const dest = await withMail.addDestination({ kind: 'email', target: 'oncall@example.com', label: 'On-call' })
  const res = await withMail.testDestination(dest.id)
  assert.deepEqual(res.sent, ['On-call'])
  assert.match(mails[0], /^To: oncall@example\.com$/m)
  assert.match(mails[0], /^Subject: Test from Bullship$/m)

  // The same Bullship without SMTP neither adds email destinations nor lets rules use one.
  await assert.rejects(alerts.addDestination({ kind: 'email', target: 'a@example.com' }), /BULLSHIP_SMTP_URL/)
  await assert.rejects(
    alerts.create(
      't',
      {
        name: 'Mail me',
        metric: 'waiting',
        scope: { kind: 'all' },
        op: 'above',
        threshold: 1,
        windowMs: 0,
        destinations: [dest.id],
        repeatMs: 0,
      },
      'tester'
    ),
    /BULLSHIP_SMTP_URL/
  )
  await withMail.removeDestination(dest.id)
})

test('a notice owed to a destination taken off the rule is not sent to it', async (t) => {
  let failing = true
  const got: string[] = []
  const hooks = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/a' && failing) return res.writeHead(500).end()
      got.push(req.url!)
      res.end('ok')
    })
  })
  await new Promise<void>((resolve) => hooks.listen(0, '127.0.0.1', resolve))
  t.after(() => hooks.close())
  const at = `http://127.0.0.1:${(hooks.address() as AddressInfo).port}`
  const a = await alerts.addDestination({ kind: 'webhook', target: `${at}/a`, label: 'A' })
  const b = await alerts.addDestination({ kind: 'webhook', target: `${at}/b`, label: 'B' })
  await redis.hset(`${prefix}:o.x:meta`, 'opts.maxLenEvents', '10000')
  await redis.rpush(`${prefix}:o.x:wait`, '1')
  const input = {
    name: 'Backlog',
    metric: 'waiting' as const,
    scope: { kind: 'queue' as const, queue: 'o.x' },
    op: 'above' as const,
    threshold: 0,
    windowMs: 0,
    destinations: [a.id, b.id],
    repeatMs: 0,
  }
  const rule = await alerts.create('t', input, 'tester')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60 * 60_000 })
  await alerts.tick()
  assert.deepEqual(got, ['/b'])

  // A is taken off the rule (same condition, so it keeps firing), then starts answering.
  await alerts.update('t', rule.id, { ...input, destinations: [b.id] })
  failing = false
  t.mock.timers.setTime(Date.now() + 31_000)
  await alerts.tick()
  assert.deepEqual(got, ['/b'])
  t.mock.timers.reset()
  await alerts.remove('t', rule.id)
})

test('a quiet queue is not read again until it has an event, and its rule fires at the next check after one', async () => {
  const own = `${prefix}w`
  const ownPool = new RedisPool([{ id: 'w', name: 'Quiet', url, prefix: own }])
  const asked: string[][] = []
  const service = new (class extends QueueService {
    override alertReadings(...args: Parameters<QueueService['alertReadings']>) {
      asked.push(args[2])
      return super.alertReadings(...args)
    }
  })(ownPool)
  const own2 = await AlertService.open(ownPool, service, { dataDir: join(dataDir, 'quiet') })
  const base = `${own}:q:`
  await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
  await redis.xadd(`${base}events`, '*', 'event', 'added', 'jobId', 'j1')
  await redis.hset(`${base}j1`, 'timestamp', String(Date.now()))
  await redis.lpush(`${base}wait`, 'j1')
  const hook = await own2.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
    secret: SECRET,
  })
  const rule = (metric: 'waiting' | 'failed') =>
    own2.create(
      'w',
      {
        name: `Quiet ${metric}`,
        metric,
        scope: { kind: 'all' },
        op: 'above',
        threshold: 2,
        windowMs: metric === 'failed' ? 5 * 60_000 : 0,
        destinations: [hook.id],
        repeatMs: 0,
      },
      'tester'
    )
  const waiting = await rule('waiting')
  const failed = await rule('failed')
  const value = async (id: string) => (await own2.list('w')).rules.find((r) => r.id === id)!.value
  try {
    await own2.tick()
    await own2.tick()
    assert.equal(asked.length, 4)
    // The stream hasn't moved since the last two checks: nothing is read, and the values stay.
    await own2.tick()
    await own2.tick()
    assert.equal(asked.length, 4)
    assert.equal(await value(waiting.id), 1)
    assert.equal(await value(failed.id), 0)

    // Two more jobs and three failures, with their events: both fire at the next check.
    for (const id of ['j2', 'j3']) {
      await redis.hset(`${base}${id}`, 'timestamp', String(Date.now()))
      await redis.lpush(`${base}wait`, id)
    }
    for (let i = 0; i < 3; i++) await redis.zadd(`${base}failed`, Date.now(), `f${i}`)
    await redis.xadd(`${base}events`, '*', 'event', 'failed', 'jobId', 'f2')
    const before = received.length
    await own2.tick()
    assert.equal(asked.length, 6)
    assert.equal(await value(waiting.id), 3)
    assert.equal(await value(failed.id), 3)
    const sent = received.slice(before).filter((b) => b.event === 'alert.fired')
    assert.deepEqual(sent.map((b) => b.rule).sort(), ['Quiet failed', 'Quiet waiting'])
  } finally {
    own2.stop()
    const keys = await redis.keys(`${own}:*`)
    if (keys.length) await redis.del(...keys)
    await ownPool.close()
  }
})

/**
 * A TCP proxy to the test Redis on a fixed port, on its own connection, that can stop (connections
 * refused, as when Redis is down) and hang (connections accepted and requests never answered, as
 * when Redis is blocked or packets are dropped).
 */
async function flakyRedis(id: string) {
  const upstream = new URL(url)
  const socks = new Set<Socket>()
  let hung = false
  const held: Array<() => void> = []
  const server = createNetServer((client) => {
    const up = connect(Number(upstream.port || 6379), upstream.hostname)
    for (const s of [client, up]) {
      socks.add(s)
      s.on('error', () => {})
      s.on('close', () => {
        socks.delete(s)
        client.destroy()
        up.destroy()
      })
    }
    // While hung, what either side sends is held, as a Redis blocked by a script holds it.
    const relay = (to: Socket) => (d: Buffer) => (hung ? held.push(() => to.write(d)) : to.write(d))
    client.on('data', relay(up))
    up.on('data', relay(client))
  })
  const listen = (port = 0) => new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  await listen()
  const port = (server.address() as AddressInfo).port
  const to = new URL(url)
  to.host = `127.0.0.1:${port}`
  const own = `${prefix}${id}`
  const ownPool = new RedisPool([{ id, name: id, url: to.toString(), prefix: own }])
  const cut = () => {
    for (const s of socks) s.destroy()
  }
  return {
    pool: ownPool,
    own,
    hang: () => (hung = true),
    resume() {
      hung = false
      for (const write of held.splice(0)) write()
    },
    stop: () => new Promise<void>((resolve) => (server.close(() => resolve()), cut())),
    start: () => listen(port),
    async close() {
      hung = false
      cut()
      server.close()
      const keys = await redis.keys(`${own}:*`)
      if (keys.length) await redis.del(...keys)
      await ownPool.close()
    },
  }
}

const until = async (what: () => boolean | Promise<boolean>, ms: number) => {
  for (const end = Date.now() + ms; !(await what());) {
    if (Date.now() > end) return false
    await new Promise((r) => setTimeout(r, 100))
  }
  return true
}

test('a firing rule neither resolves nor fires again while its Redis is down', async (t) => {
  const r = await flakyRedis('down')
  t.after(() => r.close())
  const own2 = await AlertService.open(r.pool, new QueueService(r.pool), { dataDir: join(dataDir, 'down') })
  await redis.hset(`${r.own}:q:meta`, 'opts.maxLenEvents', '10000')
  await redis.rpush(`${r.own}:q:wait`, '1', '2', '3')
  const hook = await own2.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
    secret: SECRET,
  })
  const rule = await own2.create(
    'down',
    {
      name: 'Backlog while down',
      metric: 'waiting',
      scope: { kind: 'queue', queue: 'q' },
      op: 'above',
      threshold: 2,
      windowMs: 0,
      destinations: [hook.id],
      repeatMs: 0,
    },
    'tester'
  )
  const notices = () => received.filter((b) => b.rule === 'Backlog while down').map((b) => [b.event, b.value])
  const view = async () => (await own2.list('down')).rules.find((x) => x.id === rule.id)!
  await own2.tick()
  assert.deepEqual(notices(), [['alert.fired', 3]])

  // Redis goes away: the client reconnects, and every command it is given fails at once.
  await r.stop()
  await own2.tick()
  const during = await view()
  assert.equal(during.status, 'firing')
  assert.equal(during.value, undefined)
  assert.ok(during.problem)
  assert.deepEqual(notices(), [['alert.fired', 3]])

  // Back: still the same incident, nothing new is sent.
  await r.start()
  assert.ok(await until(() => r.pool.get('down').then((c) => c.status === 'ready'), 10_000))
  await own2.tick()
  assert.deepEqual([(await view()).status, (await view()).value], ['firing', 3])
  assert.deepEqual(notices(), [['alert.fired', 3]])
  assert.deepEqual(
    (await own2.detail('down', rule.id)).events.map((e) => e.kind),
    ['fired']
  )
})

test('"Redis unreachable" fires within seconds when Redis hangs, though other rules wait on it', async (t) => {
  const r = await flakyRedis('hang')
  t.after(() => r.close())
  const own2 = await AlertService.open(r.pool, new QueueService(r.pool), { dataDir: join(dataDir, 'hang') })
  await redis.hset(`${r.own}:q:meta`, 'opts.maxLenEvents', '10000')
  const hook = await own2.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
    secret: SECRET,
  })
  const input = (name: string, metric: 'waiting' | 'failed' | 'down') => ({
    name,
    metric,
    scope: metric === 'down' ? { kind: 'connection' as const } : { kind: 'queue' as const, queue: 'q' },
    op: 'above' as const,
    threshold: 100,
    windowMs: metric === 'failed' ? 5 * 60_000 : 0,
    destinations: [hook.id],
    repeatMs: 0,
  })
  // Checked in the order they were made: two rules whose reads hang come before it.
  await own2.create('hang', input('Hung backlog', 'waiting'), 'tester')
  await own2.create('hang', input('Hung failures', 'failed'), 'tester')
  await own2.create('hang', input('Hung Redis', 'down'), 'tester')
  await own2.tick()

  r.hang()
  const started = Date.now()
  const ticking = own2.tick()
  // The PING gives up after 5 s; the other rules' reads wait for the 30 s command timeout.
  const fired = await until(() => received.some((b) => b.rule === 'Hung Redis' && b.event === 'alert.fired'), 9_000)
  const ms = Date.now() - started
  // Let the hung reads fail now rather than at their timeout.
  await r.stop()
  await ticking
  assert.ok(fired, `"Redis unreachable" did not fire within 9 s of Redis hanging`)
  assert.ok(ms < 9_000)
})

test('a destination that hangs holds up neither its own rule nor the others on the connection', async (t) => {
  const r = await flakyRedis('slow')
  const hanging: Array<() => void> = []
  const slow = createServer((req) => {
    req.resume()
    hanging.push(() => req.socket.destroy())
  })
  await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    slow.closeAllConnections()
    slow.close()
    await r.close()
  })
  const own2 = await AlertService.open(r.pool, new QueueService(r.pool), { dataDir: join(dataDir, 'slow') })
  for (const q of ['m.1', 'm.2', 'm.3', 'other']) {
    await redis.hset(`${r.own}:${q}:meta`, 'opts.maxLenEvents', '10000')
    await redis.rpush(`${r.own}:${q}:wait`, '1')
  }
  const slowHook = await own2.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(slow.address() as AddressInfo).port}/`,
  })
  const hook = await own2.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
    secret: SECRET,
  })
  const input = (name: string, scope: AlertScope, dest: string) => ({
    name,
    metric: 'waiting' as const,
    scope,
    op: 'above' as const,
    threshold: 0,
    windowMs: 0,
    destinations: [dest],
    repeatMs: 0,
  })
  const many = await own2.create(
    'slow',
    input('Into the void', { kind: 'match', pattern: 'm.*' }, slowHook.id),
    'tester'
  )
  const first = own2.tick()
  // Its first notice is stuck; the rest of its notices queue behind it, for up to 10 s each.
  assert.ok(await until(() => hanging.length === 1, 5_000))

  const other = await own2.create('slow', input('Other backlog', { kind: 'queue', queue: 'other' }, hook.id), 'tester')
  const second = own2.tick()
  // The next check runs at once: the other rule fires, and the stuck rule's reading is current.
  assert.ok(await until(() => received.some((b) => b.rule === 'Other backlog'), 3_000))
  const views = (await own2.list('slow')).rules
  assert.equal(views.find((v) => v.id === other.id)!.status, 'firing')
  const stuck = views.find((v) => v.id === many.id)!
  assert.deepEqual([stuck.status, stuck.value], ['firing', 1])
  assert.equal(hanging.length, 1)

  // The destination drops the requests: those notices are owed, and recorded with the error.
  for (let i = 0; i < 3; i++) {
    assert.ok(await until(() => hanging.length > i, 5_000))
    hanging[i]()
  }
  await Promise.all([first, second])
  // Newest first: the notices went out one after another.
  const events = (await own2.detail('slow', many.id)).events
  assert.deepEqual(
    events.map((e) => [e.kind, e.target, e.failed.length]),
    [
      ['fired', 'm.3', 1],
      ['fired', 'm.2', 1],
      ['fired', 'm.1', 1],
    ]
  )
})

test('"Failed jobs" counts failures that removeOnFail or a trimmed event stream dropped', async (t) => {
  const own = `${prefix}rof`
  const ownPool = new RedisPool([{ id: 'rof', name: 'Rof', url, prefix: own }])
  const connection = new Redis(url, { maxRetriesPerRequest: null })
  // BullMQ keeps none of these failed jobs. The second queue's worker records metrics, and its
  // event stream is trimmed below.
  const queues = [
    { name: 'none-kept', worker: {} },
    { name: 'short-stream', worker: { metrics: { maxDataPoints: 60 } } },
  ]
  const workers = queues.map(
    (q) =>
      new Worker(
        q.name,
        async () => {
          throw new Error('boom')
        },
        { connection, prefix: own, ...q.worker }
      )
  )
  t.after(async () => {
    for (const w of workers) await w.close()
    connection.disconnect()
    const keys = await redis.keys(`${own}:*`)
    if (keys.length) await redis.del(...keys)
    await ownPool.close()
  })
  for (const q of queues) {
    const queue = new Queue(q.name, { connection, prefix: own, defaultJobOptions: { removeOnFail: true } })
    await queue.addBulk(Array.from({ length: 25 }, (_, i) => ({ name: 'job', data: { i } })))
    await queue.close()
  }
  const service = new QueueService(ownPool)
  const read = async () =>
    (await service.alertReadings('rof', 'failed', ['none-kept', 'short-stream'], 5 * 60_000)).values
  assert.ok(
    await until(async () => [...(await read()).values()].every((v) => v === 25), 10_000),
    JSON.stringify([...(await read())])
  )
  assert.equal(await redis.zcard(`${own}:none-kept:failed`), 0)

  // The stream loses its events (a short streams.events.maxLen on a busy queue): metrics still count.
  await redis.xtrim(`${own}:short-stream:events`, 'MAXLEN', 0)
  assert.deepEqual(
    [...(await read())],
    [
      ['none-kept', 25],
      ['short-stream', 25],
    ]
  )
})

test('a rule on a queue that does not exist says so, and neither reads 0 nor fires', async () => {
  const before = received.length
  const hook = await alerts.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
    secret: SECRET,
  })
  const rule = await alerts.create(
    't',
    {
      name: 'No workers on a typo',
      metric: 'workers',
      scope: { kind: 'queue', queue: 'no-such-queue' },
      op: 'equals',
      threshold: 0,
      windowMs: 0,
      destinations: [hook.id],
      repeatMs: 0,
    },
    'tester'
  )
  await alerts.tick()
  const view = (await alerts.list('t')).rules.find((r) => r.id === rule.id)!
  assert.deepEqual(
    [view.status, view.value, view.problem],
    ['ok', undefined, 'There is no queue named no-such-queue on this connection']
  )
  assert.equal(received.slice(before).filter((b) => b.rule === 'No workers on a typo').length, 0)
  await alerts.remove('t', rule.id)
})

test('a Redis that hangs is refused at once after 5 s, and used again once it answers', async (t) => {
  const r = await flakyRedis('pool')
  t.after(() => r.close())
  const client = await r.pool.get('pool')
  await client.ping()
  r.hang()
  // A read that hangs, then a request while it waits: that request sends a PING behind it.
  const stuck = client.get('k').catch((error: Error) => error)
  await r.pool.get('pool')
  await new Promise((resolve) => setTimeout(resolve, 5_200))
  const started = Date.now()
  await assert.rejects(
    r.pool.get('pool'),
    (e: Error) => e.name === 'RedisUnavailableError' && /not answering/.test(e.message)
  )
  assert.ok(Date.now() - started < 100)

  // Redis answers again: the waiting PING gets its reply, and the connection is used again.
  r.resume()
  assert.ok(
    await until(
      () =>
        r.pool.get('pool').then(
          () => true,
          () => false
        ),
      3_000
    )
  )
  assert.equal(await (await r.pool.get('pool')).get('k'), null)
  assert.equal(await stuck, null)
})

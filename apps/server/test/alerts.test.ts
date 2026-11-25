// Alert rules against a real Redis (REDIS_URL): readings, firing per queue, repeat reminders and
// resolving, with notifications delivered to a local HTTP endpoint standing in for a webhook.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Redis } from 'ioredis'
import { replay, type AlertSeries, type WebhookBody } from '@bullship/shared'
import { AlertService } from '../src/alerts.ts'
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
  const hook = alerts.addDestination({
    kind: 'webhook',
    target: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
    secret: SECRET,
  })
  const rule = alerts.create(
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
  let view = alerts.list('t').rules.find((r) => r.id === rule.id)!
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
  view = alerts.list('t').rules.find((r) => r.id === rule.id)!
  assert.equal(view.status, 'ok')
  assert.equal(received.length, 3)
  assert.equal(received[2].event, 'alert.resolved')
  const events = alerts.detail('t', rule.id).events.map((e) => e.kind)
  assert.deepEqual(events, ['resolved', 'fired'])
  t.mock.timers.reset()
})

test('replaying a series counts rising crossings, not readings above the threshold', () => {
  const s: AlertSeries = { start: 0, hi: [0, 60, 70, 10, null, 80, 0], lo: [] }
  assert.deepEqual(replay(s, 'above', 50), { times: 2, last: 5 * 15 * 60_000 })
  assert.deepEqual(replay(s, 'above', 100), { times: 0, last: undefined })
})

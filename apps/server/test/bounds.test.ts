// How much Redis work one request may do: every read and bulk route, called through the real API
// on a queue of 11,000 jobs in each state (REDIS_URL, default redis://localhost:6379), while every
// command Bullship's client sends is counted. A read that did work per job would send thousands of
// commands here; one that read a whole state or a big reply at once is caught by the command and
// reply checks. SCANs, which find queues 1,000 keys at a time, are counted apart: their number
// follows the size of the whole Redis, which other test files share.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import { AlertService } from '../src/alerts.ts'
import { createApi } from '../src/app.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { createAuth } from '../src/auth.ts'
import { ConnectionStore } from '../src/connections.ts'
import { LIMITS, QueueService } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bsbound${process.pid}`
const redis = new Redis(url, { maxRetriesPerRequest: null })
const dataDir = mkdtempSync(join(tmpdir(), 'bullship-bounds-'))
const conns = [{ id: 't', name: 'Test', url, prefix }]
const pool = new RedisPool(conns)
const service = new QueueService(pool)
const app = new Hono().route(
  '/api',
  createApi(
    pool,
    service,
    await ConnectionStore.open(conns, pool, { dataDir, editable: false }),
    await createAuth({ enabled: false, dataDir }),
    await AlertService.open(pool, service, { dataDir }),
    new ConnectionMonitor(pool, service),
    { dataDir }
  )
)

after(async () => {
  let cursor = '0'
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 1000)
    cursor = next
    if (keys.length) await redis.del(...keys)
  } while (cursor !== '0')
  await pool.close()
  await redis.quit()
  rmSync(dataDir, { recursive: true, force: true })
})

const PER_STATE = 11_000

/** Writes jobs the way BullMQ stores them: `n` each failed, completed, waiting and delayed. */
async function seed(queue: string, n: number, states = ['failed', 'completed', 'wait', 'delayed']) {
  const base = `${prefix}:${queue}:`
  const t = Date.now() - 3_600_000
  await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
  for (let i = 0; i < n; i += 1000) {
    const p = redis.pipeline()
    for (let j = i; j < Math.min(n, i + 1000); j++) {
      const at = t + j
      const job = { name: `job${j % 5}`, data: `{"user":"u${j}@example.com"}`, opts: '{"attempts":3}', timestamp: at }
      const done = { ...job, atm: 1, processedOn: at, finishedOn: at + 5 }
      if (states.includes('failed')) {
        p.hset(`${base}f${j}`, { ...done, failedReason: `Error: boom ${j % 3}`, stacktrace: '[]' })
        p.zadd(`${base}failed`, at + 5, `f${j}`)
      }
      if (states.includes('completed')) {
        p.hset(`${base}c${j}`, { ...done, returnvalue: '1' })
        p.zadd(`${base}completed`, at + 5, `c${j}`)
      }
      if (states.includes('wait')) {
        p.hset(`${base}w${j}`, job)
        p.lpush(`${base}wait`, `w${j}`)
      }
      if (states.includes('delayed')) {
        p.hset(`${base}d${j}`, { ...job, delay: 3_600_000 })
        p.zadd(`${base}delayed`, (at + 7_200_000) * 0x1000 + (j % 0x1000), `d${j}`)
      }
    }
    await p.exec()
  }
}

// Every command the shared client sends, with the size of its reply.
interface Sent {
  name: string
  args: string[]
  reply: number
}
let sent: Sent[] = []
const size = (r: unknown): number =>
  r == null
    ? 0
    : Buffer.isBuffer(r) || typeof r === 'string'
      ? r.length
      : Array.isArray(r)
        ? r.reduce((s: number, x) => s + size(x), 0)
        : 8
before(async () => {
  await seed('big', PER_STATE)
  // Workers bound neither log lines nor progress: 20 lines of 1 MB, and a progress of 2 MB.
  const huge = 'x'.repeat(1024 * 1024)
  await redis.rpush(`${prefix}:big:f1:logs`, ...Array<string>(20).fill(huge))
  await redis.hset(`${prefix}:big:f1`, 'progress', JSON.stringify({ huge: huge + huge }))
  const client = await pool.get('t')
  const send = client.sendCommand.bind(client)
  client.sendCommand = ((cmd: any, stream?: any) => {
    const entry: Sent = { name: String(cmd.name).toLowerCase(), args: (cmd.args ?? []).map(String), reply: 0 }
    sent.push(entry)
    cmd.promise?.then(
      (r: unknown) => (entry.reply = size(r)),
      () => {}
    )
    return send(cmd, stream)
  }) as typeof client.sendCommand
})

async function measure(method: string, path: string, body?: unknown) {
  service.forgetQueues('t')
  sent = []
  const res = await app.request(`http://bullship.test/api/c/t${path}`, {
    method,
    headers: { origin: 'http://bullship.test', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  // Replies settle just after the response; let the last ones count.
  await new Promise((r) => setTimeout(r, 20))
  const scans = sent.filter((s) => s.name === 'scan')
  return {
    status: res.status,
    body: JSON.parse(text) as any,
    commands: sent.length - scans.length,
    biggestReply: Math.max(0, ...sent.map((s) => s.reply)),
    sent: [...sent],
  }
}

/** Commands that read a whole key or keyspace, whatever its size. */
function unbounded(s: Sent): string | undefined {
  if (s.name === 'keys' || s.name === 'smembers' || s.name === 'hkeys' || s.name === 'hvals') return s.name
  if (/^(l|z)range$|^zrevrange$/.test(s.name) && Number(s.args[1]) - Number(s.args[0]) >= LIMITS.maxBulk * 20)
    return `${s.name} ${s.args.slice(0, 3).join(' ')}`
  if (/^(l|z)range$|^zrevrange$/.test(s.name) && s.args[2] === '-1' && s.args[1] === '0')
    return `${s.name} ${s.args.slice(0, 3).join(' ')}`
  if (s.name === 'scan') {
    const i = s.args.findIndex((a) => a.toUpperCase() === 'COUNT')
    if (i < 0 || Number(s.args[i + 1]) > 1000) return `scan ${s.args.join(' ')}`
  }
  return undefined
}

// A read that does work per job sends thousands of commands on this queue. Most routes send a
// handful; the exceptions are bounded by a limit of their own.
const FEW = 50
const scripts = (jobs: number) => FEW + Math.ceil(jobs / LIMITS.filterScan)
const READS: Array<[string, number]> = [
  ['/queues', FEW * 2],
  ['/queues/big', FEW],
  ['/queues/big/jobs?state=failed', FEW],
  ['/queues/big/jobs?state=failed&pageSize=100000', FEW],
  ['/queues/big/jobs?tab=failed', FEW],
  ['/queues/big/jobs?tab=all', FEW],
  ['/queues/big/jobs?tab=waiting', FEW],
  ['/queues/big/jobs?tab=delayed', FEW],
  ['/queues/big/jobs?tab=completed&sort=finished&dir=asc', FEW],
  ['/queues/big/jobs?tab=failed&pageSize=100000', FEW],
  // Filters read every job in the tab, one script per LIMITS.filterScan jobs.
  ['/queues/big/jobs?tab=failed&name=job1', scripts(PER_STATE)],
  ['/queues/big/jobs?tab=failed&data=u7', scripts(PER_STATE)],
  ['/queues/big/jobs?tab=all&name=job1', scripts(4 * PER_STATE)],
  ['/queues/big/job-names?tab=all', FEW],
  ['/queues/big/jobs-by-id?id=f1&id=w1&id=gone', FEW],
  ['/queues/big/errors', FEW],
  ['/queues/big/error-groups', FEW],
  // One HMGET per completed job it reads, at most LIMITS.runTimeScan.
  ['/queues/big/run-times', LIMITS.runTimeScan + FEW],
  ['/queues/big/workers', FEW],
  ['/queues/big/schedulers', FEW],
  ['/queues/big/settings', FEW],
  ['/queues/big/jobs/f1', FEW],
  ['/queues/big/jobs/f1/logs?pageSize=100000', FEW],
  ['/queues/big/history', FEW],
  ['/run-times', LIMITS.runTimeQueues * LIMITS.runTimeEach + FEW],
  ['/schedulers', FEW * 2],
  ['/queue-names', FEW * 2],
  ['/flows', FEW * 2],
  ['/alerts/preview?metric=failed&op=above&scope=all', FEW * 2],
]

test('every read sends a bounded number of commands and gets bounded replies, however big the queue', async () => {
  const wrong: string[] = []
  for (const [path, budget] of READS) {
    const m = await measure('GET', path)
    // A route that is off here (history, traces) answers 404 before reading Redis.
    if (m.status !== 200 && m.status !== 404) wrong.push(`${path}: answered ${m.status} ${JSON.stringify(m.body)}`)
    if (m.commands > budget) wrong.push(`${path}: ${m.commands} commands, over ${budget}`)
    // A job's page holds up to five fields at the field cap: data, opts, returnvalue, failedReason, progress.
    const replyCap = path.endsWith('/jobs/f1') ? 5 * LIMITS.maxFieldBytes + 64 * 1024 : 256 * 1024
    if (m.biggestReply > replyCap) wrong.push(`${path}: a ${m.biggestReply}-byte reply`)
    for (const s of m.sent) {
      const why = unbounded(s)
      if (why) wrong.push(`${path}: sent ${why}`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('a page asked for with a huge pageSize still holds at most the most a page may', async () => {
  for (const path of ['/queues/big/jobs?state=failed&pageSize=100000', '/queues/big/jobs?tab=failed&pageSize=100000']) {
    const { body } = await measure('GET', path)
    assert.ok(body.jobs.length <= LIMITS.maxPageSize, `${path}: ${body.jobs.length} jobs`)
  }
})

test('bulk actions on chosen or matching jobs act on at most LIMITS.maxBulk jobs a call', async () => {
  const failed = () => redis.zcard(`${prefix}:big:failed`)
  const ids = Array.from({ length: LIMITS.maxBulk * 5 }, (_, i) => `f${i}`)
  let before = await failed()
  const byIds = await measure('POST', '/queues/big/jobs-bulk/retry', { ids })
  assert.equal(byIds.body.done + byIds.body.skipped.length, LIMITS.maxBulk)
  assert.equal(before - (await failed()), LIMITS.maxBulk)
  assert.ok(byIds.commands <= LIMITS.maxBulk * 4, `${byIds.commands} commands`)

  before = await failed()
  const byFilter = await measure('POST', '/queues/big/jobs-bulk/retry', { tab: 'failed', filter: { name: 'job2' } })
  assert.ok(byFilter.body.done + byFilter.body.skipped.length <= LIMITS.maxBulk)
  assert.ok(before - (await failed()) <= LIMITS.maxBulk)
  assert.ok(byFilter.commands <= LIMITS.maxBulk * 4 + scripts(PER_STATE), `${byFilter.commands} commands`)

  const completed = await redis.zcard(`${prefix}:big:completed`)
  const clean = await measure('POST', '/queues/big/bulk/clean?state=completed', {})
  assert.equal(clean.body.removed, LIMITS.maxBulk)
  assert.equal(completed - (await redis.zcard(`${prefix}:big:completed`)), LIMITS.maxBulk)
})

// The docs and the MCP tool retry_failed_jobs promise up to 1,000 a call. BullMQ's Queue.retryJobs
// and promoteJobs run their script again until the state is empty, so the route must not use them.
test('retrying all failed jobs or promoting all delayed ones moves at most LIMITS.maxBulk a call', async () => {
  await seed('many', LIMITS.maxBulk * 3, ['failed', 'delayed'])
  const wait = () => redis.llen(`${prefix}:many:wait`)
  await measure('POST', '/queues/many/bulk/retry?state=failed', {})
  assert.equal(await wait(), LIMITS.maxBulk, 'retried')
  await measure('POST', '/queues/many/bulk/promote', {})
  assert.equal(await wait(), LIMITS.maxBulk * 2, 'promoted')
})

// Retry all (body { all: true }) moves every failed job, one LIMITS.maxBulk script at a time, and
// stops within LIMITS.retryAllMs; the app calls again with the `before` it was given until none
// are left. A job that fails after the first call is left alone, so a job that keeps failing
// isn't retried in a loop.
test('retrying all failed jobs moves them in steps of at most LIMITS.maxBulk, across calls', async () => {
  const n = LIMITS.maxBulk * 4 + 7
  await seed('every', n, ['failed'])
  await redis.hset(`${prefix}:every:later`, { name: 'x', data: '{}', opts: '{}', timestamp: Date.now() })
  await redis.zadd(`${prefix}:every:failed`, Date.now() + 60_000, 'later')
  const wait = () => redis.llen(`${prefix}:every:wait`)
  const budget = LIMITS.retryAllMs
  // One step a call, so the test sees the calls the app makes on a queue too big for one.
  LIMITS.retryAllMs = 0
  try {
    const first = await measure('POST', '/queues/every/bulk/retry?state=failed', { all: true })
    assert.deepEqual([first.body.moved, first.body.remaining], [LIMITS.maxBulk, n - LIMITS.maxBulk])
    let { before, remaining } = first.body
    let calls = 1
    while (remaining > 0) {
      const next = await measure('POST', '/queues/every/bulk/retry?state=failed', { all: true, before })
      assert.equal(next.body.before, before)
      assert.ok(next.body.moved > 0 && next.body.moved <= LIMITS.maxBulk, `${next.body.moved} moved`)
      ;({ remaining } = next.body)
      calls++
    }
    assert.equal(calls, 5)
  } finally {
    LIMITS.retryAllMs = budget
  }
  assert.equal(await wait(), n)
  assert.equal(await redis.zcard(`${prefix}:every:failed`), 1, 'the job that failed later is still failed')

  // Within the time budget, one call moves them all, each script moving at most LIMITS.maxBulk.
  await seed('every2', n, ['failed'])
  const all = await measure('POST', '/queues/every2/bulk/retry?state=failed', { all: true })
  assert.deepEqual([all.body.moved, all.body.remaining], [n, 0])
  const steps = all.sent.filter((s) => s.name === 'evalsha' || s.name === 'eval')
  assert.equal(steps.length, Math.ceil(n / LIMITS.maxBulk))
  for (const s of steps) assert.ok(Number(s.args[10]) <= LIMITS.maxBulk, `a step of ${s.args[10]}`)

  // Without all, a call still moves at most LIMITS.maxBulk, and says how many are left.
  await seed('one', LIMITS.maxBulk * 2, ['failed'])
  const one = await measure('POST', '/queues/one/bulk/retry?state=failed', {})
  assert.deepEqual([one.body.moved, one.body.remaining], [LIMITS.maxBulk, LIMITS.maxBulk])
})

// Recommendations against a real Redis (REDIS_URL, default redis://localhost:6379). Errors, retries,
// schedulers and memory come from real BullMQ queues and workers. Rules that need 30 minutes to a
// day of history get it the way the history tests do: jobs written as BullMQ stores them, and the
// sampler run at chosen times. Each rule is also checked on a look-alike queue where it must stay silent.
// With BULLSHIP_TEST_STORE=postgres, history, dismissals and checks are kept in the PostgreSQL
// database BULLSHIP_TEST_DATABASE_URL (in schemas of this test's own, dropped first) instead of SQLite.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Queue, UnrecoverableError, Worker, type Processor } from 'bullmq'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import type { Recommendation, RecommendationsResponse } from '@bullship/shared'
import { AlertService } from '../src/alerts.ts'
import { createApi } from '../src/app.ts'
import { AuditLog } from '../src/audit.ts'
import { createAuth, type Auth } from '../src/auth.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { ConnectionStore } from '../src/connections.ts'
import { openPostgres, openSqlite, type Db } from '../src/db.ts'
import { HistoryService } from '../src/history.ts'
import { QueueService } from '../src/queues.ts'
import { Recommendations } from '../src/recommendations.ts'
import { RedisPool } from '../src/redis-pool.ts'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bsrecs${process.pid}`
const redis = new Redis(url, { maxRetriesPerRequest: null })
const conns = [{ id: 't', name: 'Test', url, prefix }]
const pool = new RedisPool(conns)
const dirs: string[] = []
const closers: Array<() => Promise<unknown>> = []
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), 'bullship-recs-'))
  dirs.push(d)
  return d
}
const pgUrl = process.env.BULLSHIP_TEST_STORE === 'postgres' ? process.env.BULLSHIP_TEST_DATABASE_URL : undefined
if (process.env.BULLSHIP_TEST_STORE === 'postgres' && !pgUrl)
  throw new Error('BULLSHIP_TEST_STORE=postgres needs BULLSHIP_TEST_DATABASE_URL')
const dbs: Db[] = []
let schemas = 0
/** Where a store keeps its data: a new data directory, and with Postgres a new schema too. */
async function store(): Promise<{ dataDir: string; db?: Db }> {
  if (!pgUrl) return { dataDir: dir() }
  const schema = `bullship_recs_${++schemas}`
  const reset = await openPostgres(pgUrl, 'public')
  await reset.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  await reset.close()
  const db = await openPostgres(pgUrl, schema)
  dbs.push(db)
  return { dataDir: dir(), db }
}

after(async () => {
  for (const close of closers) await close()
  const keys = await redis.keys(`${prefix}:*`)
  for (let i = 0; i < keys.length; i += 5_000) await redis.del(...keys.slice(i, i + 5_000))
  await pool.close()
  await redis.quit()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  for (const db of dbs) await db.close()
})

const MIN = 60_000
const byRule = (r: RecommendationsResponse, rule: string, queue?: string | null) =>
  r.recommendations.filter((x) => x.rule === rule && (queue === undefined || x.queue === queue))
const one = (r: RecommendationsResponse, rule: string, queue: string | null): Recommendation => {
  const found = byRule(r, rule, queue)
  assert.equal(
    found.length,
    1,
    `expected one ${rule} for ${queue}, got ${JSON.stringify(r.recommendations.map((x) => [x.rule, x.queue]))}`
  )
  return found[0]
}
const silent = (r: RecommendationsResponse, queue: string) =>
  assert.deepEqual(
    r.recommendations.filter((x) => x.queue === queue).map((x) => x.rule),
    [],
    `${queue} should have no recommendation`
  )

let nextId = 0
/** A finished job written as BullMQ stores it. */
function finished(
  p: ReturnType<Redis['pipeline']>,
  queue: string,
  o: { finishedOn: number; ran: number; waited: number; state?: 'completed' | 'failed'; data?: string; opts?: object }
) {
  const base = `${prefix}:${queue}:`
  const id = String(++nextId)
  const processedOn = o.finishedOn - o.ran
  p.hset(`${base}${id}`, {
    name: 'job',
    data: o.data ?? '{}',
    timestamp: String(processedOn - o.waited),
    processedOn: String(processedOn),
    finishedOn: String(o.finishedOn),
    delay: '0',
    opts: JSON.stringify(o.opts ?? { attempts: 1 }),
    atm: '1',
  })
  p.zadd(`${base}${o.state ?? 'completed'}`, o.finishedOn, id)
}

/** The list of jobs in `state` set to `n` placeholder ids. */
function setList(p: ReturnType<Redis['pipeline']>, queue: string, state: 'active' | 'wait', n: number) {
  const key = `${prefix}:${queue}:${state}`
  p.del(key)
  if (n) p.rpush(key, ...Array.from({ length: n }, (_, i) => `${state}-${i}`))
}

test('wait, concurrency and stall rules fire on saturated, throttled and stalling queues, and stay silent on look-alikes', async () => {
  const service = new QueueService(pool)
  const history = await HistoryService.open(service, await store())
  // CLIENT LIST ages can't be made up in a test: workers here are stood in for, as connected for an hour.
  const workers = new Map<string, Array<{ age: number }>>()
  service.workers = (async (_: string, q: string) =>
    (workers.get(q) ?? []).map((w) => ({ name: '', addr: '', idle: 0, ...w }))) as QueueService['workers']
  const hour = [{ age: 3_600 }, { age: 3_600 }]
  // Two workers held 10 jobs at once (5 each), each running 30 s, while 50 jobs waited 150 s.
  const saturated = { active: 10, waiting: 50, ran: 30_000, waited: 150_000 }
  const plans: Record<
    string,
    { active: (tick: number) => number; waiting: number; ran: number; waited: number; per?: number }
  > = {
    sat: { ...saturated, active: () => 10 },
    // Jobs wait, but workers drop to 4 at once every other reading: concurrency isn't what holds them.
    spare: { ...saturated, active: (t) => (t % 2 ? 10 : 4) },
    // The global concurrency of 10 is the limit.
    glob: { ...saturated, active: () => 10 },
    // A worker connected 10 minutes ago: the most jobs held says nothing about these workers yet.
    young: { ...saturated, active: () => 10 },
    // At the limit, but jobs wait 3 s: nothing to fix.
    quick: { ...saturated, active: () => 10, waited: 3_000 },
    paused: { ...saturated, active: () => 10 },
    // Long jobs that stall: spread over the window, in one burst, and short jobs that stall.
    heavy: { active: () => 2, waiting: 0, ran: 45_000, waited: 500 },
    burst: { active: () => 2, waiting: 0, ran: 45_000, waited: 500 },
    short: { active: () => 2, waiting: 0, ran: 400, waited: 50 },
    // CPU-bound jobs that lose their lock and never finish, so History has no run times for them.
    stuck: { active: () => 2, waiting: 0, ran: 45_000, waited: 500, per: 0 },
    // heavy's stalls, but its workers reconnected 10 minutes ago: the stalls were the old workers'.
    restarted: { active: () => 2, waiting: 0, ran: 45_000, waited: 500 },
  }
  for (const q of Object.keys(plans)) {
    workers.set(q, q === 'young' ? [{ age: 3_600 }, { age: 600 }] : q === 'restarted' ? [{ age: 600 }] : hour)
    await redis.hset(`${prefix}:${q}:meta`, 'opts.maxLenEvents', '10000')
  }
  await redis.hset(`${prefix}:glob:meta`, 'concurrency', '10')
  await redis.hset(`${prefix}:paused:meta`, 'paused', '1')

  const now = Date.now()
  const start = now - 30 * MIN
  // Stalls: every 4 minutes on heavy, ten in one minute on burst, every 3 minutes on short.
  const stallAt: Record<string, number[]> = {
    heavy: Array.from({ length: 7 }, (_, i) => start + 2 * MIN + i * 4 * MIN),
    stuck: Array.from({ length: 7 }, (_, i) => start + 2 * MIN + i * 4 * MIN),
    restarted: Array.from({ length: 7 }, (_, i) => start + 2 * MIN + i * 4 * MIN),
    burst: Array.from({ length: 10 }, (_, i) => start + 20 * MIN + i * 5_000),
    short: Array.from({ length: 9 }, (_, i) => start + MIN + i * 3 * MIN),
  }
  let tick = 0
  for (let t = start + 15_000; t <= now; t += 15_000, tick++) {
    const p = redis.pipeline()
    for (const [q, plan] of Object.entries(plans)) {
      // Jobs finished since the last reading: 20 a minute with 30 s runs, 4 a minute with 45 s runs.
      const per = plan.per ?? (plan.ran >= 45_000 ? 1 : plan.ran >= 30_000 ? 5 : 10)
      for (let i = 0; i < per; i++)
        finished(p, q, { finishedOn: t - 14_000 + i * (14_000 / per), ran: plan.ran, waited: plan.waited })
      setList(p, q, 'active', plan.active(tick))
      setList(p, q, 'wait', plan.waiting)
      // BullMQ adds an event for each finished job; stalled ones at their times.
      if (stallAt[q]) {
        const ev = `${prefix}:${q}:events`
        let seq = 0
        for (const s of stallAt[q].filter((s) => s > t - 15_000 && s <= t))
          p.xadd(ev, `${s}-${seq++}`, 'event', 'stalled', 'jobId', 'x')
        p.xadd(ev, `${t}-${seq}`, 'event', 'completed', 'jobId', 'y')
      }
    }
    await p.exec()
    await history.tick(t, ['t'])
  }

  const recs = await Recommendations.open(service, new ConnectionMonitor(pool, service), {
    ...(await store()),
    history,
  })
  const r = await recs.list('t', undefined, now)

  const sat = one(r, 'concurrency', 'sat')
  // 20 jobs a minute arrive and run 30 s: 12.5 slots with a quarter spare, 7 per worker over 2 workers.
  assert.equal(sat.change, 'Raise worker concurrency from 5 to 7.')
  assert.deepEqual(
    sat.evidence.map((e) => e.value),
    [sat.evidence[0].value, sat.evidence[1].value, '10']
  )
  assert.match(sat.evidence[0].value, /^2\.\d min$/, 'wait p95 near 150 s')
  assert.match(sat.evidence[2].label, /^2 workers, 5 each,/)
  assert.match(sat.basis, /database connections/)
  assert.match(sat.snippet!, /concurrency: 7/)

  const glob = one(r, 'global-limit', 'glob')
  assert.equal(glob.where, 'settings')
  assert.match(glob.change, /from 10 to 13/)
  assert.equal(byRule(r, 'concurrency', 'glob').length, 0)

  for (const q of ['spare', 'young', 'quick', 'paused']) silent(r, q)

  const heavy = one(r, 'stalls', 'heavy')
  assert.match(heavy.title, /7 stalls/)
  assert.equal(heavy.evidence[1].value, '6', 'stalls in 6 of the 5-minute slots')
  // Jobs run 45 s: twice that, rounded up to 30 s steps.
  assert.match(heavy.snippet!, /lockDuration: 90_000/)
  silent(r, 'burst')
  silent(r, 'short')
  const stuck = one(r, 'stalls', 'stuck')
  assert.deepEqual(
    stuck.evidence.map((e) => [e.value, e.unit, e.label]),
    [
      [stuck.evidence[0].value, 'job-minutes', 'in progress, 0 jobs finished'],
      ['6', 'of 6', 'five-minute slots had a stall'],
      ['7', undefined, 'stalls'],
    ]
  )
  assert.ok(Number(stuck.evidence[0].value) >= 55, 'two jobs held for about 30 minutes')
  assert.match(stuck.change, /Too few of these jobs finished for Bullship to measure/)
  assert.doesNotMatch(stuck.snippet!, /lockDuration: [1-9]\d*_000,? \/\/ 30 s/)
  silent(r, 'restarted')

  // Not enough history yet for schedulers; the rest ran.
  const sched = r.rules.find((x) => x.rule === 'scheduler-bunching')!
  assert.equal(sched.status, 'waiting')
  assert.ok(sched.readyAt! > now)
  assert.equal(r.rules.find((x) => x.rule === 'concurrency')!.status, 'ran')
})

/** Runs `processor` on a real BullMQ worker until `total` jobs have finished. */
async function work(queue: Queue, processor: Processor, total: number, opts: { removeOnComplete?: boolean } = {}) {
  const connection = new Redis(url, { maxRetriesPerRequest: null })
  const worker = new Worker(queue.name, processor, {
    connection,
    prefix,
    concurrency: 20,
    ...(opts.removeOnComplete && { removeOnComplete: { count: 0 } }),
  })
  for (let i = 0; i < 400; i++) {
    const c = await queue.getJobCounts('completed', 'failed')
    if (c.completed + c.failed >= total || (opts.removeOnComplete && c.failed >= total)) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  await worker.close()
  connection.disconnect()
}

const newQueue = (name: string) => {
  const connection = new Redis(url, { maxRetriesPerRequest: null })
  const q = new Queue(name, { connection, prefix })
  closers.push(async () => {
    await q.close()
    connection.disconnect()
  })
  return q
}
const jobs = (n: number, data: (i: number) => object, opts: object = {}) =>
  Array.from({ length: n }, (_, i) => ({ name: 'job', data: data(i), opts: { attempts: 1, ...opts } }))

test('error rules: a service refusing, and errors retries never fix, from real workers', async () => {
  // 28 of 40 failures are a 429; the other 12 are a validation error; 20 more jobs pass.
  const rate = newQueue('rate429')
  await rate.addBulk(jobs(60, (i) => ({ i })))
  await work(
    rate,
    async (job) => {
      const i = job.data.i as number
      if (i < 28) throw new Error('Request failed with status code 429: Too Many Requests')
      if (i < 40) throw new Error('Validation failed: missing amount')
    },
    60
  )
  // 10 of 40 failures are timeouts: too few to say timeouts are the problem.
  const fewTimeouts = newQueue('timeouts')
  await fewTimeouts.addBulk(jobs(40, (i) => ({ i })))
  await work(
    fewTimeouts,
    async (job) => {
      throw new Error(
        job.data.i < 10 ? 'connect ETIMEDOUT 10.0.0.7:5432' : `Validation failed: order ${job.data.i % 3}`
      )
    },
    40
  )
  // A code bug: 25 jobs throw the same TypeError on all 3 attempts; 150 others complete.
  const bug = newQueue('bug')
  await bug.addBulk([...jobs(25, () => ({ bad: true }), { attempts: 3 }), ...jobs(150, () => ({}), { attempts: 3 })])
  await work(
    bug,
    async (job) => {
      if (job.data.bad) throw new TypeError("Cannot read properties of undefined (reading 'id')")
    },
    175
  )
  // The same error that a retry usually fixes: 25 jobs fail all 3 attempts, 120 fail once then pass.
  const recovers = newQueue('recovers')
  await recovers.addBulk([
    ...jobs(25, () => ({ always: true }), { attempts: 3 }),
    ...jobs(120, () => ({}), { attempts: 3 }),
  ])
  await work(
    recovers,
    async (job) => {
      if (job.data.always || job.attemptsMade === 0) throw new Error('Deadlock found when trying to get lock')
    },
    145
  )
  // A deterministic error, but completed jobs are removed at once, so Bullship can't see whether retries help.
  const unseen = newQueue('unseen')
  await unseen.addBulk([...jobs(25, () => ({ bad: true }), { attempts: 3 }), ...jobs(150, () => ({}), { attempts: 3 })])
  await work(
    unseen,
    async (job) => {
      if (job.data.bad) throw new TypeError("Cannot read properties of null (reading 'total')")
    },
    25,
    { removeOnComplete: true }
  )
  // Jobs that throw UnrecoverableError already skip their retries.
  const handled = newQueue('handled')
  await handled.addBulk([
    ...jobs(25, () => ({ bad: true }), { attempts: 3 }),
    ...jobs(150, () => ({}), { attempts: 3 }),
  ])
  await work(
    handled,
    async (job) => {
      if (job.data.bad) throw new UnrecoverableError('Order has no customer')
    },
    175
  )

  // No history: these rules work from the failed jobs Redis keeps.
  const service = new QueueService(pool)
  const recs = await Recommendations.open(service, new ConnectionMonitor(pool, service), await store())
  const r = await recs.list('t')

  const refused = one(r, 'throttled', 'rate429')
  assert.equal(refused.evidence[0].value, '70%')
  assert.equal(refused.evidence[0].label, '28 of 40 failed jobs, last 24 h')
  assert.match(refused.snippet!, /limiter:/)
  assert.match(refused.basis, /can't see the service's limit/)
  silent(r, 'timeouts')

  const futile = one(r, 'retry-futile', 'bug')
  assert.deepEqual(
    futile.evidence.map((e) => [e.value, e.unit]),
    [
      ['25', 'of 25'],
      ['0', 'of 150'],
      ['25', undefined],
    ]
  )
  assert.match(futile.change, /skips the remaining 2 attempts/)
  assert.match(futile.title, /reading '<key>'/, 'quotes the fingerprint, not one job’s message')
  for (const q of ['recovers', 'unseen', 'handled']) silent(r, q)

  // Without history, the history-based checks are off rather than silently passing.
  assert.equal(r.rules.find((x) => x.rule === 'concurrency')!.status, 'off')
  assert.equal(r.rules.find((x) => x.rule === 'throttled')!.status, 'ran')
})

test('memory: finished jobs holding a large share of Redis, measured on the jobs themselves', async () => {
  const pad = 'x'.repeat(2_000)
  const day = 86_400_000
  // keepall: 20 days of jobs, 1,250 a day. recent: as big, but all from the last hour, so keeping a
  // day of jobs keeps every one of them and there is nothing to suggest.
  for (const [q, data, span] of [
    ['keepall', JSON.stringify({ pad }), 20 * day],
    ['recent', JSON.stringify({ pad }), 3_600_000],
    ['tiny', '{}', 20 * day],
  ] as const) {
    await redis.hset(`${prefix}:${q}:meta`, 'opts.maxLenEvents', '10000')
    const t = Date.now() - span
    for (let i = 0; i < 25_000; i += 1_000) {
      const p = redis.pipeline()
      for (let j = i; j < i + 1_000; j++)
        finished(p, q, { finishedOn: t + Math.floor((j * span) / 25_000), ran: 10, waited: 10, data })
      await p.exec()
    }
  }
  const service = new QueueService(pool)
  const recs = await Recommendations.open(service, new ConnectionMonitor(pool, service), await store())
  const r = await recs.list('t')
  const used = Number(/used_memory:(\d+)/.exec(await redis.info('memory'))![1])
  const keep = one(r, 'retention', 'keepall')
  assert.equal(keep.evidence[0].value, '25,000')
  assert.match(keep.evidence[0].label, /no removeOnComplete/)
  // About 2 KB of data per job: the measured size must say so, and the share must match INFO.
  assert.match(keep.evidence[1].value, /^2\.\d KB$/)
  const share = Number(/use (\d+)% of Redis memory/.exec(keep.title)![1]) / 100
  assert.ok(share > (25_000 * 2_000) / used - 0.05 && share < 1, `share ${share}`)
  // A day is the 1,250 newest jobs; the rest can go.
  assert.match(keep.change, /^Set removeOnComplete .* at most 1,(49\d|500)\.$/)
  assert.match(keep.basis, /1,2(49|50) of the jobs kept completed in the last day/)
  silent(r, 'recent')
  silent(r, 'tiny')
  for (const q of ['keepall', 'recent', 'tiny']) {
    const ids = await redis.zrange(`${prefix}:${q}:completed`, 0, -1)
    for (let i = 0; i < ids.length; i += 5_000)
      await redis.del(...ids.slice(i, i + 5_000).map((id) => `${prefix}:${q}:${id}`))
    await redis.del(`${prefix}:${q}:completed`)
  }
})

test('schedulers: only when several fire in the same minute and the jobs they add wait then', async () => {
  const service = new QueueService(pool)
  const history = await HistoryService.open(service, { ...(await store()), intervalMs: 60_000 })
  // Five hourly schedulers on each queue; on "spread" they fire at different minutes.
  for (const q of ['cron', 'calm', 'spread']) {
    const queue = newQueue(q)
    for (let i = 0; i < 5; i++)
      await queue.upsertJobScheduler(
        `report-${i}`,
        { pattern: q === 'spread' ? `${i * 12} * * * *` : '0 * * * *' },
        { name: `report-${i}` }
      )
  }
  const now = Date.now()
  const start = Math.floor((now - 4 * 3_600_000) / MIN) * MIN
  for (let t = start + MIN; t <= now; t += MIN) {
    const p = redis.pipeline()
    const minute = t - MIN
    const top = new Date(minute).getMinutes() === 0
    for (const q of ['cron', 'calm', 'spread'])
      for (let i = 0; i < 3; i++) {
        // Jobs wait 1 s, except in the minute on the hour on cron and spread, when they wait 90 s.
        const finishedOn = minute + 10_000 + i * 15_000
        finished(p, q, { finishedOn, ran: 200, waited: top && q !== 'calm' ? 90_000 : 1_000 })
        // The stream already has newer entries from adding the schedulers, so these take new ids.
        p.xadd(`${prefix}:${q}:events`, '*', 'event', 'completed', 'jobId', 'x')
      }
    await p.exec()
    await history.tick(t, ['t'])
  }
  const recs = await Recommendations.open(service, new ConnectionMonitor(pool, service), {
    ...(await store()),
    history,
  })
  const r = await recs.list('t', undefined, now)
  const bunch = one(r, 'scheduler-bunching', 'cron')
  assert.equal(bunch.evidence[0].value, '5')
  assert.match(bunch.snippet!, /pattern: '0 \* \* \* \*'.*\n.*pattern: '12 \* \* \* \*'/)
  silent(r, 'calm')
  silent(r, 'spread')
})

test('eviction: only an eviction policy that can actually evict', async () => {
  const [, policy] = (await redis.config('GET', 'maxmemory-policy')) as string[]
  const [, max] = (await redis.config('GET', 'maxmemory')) as string[]
  const check = async () => {
    const service = new QueueService(pool)
    const recs = await Recommendations.open(service, new ConnectionMonitor(pool, service), await store())
    return byRule(await recs.list('t'), 'eviction')
  }
  try {
    await redis.config('SET', 'maxmemory-policy', 'allkeys-lru')
    await redis.config('SET', 'maxmemory', String(4 * 1024 ** 3))
    const [found] = await check()
    assert.equal(found.queue, null)
    assert.equal(found.evidence[0].value, 'allkeys-lru')
    assert.equal(found.evidence[1].value, '4.0 GB')
    // With no maxmemory, Redis never evicts, whatever the policy says.
    await redis.config('SET', 'maxmemory', '0')
    assert.deepEqual(await check(), [])
    await redis.config('SET', 'maxmemory-policy', 'noeviction')
    await redis.config('SET', 'maxmemory', String(4 * 1024 ** 3))
    assert.deepEqual(await check(), [])
  } finally {
    await redis.config('SET', 'maxmemory-policy', policy)
    await redis.config('SET', 'maxmemory', max)
  }
})

test('instances sharing a database run each check once, and show the same findings, dismissals and first-seen times', async () => {
  const [, policy] = (await redis.config('GET', 'maxmemory-policy')) as string[]
  const [, max] = (await redis.config('GET', 'maxmemory')) as string[]
  const shared = await store()
  let checks = 0
  /** One Bullship instance: its own Redis readers and its own handle on the shared store. */
  const instance = async () => {
    const service = new QueueService(pool)
    const overview = service.queueOverview.bind(service)
    service.queueOverview = (conn: string) => (checks++, overview(conn))
    const db = shared.db ?? (await openSqlite(join(shared.dataDir, 'recommendations.db')))
    if (!shared.db) dbs.push(db)
    return {
      service,
      recs: await Recommendations.open(service, new ConnectionMonitor(pool, service), { ...shared, db }),
    }
  }
  try {
    await redis.config('SET', 'maxmemory-policy', 'allkeys-lru')
    await redis.config('SET', 'maxmemory', String(4 * 1024 ** 3))
    const now = Date.now()
    const [a, b] = [await instance(), await instance()]
    const [ra, rb] = await Promise.all([a.recs.list('t', undefined, now), b.recs.list('t', undefined, now)])
    assert.equal(checks, 1, 'one check between the two')
    assert.deepEqual(rb, ra)
    const id = one(ra, 'eviction', null).id

    await a.recs.setState('t', id, { action: 'dismiss', by: 'Ada' }, now)
    assert.equal(one(await b.recs.list('t', undefined, now), 'eviction', null).state?.by, 'Ada')

    // Six minutes on, a third instance checks again; the finding keeps the time it was first seen.
    const c = await instance()
    const later = one(await c.recs.list('t', undefined, now + 6 * MIN), 'eviction', null)
    assert.equal(checks, 2)
    assert.equal(later.since, one(ra, 'eviction', null).since)

    // A check made before the redaction settings changed is never shown after.
    await c.service.redaction.set({ defaults: true, fields: ['customer'] })
    await c.recs.list('t', undefined, now + 6 * MIN)
    assert.equal(checks, 3)
  } finally {
    await redis.config('SET', 'maxmemory-policy', policy)
    await redis.config('SET', 'maxmemory', max)
  }
})

test('roles, visitor mode, Activity and redaction: on the page, dismiss and snooze, and the MCP tool', async () => {
  // A finding whose error carries a token the default redaction hides.
  const leaky = newQueue('leaky')
  await leaky.addBulk(jobs(30, (i) => ({ i })))
  await work(
    leaky,
    async () => {
      throw new Error('429 Too Many Requests for https://api.example.com?token=fake-token-value-123')
    },
    30
  )
  const base = 'http://bullship.test'
  const appWith = async (auth: Auth) => {
    const { dataDir, db } = await store()
    const service = new QueueService(pool)
    const monitor = new ConnectionMonitor(pool, service)
    const audit = await AuditLog.open(dataDir)
    const app = new Hono().route(
      '/api',
      createApi(
        pool,
        service,
        await ConnectionStore.open(conns, pool, { dataDir, editable: false }),
        auth,
        await AlertService.open(pool, service, { dataDir }),
        monitor,
        { dataDir, audit, recommendations: await Recommendations.open(service, monitor, { dataDir, db }) }
      )
    )
    return async (path: string, opts: { cookie?: string; body?: unknown } = {}) => {
      const res = await app.request(`${base}/api${path}`, {
        method: opts.body ? 'POST' : 'GET',
        headers: { origin: base, 'content-type': 'application/json', ...(opts.cookie && { cookie: opts.cookie }) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      })
      const cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ')
      return { status: res.status, body: (await res.json()) as any, cookie, text: '' }
    }
  }

  const authDir = dir()
  const call = await appWith(await createAuth({ enabled: true, dataDir: authDir }))
  const password = 'correct battery staple horse'
  const admin = (await call('/auth/sign-up/email', { body: { name: 'Ada', email: 'ada@example.com', password } }))
    .cookie
  for (const role of ['viewer', 'operator'])
    await call('/auth/admin/create-user', {
      cookie: admin,
      body: { name: role, email: `${role}@example.com`, password, role },
    })
  const viewer = (await call('/auth/sign-in/email', { body: { email: 'viewer@example.com', password } })).cookie
  const operator = (await call('/auth/sign-in/email', { body: { email: 'operator@example.com', password } })).cookie

  assert.equal((await call('/c/t/recommendations')).status, 401)
  const page = await call('/c/t/recommendations', { cookie: viewer })
  assert.equal(page.status, 200)
  const finding = one(page.body, 'throttled', 'leaky')
  // Redaction: the token's value never leaves the server, in the finding or anywhere in the answer.
  assert.doesNotMatch(JSON.stringify(page.body), /fake-token-value-123/)
  assert.match(finding.title, /token=<hidden>/)

  const dismiss = `/c/t/recommendations/${finding.id}`
  assert.equal((await call(dismiss, { cookie: viewer, body: { action: 'dismiss' } })).status, 403)
  assert.equal((await call(dismiss, { cookie: operator, body: { action: 'snooze', days: 2 } })).status, 400)
  assert.equal((await call('/c/t/recommendations/nope', { cookie: operator, body: { action: 'dismiss' } })).status, 404)
  assert.equal((await call(dismiss, { cookie: operator, body: { action: 'snooze', days: 7 } })).status, 200)
  let after = one((await call('/c/t/recommendations?queue=leaky', { cookie: viewer })).body, 'throttled', 'leaky')
  assert.equal(after.state?.state, 'snoozed')
  assert.ok(Math.abs(after.state!.until! - (Date.now() + 7 * 86_400_000)) < 60_000)
  assert.equal((await call(dismiss, { cookie: operator, body: { action: 'dismiss' } })).status, 200)
  after = one((await call('/c/t/recommendations', { cookie: viewer })).body, 'throttled', 'leaky')
  assert.deepEqual([after.state?.state, after.state?.by], ['dismissed', 'operator'])
  // The sidebar count leaves it out; the queue filter keeps the queue's own and the connection's.
  const summary = (await call('/c/t/recommendations?summary=1', { cookie: viewer })).body
  assert.equal(summary.open, page.body.recommendations.filter((x: Recommendation) => !x.state).length - 1)
  assert.ok(
    (await call('/c/t/recommendations?queue=leaky', { cookie: viewer })).body.recommendations.every(
      (x: Recommendation) => x.queue === 'leaky' || x.queue === null
    )
  )

  const activity = (await call('/activity', { cookie: admin })).body.entries as Array<Record<string, string>>
  const mine = activity.filter((e) => e.action.endsWith('recommendation') || e.action.includes('recommendation for'))
  assert.deepEqual(
    mine.map((e) => [e.action, e.queue, e.who]),
    [
      ['dismiss recommendation', 'leaky', 'operator'],
      ['snooze recommendation for 7 days', 'leaky', 'operator'],
    ]
  )
  assert.doesNotMatch(JSON.stringify(mine), /fake-token-value-123/)
  assert.equal((await call(dismiss, { cookie: operator, body: { action: 'restore' } })).status, 200)
  assert.equal(
    one((await call('/c/t/recommendations', { cookie: viewer })).body, 'throttled', 'leaky').state,
    undefined
  )

  // MCP: a read tool for viewers, with the same redaction; dismissed ones left out unless asked for.
  const mcp = async (cookie: string, method: string, params?: unknown) =>
    (await call('/mcp', { cookie, body: { jsonrpc: '2.0', id: 1, method, params } })).body
  const tools = (await mcp(viewer, 'tools/list')).result.tools.map((t: { name: string }) => t.name)
  assert.ok(tools.includes('list_recommendations'))
  const answer = await mcp(viewer, 'tools/call', { name: 'list_recommendations', arguments: { queue: 'leaky' } })
  const text = answer.result.content[0].text as string
  assert.match(text, /Most failures are a service refusing/)
  assert.doesNotMatch(text, /fake-token-value-123/)

  // Visitor mode: everyone reads, nobody dismisses.
  const visitor = await appWith(await createAuth({ enabled: false, viewerOnly: true, dataDir: dir() }))
  assert.equal((await visitor('/c/t/recommendations')).status, 200)
  assert.equal((await visitor(dismiss, { body: { action: 'dismiss' } })).status, 403)
})

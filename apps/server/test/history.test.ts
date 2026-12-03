// Integration tests for metrics history against a real Redis (REDIS_URL, default redis://localhost:6379).
// Jobs are written the way BullMQ stores them, and the sampler runs at chosen times.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Redis } from 'ioredis'
import { HistoryService } from '../src/history.ts'
import { QueueService, refreshDue } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bshist${process.pid}`
const redis = new Redis(url, { maxRetriesPerRequest: null })
const pool = new RedisPool([{ id: 't', name: 'Test', url, prefix }])
const dataDir = mkdtempSync(join(tmpdir(), 'bullship-history-'))
const history = await HistoryService.open(new QueueService(pool), { dataDir })

after(async () => {
  const keys = await redis.keys(`${prefix}:*`)
  if (keys.length) await redis.del(...keys)
  await pool.close()
  await redis.quit()
  rmSync(dataDir, { recursive: true, force: true })
})

let nextId = 0
/** A completed job that was ready at `ready`, started `waited` ms later and ran for `ran` ms. */
async function done(
  queue: string,
  finishedOn: number,
  ran: number,
  waited: number,
  extra: { delay?: number; atm?: number; failed?: boolean } = {}
) {
  const base = `${prefix}:${queue}:`
  const id = String(++nextId)
  const processedOn = finishedOn - ran
  const delay = extra.delay ?? 0
  await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
  await redis.hset(`${base}${id}`, {
    name: 'job',
    data: '{}',
    timestamp: String(processedOn - waited - delay),
    processedOn: String(processedOn),
    finishedOn: String(finishedOn),
    // BullMQ zeroes the hash's delay when it promotes the job; the options keep it.
    delay: '0',
    opts: JSON.stringify({ attempts: 1, delay }),
    atm: String(extra.atm ?? 1),
    ...(extra.failed && { failedReason: 'Error: boom' }),
  })
  await redis.zadd(`${base}${extra.failed ? 'failed' : 'completed'}`, finishedOn, id)
}

test('counts each minute, keeps wait and run percentiles, and tells a quiet minute from a missed one', async () => {
  const minute = 60_000
  const m0 = Math.floor(Date.now() / minute) * minute - 10 * minute
  // Minute m0: 20 jobs that ran 500 ms after waiting 50 ms; one delayed 30 s (its wait still 50 ms),
  // and one retried job whose wait can't be known and must not count.
  for (let i = 0; i < 20; i++) await done('h', m0 + 1_000 + i * 2_500, 500, 50, i === 3 ? { delay: 30_000 } : {})
  await done('h', m0 + 59_000, 500, 600_000, { atm: 2 })
  // Minute m0+1: 8 jobs that ran 4 s after waiting 2 s. Minute m0+2 stays quiet.
  for (let i = 0; i < 8; i++) await done('h', m0 + minute + 5_000 + i * 6_000, 4_000, 2_000)
  for (let t = m0 + 15_000; t <= m0 + 3 * minute + 15_000; t += 15_000) await history.tick(t, ['t'])

  const h = await history.queue('t', 'h', '1h', m0 + 4 * minute)
  const at = (t: number) => Math.round((t - h.start) / h.stepMs)
  assert.equal(h.completedPerMin[at(m0)], 21)
  assert.equal(h.completedPerMin[at(m0 + minute)], 8)
  // Bullship was reading during the quiet minute, so it is 0; before it started, there is no data.
  assert.equal(h.completedPerMin[at(m0 + 2 * minute)], 0)
  assert.equal(h.completedPerMin[at(m0 - minute)], null)

  const near = (actual: number | undefined, expected: number) =>
    assert.ok(
      actual !== undefined && Math.abs(actual - expected) <= expected * 0.08,
      `${actual} is not about ${expected}`
    )
  near(h.run[at(m0)]?.p50, 500)
  near(h.wait[at(m0)]?.p50, 50)
  // The delayed job's 30 s delay and the retried job's 10 min are not waiting.
  assert.ok(h.wait[at(m0)]!.max <= 60, `max wait ${h.wait[at(m0)]!.max}`)
  assert.equal(h.wait[at(m0)]!.n, 20)
  near(h.run[at(m0 + minute)]?.p50, 4_000)
  near(h.wait[at(m0 + minute)]?.p50, 2_000)
  // Over the hour: 21 jobs at 500 ms and 8 at 4 s, so the median is 500 and the p95 is 4 s.
  near(h.summary.run?.p50, 500)
  near(h.summary.run?.p95, 4_000)
  assert.equal(h.summary.completed, 29)
})

test('the Metrics page puts the queue that got slower first, ignores changes on a handful of jobs, and pages', async () => {
  const minute = 60_000
  // Two hours, three hours back, so this test's rows stay apart from the one above.
  const t = Math.floor(Date.now() / minute) * minute - 3 * 60 * minute
  const before = t - 120 * minute
  const plan: Array<[string, number, number, number]> = [
    // queue, jobs per hour, run ms in the hour before, run ms in the last hour
    ['m-steady', 30, 100, 100],
    ['m-slower', 30, 100, 300],
    ['m-few', 3, 100, 1_000],
  ]
  for (const [queue, n, was, now] of plan)
    for (let i = 0; i < n; i++) {
      await done(queue, before + 30_000 + (i * (100 * minute)) / n / 2, was, 10)
      await done(queue, t - 60 * minute + 30_000 + (i * (100 * minute)) / n / 2, now, 10)
    }
  const own = await HistoryService.open(new QueueService(pool), { dataDir: join(dataDir, 'metrics') })
  for (let at = before; at <= t; at += 15_000) await own.tick(at, ['t'])

  const page = await own.connection('t', '1h', { sort: 'change', dir: 'desc', page: 1, pageSize: 2, search: 'm-' }, t)
  assert.equal(page.total, 3)
  assert.deepEqual(
    page.queues.map((q) => q.queue),
    ['m-slower', 'm-steady']
  )
  const slower = page.queues[0]
  assert.ok(Math.abs(slower.runChange! - 2) < 0.2, `change ${slower.runChange}`)
  assert.equal(slower.runP95.length, 60)
  // 3 jobs a range is too few to call a change, so m-few, 10× slower, sorts after the others.
  const last = await own.connection('t', '1h', { sort: 'change', dir: 'desc', page: 2, pageSize: 2, search: 'm-' }, t)
  assert.deepEqual(
    last.queues.map((q) => [q.queue, q.runChange]),
    [['m-few', null]]
  )
  assert.equal(page.completed, 63)
})

test("the Metrics page's Finished column sorts by the jobs it shows, and queues without a change come busiest first", async () => {
  const minute = 60_000
  // An hour, six hours back, apart from the tests above.
  const t = Math.floor(Date.now() / minute) * minute - 6 * 60 * minute
  for (let i = 0; i < 5; i++) await done('f-done', t - 50 * minute + i * minute, 100, 10)
  for (let i = 0; i < 8; i++) await done('f-failing', t - 50 * minute + i * minute, 100, 10, { failed: i >= 2 })
  const own = await HistoryService.open(new QueueService(pool), { dataDir: join(dataDir, 'finished') })
  for (let at = t - 60 * minute; at <= t; at += 15_000) await own.tick(at, ['t'])

  const page = await own.connection(
    't',
    '1h',
    { sort: 'completed', dir: 'desc', page: 1, pageSize: 5, search: 'f-' },
    t
  )
  assert.deepEqual(
    page.queues.map((q) => [q.queue, q.completed + q.failed]),
    [
      ['f-failing', 8],
      ['f-done', 5],
    ]
  )
  // No range before to compare with, so neither has a change: the default sort puts the busier first, not A to Z.
  const byChange = await own.connection(
    't',
    '1h',
    { sort: 'change', dir: 'desc', page: 1, pageSize: 5, search: 'f-' },
    t
  )
  assert.deepEqual(
    byChange.queues.map((q) => [q.queue, q.runChange]),
    [
      ['f-failing', null],
      ['f-done', null],
    ]
  )
})

test('a 24 h Metrics row counts the minutes at both ends of the range and the whole hours between', async () => {
  const minute = 60_000
  const hour = 60 * minute
  // Ends 40 minutes into an hour, two days back: the range starts at :45 of the day before.
  const t = Math.floor(Date.now() / hour) * hour - 48 * hour + 40 * minute
  const start = t - 24 * hour + 5 * minute
  const at = [start - minute, start + minute, start + 10 * minute, start + 20 * minute, start + 40 * minute]
  for (const finished of [...at, t - 50 * minute, t - 30 * minute, t - 20 * minute, t - 5 * minute])
    await done('d-edges', finished, 100, 10)
  const own = await HistoryService.open(new QueueService(pool), { dataDir: join(dataDir, 'edges') })
  // Two stretches of readings, each across an hour, so both end up rolled up into hours.
  for (let now = start - 5 * minute; now <= start + 80 * minute; now += 15_000) await own.tick(now, ['t'])
  for (let now = t - 75 * minute; now <= t; now += 15_000) await own.tick(now, ['t'])

  const page = await own.connection('t', '24h', { sort: 'queue', dir: 'asc', page: 1, pageSize: 5, search: 'd-' }, t)
  // The job a minute before the range is left out: 4 at the start and 4 at the end.
  assert.deepEqual(
    page.queues.map((q) => [q.queue, q.completed, q.run?.n]),
    [['d-edges', 8, 8]]
  )
  const one = await own.queue('t', 'd-edges', '24h', t)
  assert.equal(one.summary.completed, 8)
  assert.equal(page.completed, 8)
  assert.equal(page.queues[0].runP95.filter((v) => v !== null).length, 7)
})

test('30 days on the Metrics page read finished days from day rows and count every job once', async () => {
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  // A UTC midnight ten days back; jobs on the day before it, on it, and two days later.
  const d = Math.floor(Date.now() / day) * day - 10 * day
  const t = d + 2 * day + 40 * minute
  for (const finished of [d - 20 * minute, d - 10 * minute, d + 10 * minute, d + 50 * minute, t - 20 * minute])
    await done('days-q', finished, 100, 10)
  const dir = join(dataDir, 'days')
  const own = await HistoryService.open(new QueueService(pool), { dataDir: dir })
  for (let now = d - 30 * minute; now <= d + 70 * minute; now += 15_000) await own.tick(now, ['t'])
  for (let now = t - 75 * minute; now <= t; now += 15_000) await own.tick(now, ['t'])

  const { DatabaseSync } = await import('node:sqlite')
  const file = new DatabaseSync(join(dir, 'history.db'))
  const dayRows = file
    .prepare("SELECT at, completed FROM points WHERE queue = 'days-q' AND res = ? ORDER BY at")
    .all(day) as Array<{ at: number; completed: number }>
  file.close()
  assert.deepEqual(
    dayRows.map((r) => [r.at - d, r.completed]),
    [
      [-day, 2],
      [0, 2],
    ]
  )
  const page = await own.connection('t', '30d', { sort: 'queue', dir: 'asc', page: 1, pageSize: 5, search: 'days-' }, t)
  const one = await own.queue('t', 'days-q', '30d', t)
  assert.equal(one.summary.completed, 5)
  assert.deepEqual(
    page.queues.map((q) => [q.queue, q.completed, q.run?.n]),
    [['days-q', 5, 5]]
  )
  assert.equal(page.completed, 5)
})

test('the Metrics page reuses a minute only once its reading has written it', async () => {
  const minute = 60_000
  const t = Math.floor(Date.now() / minute) * minute - 9 * 60 * minute
  await done('c-cached', t - 5 * minute, 100, 10)
  const own = await HistoryService.open(new QueueService(pool), { dataDir: join(dataDir, 'cached') })
  for (let at = t - 10 * minute; at <= t; at += 15_000) await own.tick(at, ['t'])
  const ask = async (now: number, sort: 'queue' | 'run') =>
    (await own.connection('t', '1h', { sort, dir: 'asc', page: 1, pageSize: 5, search: 'c-' }, now)).completed
  assert.equal(await ask(t, 'queue'), 1)

  // Asked for a minute later before Bullship read that minute: nothing kept, so the reading shows.
  await done('c-cached', t + 30_000, 100, 10)
  assert.equal(await ask(t + minute, 'queue'), 1)
  for (let at = t + 15_000; at <= t + minute; at += 15_000) await own.tick(at, ['t'])
  assert.equal(await ask(t + minute, 'run'), 2)
  assert.equal(await ask(t + minute, 'queue'), 2)
})

test('full rereads of queues named in sequence spread over the 5 minutes instead of coming in one burst', () => {
  const minute = 60_000
  const perMinute = [0, 0, 0, 0, 0]
  for (let q = 0; q < 300; q++) {
    const name = `queue-${String(q).padStart(4, '0')}`
    perMinute[perMinute.findIndex((_, m) => refreshDue(name, m * minute - 1, (m + 1) * minute - 1))]!++
  }
  // An even spread is 60 a minute; the old hash put all 300 in the same 30 s.
  for (const n of perMinute) assert.ok(n >= 35 && n <= 85, `per-minute rereads ${perMinute.join(', ')}`)
})

test('a quiet queue is read again only after an event, keeps its backlog meanwhile, and is reread in full every 5 minutes', async () => {
  const minute = 60_000
  const own = `${prefix}q`
  const ownPool = new RedisPool([{ id: 'q', name: 'Quiet', url, prefix: own }])
  const sampler = await HistoryService.open(new QueueService(ownPool), { dataDir: join(dataDir, 'quiet') })
  const base = `${own}:z:`
  // Start on the queue's own 5-minute full read, so the next one is at m0 + 5 min.
  let m0 = Date.now() - 30 * minute
  while (!refreshDue('z', m0 - 1, m0)) m0++
  await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
  await redis.xadd(`${base}events`, '*', 'event', 'added', 'jobId', 'w1')
  for (const id of ['w1', 'w2', 'w3']) {
    await redis.hset(`${base}${id}`, { name: 'job', data: '{}', timestamp: String(m0 - minute) })
    await redis.lpush(`${base}wait`, id)
  }
  const reads: number[] = []
  const tick = async (t: number) => {
    await sampler.tick(t, ['q'])
    reads.push(sampler.lastRound.get('q')!.read)
  }
  try {
    for (let t = m0 + 15_000; t <= m0 + 2 * minute; t += 15_000) await tick(t)
    // Read twice, then the stream hadn't moved, so the queue was only asked about.
    assert.deepEqual(reads, [1, 1, 0, 0, 0, 0, 0, 0])

    // A job finishes with its event: read at the next tick and counted in its minute.
    const id = 'c1'
    await redis.hset(`${base}${id}`, {
      name: 'job',
      timestamp: String(m0 + 2 * minute + 1_000),
      processedOn: String(m0 + 2 * minute + 2_000),
      finishedOn: String(m0 + 2 * minute + 5_000),
      atm: '1',
    })
    await redis.zadd(`${base}completed`, m0 + 2 * minute + 5_000, id)
    await redis.xadd(`${base}events`, '*', 'event', 'completed', 'jobId', id)
    await tick(m0 + 2 * minute + 15_000)
    // Read at the next tick, and the one after, since the stream had moved.
    await tick(m0 + 2 * minute + 30_000)
    assert.deepEqual(reads.slice(-2), [1, 1])

    // Another tool drains the backlog, which BullMQ writes no event for: its full read at m0 + 5 min sees it.
    await redis.del(`${base}wait`)
    const before = reads.length
    for (let t = m0 + 2 * minute + 45_000; t <= m0 + 9 * minute; t += 15_000) await tick(t)
    assert.equal(reads.slice(before).filter(Boolean).length, 1)
    assert.equal(reads[before + (5 * minute - 2 * minute - 45_000) / 15_000], 1)

    const h = await sampler.queue('q', 'z', '1h', m0 + 10 * minute)
    const at = (t: number) => Math.floor((t - h.start) / h.stepMs)
    assert.equal(h.completedPerMin[at(m0 + 2 * minute + 5_000)], 1)
    // The minutes it wasn't read still show the backlog, until the full read after the drain.
    assert.deepEqual(
      [1, 2, 3, 4].map((m) => h.waiting[at(m0 + m * minute)]),
      [3, 3, 3, 3]
    )
    assert.equal(h.waiting[at(m0 + 8 * minute)], 0)
  } finally {
    const keys = await redis.keys(`${own}:*`)
    if (keys.length) await redis.del(...keys)
    await ownPool.close()
  }
})

test('a restart a few seconds after a reading counts no job twice', async () => {
  const minute = 60_000
  const m0 = Math.floor(Date.now() / minute) * minute - 15 * minute
  // A job finishing every second for three minutes.
  for (let i = 0; i < 180; i++) await done('restart', m0 + i * 1_000 + 500, 100, 10)
  const dir = join(dataDir, 'restart')
  const first = await HistoryService.open(new QueueService(pool), { dataDir: dir })
  for (let t = m0 + 15_000; t <= m0 + 75_000; t += 15_000) await first.tick(t, ['t'])
  await first.stop()
  // Back 2 s after the last reading, which the first instance already wrote.
  const second = await HistoryService.open(new QueueService(pool), { dataDir: dir })
  for (let t = m0 + 77_000; t <= m0 + 3 * minute + 15_000; t += 15_000) await second.tick(t, ['t'])
  const h = await second.queue('t', 'restart', '1h', m0 + 4 * minute)
  const at = (t: number) => Math.floor((t - h.start) / h.stepMs)
  assert.deepEqual(
    [0, 1, 2].map((m) => h.completedPerMin[at(m0 + m * minute)]),
    [60, 60, 60]
  )
})

test("BullMQ's counter left behind by workers that stopped recording metrics doesn't hide the jobs", async () => {
  const minute = 60_000
  const m0 = Math.floor(Date.now() / minute) * minute - 25 * minute
  // The counter workers with metrics wrote, and stopped: it stays at 89 while a job finishes every second.
  await redis.hset(
    `${prefix}:frozen:metrics:completed`,
    'count',
    '89',
    'prevTS',
    String(m0 - minute),
    'prevCount',
    '80'
  )
  for (let i = 0; i < 120; i++) await done('frozen', m0 + i * 1_000 + 500, 100, 10)
  const sampler = await HistoryService.open(new QueueService(pool), { dataDir: join(dataDir, 'frozen') })
  for (let t = m0 + 15_000; t <= m0 + 2 * minute + 15_000; t += 15_000) await sampler.tick(t, ['t'])
  const h = await sampler.queue('t', 'frozen', '1h', m0 + 3 * minute)
  const at = (t: number) => Math.floor((t - h.start) / h.stepMs)
  assert.deepEqual(
    [0, 1].map((m) => h.completedPerMin[at(m0 + m * minute)]),
    [60, 60]
  )
})

test("a worker whose clock is 5 s behind Bullship's loses no jobs", async () => {
  const minute = 60_000
  const m0 = Math.floor(Date.now() / minute) * minute - 30 * minute
  const sampler = await HistoryService.open(new QueueService(pool), { dataDir: join(dataDir, 'skew') })
  // A job reaches Redis every second, stamped finishedOn 5 s earlier; each reading sees only those
  // that arrived before it.
  let arrived = 0
  for (let t = m0 + 15_000; t <= m0 + 3 * minute + 15_000; t += 15_000) {
    for (; m0 + arrived * 1_000 + 500 <= t && arrived < 180; arrived++)
      await done('skew', m0 + arrived * 1_000 + 500 - 5_000, 100, 10)
    await sampler.tick(t, ['t'])
  }
  const h = await sampler.queue('t', 'skew', '1h', m0 + 4 * minute)
  const at = (t: number) => Math.floor((t - h.start) / h.stepMs)
  // The 180 jobs are stamped from 4.5 s before m0 to 5.5 s before m0 + 3 min, so the last minute has 55.
  assert.deepEqual(
    [0, 1, 2].map((m) => h.completedPerMin[at(m0 + m * minute)]),
    [60, 60, 55]
  )
})

test('with readings 60 s apart every minute still counts all its jobs and has no gap', async () => {
  const minute = 60_000
  const sampler = await HistoryService.open(new QueueService(pool), {
    dataDir: join(dataDir, 'slow'),
    intervalMs: minute,
  })
  const m0 = Math.floor(Date.now() / minute) * minute - 40 * minute
  // 6, 0 and 9 jobs in three minutes, spread over each minute.
  for (const [m, n] of [6, 0, 9].entries())
    for (let i = 0; i < n; i++) await done('slow', m0 + m * minute + 2_000 + i * 6_000, 300, 20)
  for (let t = m0 + 20_000; t <= m0 + 4 * minute + 20_000; t += minute) await sampler.tick(t, ['t'])
  const h = await sampler.queue('t', 'slow', '1h', m0 + 5 * minute)
  const at = (t: number) => Math.floor((t - h.start) / h.stepMs)
  assert.deepEqual(
    [0, 1, 2].map((m) => h.completedPerMin[at(m0 + m * minute)]),
    [6, 0, 9]
  )
  assert.equal(h.summary.completed, 15)
})

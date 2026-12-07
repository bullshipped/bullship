// Integration tests against a real Redis (REDIS_URL, default redis://localhost:6379).
// Each run uses its own key prefix and deletes its keys afterwards.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { Queue, Worker } from 'bullmq'
import { CronExpressionParser } from 'cron-parser'
import { Redis } from 'ioredis'
import { prometheusText } from '../src/prometheus.ts'
import { LIMITS, QueueService, healthOf, summarizeFlow, upcomingRuns } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'
import {
  DEFAULT_GROUPING,
  detectSep,
  groupQueues,
  sortQueues,
  stillDismissed,
  throughputOf,
  verdictOf,
  type FlowNode,
  type JobDetail,
  type QueueSummary,
  type QueueVerdict,
} from '@bullship/shared'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bstest${process.pid}`
const redis = new Redis(url, { maxRetriesPerRequest: null })
const pool = new RedisPool([{ id: 't', name: 'Test', url, prefix }])
const service = new QueueService(pool)

/** Writes a failed job hash the way BullMQ stores it. */
async function failedJob(queue: string, id: string, fields: Record<string, string>, finishedOn: number) {
  const base = `${prefix}:${queue}:`
  await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
  await redis.hset(`${base}${id}`, {
    name: 'job',
    data: '{}',
    opts: '{}',
    timestamp: String(finishedOn),
    atm: '1',
    ...fields,
  })
  await redis.zadd(`${base}failed`, finishedOn, id)
}

before(async () => {
  await redis.ping()
})

after(async () => {
  let cursor = '0'
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 1000)
    cursor = next
    if (keys.length) await redis.del(...keys)
  } while (cursor !== '0')
  await pool.close()
  await redis.quit()
})

describe('30-minute metrics window', () => {
  test('counts the current minute from count - prevCount and earlier minutes from the data list', async () => {
    const queue = 'metrics'
    const minute = 60_000
    const now = Math.floor(Date.now() / minute) * minute + 30_000
    const base = `${prefix}:${queue}:`
    await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
    // Last write two minutes ago. Head of the data list is the minute before that write.
    await redis.hset(`${base}metrics:completed`, 'count', '107', 'prevTS', String(now - 2 * minute), 'prevCount', '100')
    // Minutes now-3, now-4, ..., one value each; 40 values, so some fall outside 30 minutes.
    await redis.rpush(`${base}metrics:completed:data`, ...Array.from({ length: 40 }, (_, i) => String(i + 1)))

    const res = await service.listQueues('t', { page: 1, pageSize: 100, search: queue })
    const q = res.queues.find((x) => x.name === queue)!
    const series = q.spark!.completed
    assert.equal(series.length, 30)
    // Oldest first, ending at the last full minute: index 29 is now-1 (no data yet), 28 is
    // now-2 (current at prevTS). The minute in progress is counted but not drawn.
    assert.equal(series[29], 0)
    assert.equal(series[28], 7)
    assert.equal(series[27], 1) // now-3 = list head
    assert.equal(series[0], 28) // now-30 = 28th list value
    // Window sum, now-29 to now: 7 + (1..27).
    assert.equal(q.recent!.completed, 7 + (27 * 28) / 2)
    // No failed metrics key: zeros, not an empty series.
    assert.deepEqual(q.spark!.failed, Array(30).fill(0))
  })

  test('metrics left behind by workers that stopped recording them read as off, not as no jobs', async () => {
    const minute = 60_000
    const now = Date.now()
    // The last write was 10 minutes ago: 9 jobs in its minute, 30 in each of the two before.
    const write = async (queue: string, newestJob: number) => {
      const base = `${prefix}:${queue}:`
      await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
      await redis.hset(
        `${base}metrics:completed`,
        'count',
        '89',
        'prevTS',
        String(now - 10 * minute),
        'prevCount',
        '80'
      )
      await redis.rpush(`${base}metrics:completed:data`, '30', '30')
      await redis.zadd(`${base}completed`, newestJob, 'c')
    }
    // Jobs kept finishing up to a few seconds ago, so the workers no longer record metrics.
    await write('metrics-stopped', now - 5_000)
    // The newest job finished within two minutes of the last write: the queue is just idle.
    await write('metrics-idle', now - 9 * minute)

    // A service of its own: the shared one has the queue names from the test above.
    const own = new QueueService(pool)
    const list = (await own.listQueues('t', { page: 1, pageSize: 100, search: 'metrics-' })).queues
    assert.equal(list.find((x) => x.name === 'metrics-stopped')!.recent, null)
    assert.equal(list.find((x) => x.name === 'metrics-idle')!.recent?.completed, 69)
    assert.equal((await own.queueDetail('t', 'metrics-stopped')).recent, null)
    assert.equal((await own.queueDetail('t', 'metrics-idle')).recent?.completed, 69)
  })
})

describe('job search', () => {
  test('name and payload text filters match inside Redis', async () => {
    const queue = 'search'
    const total = 1_300
    const t0 = Date.now()
    for (let i = 0; i < total; i++) {
      await failedJob(
        queue,
        String(i),
        { name: i % 7 === 0 ? 'charge-card' : 'send-email', data: JSON.stringify({ user: `u${i}` }) },
        t0 + i
      )
    }
    const find = (filter: Record<string, unknown>) =>
      service.jobs('t', queue, { tab: 'failed', dir: 'desc', start: 0, pageSize: 100, filter })
    const byName = await find({ q: 'charge' })
    assert.equal(byName.total, Math.ceil(total / 7))
    assert.deepEqual(byName.jobs[0]?.id, '1295')
    assert.deepEqual(
      (await find({ data: '"u1000"' })).jobs.map((j) => j.id),
      ['1000']
    )
  })
})

describe('payload handling', () => {
  test('job lists report payload size without sending the payload', async () => {
    const data = JSON.stringify({ pad: 'x'.repeat(50_000) })
    await failedJob('payload', '1', { data, failedReason: 'r'.repeat(5_000) }, Date.now())
    const res = await service.listJobs('t', 'payload', 'failed', 0, 10)
    assert.equal(res.jobs.length, 1)
    assert.equal(res.jobs[0].dataBytes, Buffer.byteLength(data))
    assert.equal(res.jobs[0].failedReason!.length, LIMITS.maxReasonChars)
    assert.ok(Buffer.byteLength(JSON.stringify(res)) < 2_000)
  })

  test('job detail truncates fields larger than the cap and reports the full size', async () => {
    const big = 'y'.repeat(LIMITS.maxFieldBytes + 10)
    await failedJob('payload', '2', { data: big, progress: big, name: 'n'.repeat(LIMITS.maxNameChars + 1) }, Date.now())
    const detail = await service.jobDetail('t', 'payload', '2')
    assert.equal(detail.state, 'failed')
    assert.equal(detail.data.bytes, big.length)
    assert.equal(detail.data.value.length, LIMITS.maxFieldBytes)
    assert.equal(detail.data.truncated, true)
    assert.equal(detail.progress!.length, LIMITS.maxFieldBytes)
    assert.equal(detail.progressBytes, big.length)
    assert.equal(detail.name, `${'n'.repeat(LIMITS.maxNameChars)}…`)
    const [row] = (await service.listJobs('t', 'payload', 'failed', 0, 1)).jobs
    assert.equal(row.name, `${'n'.repeat(LIMITS.maxNameChars)}…`)
  })

  test('log lines are cut inside Redis, and the page still says how many there are', async () => {
    const key = `${prefix}:payload:2:logs`
    await redis.rpush(key, 'short', 'z'.repeat(LIMITS.maxLogLine + 1), 'z'.repeat(LIMITS.maxLogLine), 'last')
    const res = await service.jobLogs('t', 'payload', '2', 1, 2)
    assert.deepEqual(res, {
      logs: [`${'z'.repeat(LIMITS.maxLogLine)}…`, 'z'.repeat(LIMITS.maxLogLine)],
      total: 4,
      start: 1,
    })
    assert.deepEqual((await service.jobLogs('t', 'payload', '2', 3, 10)).logs, ['last'])
    // A script stops after the bytes it may read, and the next goes on from there.
    const budget = LIMITS.logScriptBytes
    LIMITS.logScriptBytes = 1
    try {
      assert.deepEqual(await service.jobLogs('t', 'payload', '2', 1, 2), res)
      assert.equal((await service.jobLogs('t', 'payload', '2', 0, 10)).logs.length, 4)
    } finally {
      LIMITS.logScriptBytes = budget
    }
  })

  test('ids whose job hash is gone, or has no name or timestamp, still get a row', async () => {
    const base = `${prefix}:untidy:`
    await redis.hset(`${base}ok`, { name: 'ok', timestamp: '1', data: '{}' })
    await redis.hset(`${base}noname`, { data: '{"a":1}' })
    await redis.rpush(`${base}wait`, 'ok', 'noname', 'ghost')
    const res = await service.listJobs('t', 'untidy', 'waiting', 0, 10)
    assert.equal(res.total, 3)
    assert.deepEqual(
      res.jobs.map((j) => [j.id, j.name, j.missing]),
      [
        ['ok', 'ok', undefined],
        ['noname', '', undefined],
        ['ghost', '', true],
      ]
    )
    const filtered = await service.jobs('t', 'untidy', {
      tab: 'waiting',
      dir: 'desc',
      start: 0,
      pageSize: 10,
      filter: { q: 'noname' },
    })
    assert.deepEqual(
      filtered.jobs.map((j) => j.id),
      ['noname']
    )
  })
})

describe('queue page jobs', () => {
  test('sorting by finished keeps unfinished jobs last in both directions, and large tabs fall back', async () => {
    const queue = 'sorted'
    const base = `${prefix}:${queue}:`
    const t = 1_700_000_000_000
    await failedJob(queue, 'a', { processedOn: String(t), finishedOn: String(t + 300) }, t + 300)
    await failedJob(queue, 'b', { processedOn: String(t), finishedOn: String(t + 100) }, t + 100)
    await redis.hset(`${base}c`, { name: 'job', data: '{}', opts: '{}', timestamp: String(t + 50) })
    await redis.lpush(`${base}wait`, 'c')
    await redis.hset(`${base}d`, { name: 'job', data: '{}', opts: '{}', timestamp: String(t), processedOn: String(t) })
    await redis.lpush(`${base}active`, 'd')
    // Delayed jobs score by when they run, not when they were added.
    await redis.hset(`${base}e`, { name: 'job', data: '{}', opts: '{}', timestamp: String(t + 20) })
    await redis.zadd(`${base}delayed`, t + 9_000_000, 'e')

    const ids = async (dir: 'asc' | 'desc', sort: 'finished' | 'duration' = 'finished') =>
      (await service.jobs('t', queue, { tab: 'all', sort, dir, start: 0, pageSize: 10 })).jobs.map(
        (j) => `${j.id}:${j.state}`
      )
    assert.deepEqual((await ids('asc')).slice(0, 2), ['b:failed', 'a:failed'])
    assert.deepEqual((await ids('desc')).slice(0, 2), ['a:failed', 'b:failed'])
    // Unfinished jobs follow by Added, newest first, whichever way Finished sorts.
    assert.deepEqual((await ids('desc')).slice(2), ['c:waiting', 'e:delayed', 'd:active'])
    assert.deepEqual((await ids('asc')).slice(2), ['c:waiting', 'e:delayed', 'd:active'])
    // With no sort chosen, the tab reads as Finished, newest first.
    const plain = await service.jobs('t', queue, { tab: 'all', dir: 'desc', start: 0, pageSize: 10 })
    assert.deepEqual(plain.sort, { by: 'finished', dir: 'desc' })
    assert.deepEqual(
      plain.jobs.map((j) => j.id),
      ['a', 'b', 'c', 'e', 'd']
    )
    assert.deepEqual((await ids('asc', 'duration')).slice(0, 2), ['b:failed', 'a:failed'])

    const cap = LIMITS.maxSortJobs
    LIMITS.maxSortJobs = 4
    try {
      const res = await service.jobs('t', queue, { tab: 'all', sort: 'finished', dir: 'asc', start: 0, pageSize: 10 })
      assert.equal(res.sort, null)
      assert.match(res.sortNote ?? '', /queue order/)
      assert.equal(res.jobs.length, 5)
      // The default order falls back quietly; only a sort the user picked explains itself.
      const plain = await service.jobs('t', queue, { tab: 'all', dir: 'desc', start: 0, pageSize: 10 })
      assert.equal(plain.sortNote, undefined)
    } finally {
      LIMITS.maxSortJobs = cap
    }
  })
})

describe('job filters', () => {
  const queue = 'filters'
  const t = 1_700_000_000_000
  before(async () => {
    // id, name, added, ran (ms), attempts made of 3, priority, error
    const jobs: Array<[string, string, number, number, number, number, string]> = [
      ['1', 'welcome', 0, 100, 3, 0, 'SMTPError: 421 for a@b.co'],
      ['2', 'digest', 60_000, 6_000, 1, 2, 'SMTPError: 421 for c@d.co'],
      ['3', 'welcome', 120_000, 200, 2, 5, 'TimeoutError: 30000 ms'],
      ['4', 'receipt', 180_000, 9_000, 3, 0, 'SMTPError: 550 rejected'],
    ]
    for (const [id, name, added, ran, atm, priority, reason] of jobs) {
      const at = t + added
      await failedJob(
        queue,
        id,
        {
          name,
          timestamp: String(at),
          processedOn: String(at + 10),
          finishedOn: String(at + 10 + ran),
          atm: String(atm),
          priority: String(priority),
          opts: '{"attempts":3}',
          failedReason: reason,
        },
        at + 10 + ran
      )
    }
  })
  const ids = async (filter: Record<string, unknown>) =>
    (await service.jobs('t', queue, { tab: 'failed', dir: 'desc', start: 0, pageSize: 10, filter })).jobs.map(
      (j) => j.id
    )

  test('each field narrows the newest jobs inside Redis; errors match by signature, not text', async () => {
    assert.deepEqual(await ids({ names: ['welcome', 'receipt'] }), ['4', '3', '1'])
    assert.deepEqual(await ids({ att: 'exhausted' }), ['4', '1'])
    assert.deepEqual(await ids({ att: 'retried' }), ['4', '3', '1'])
    assert.deepEqual(await ids({ dmin: 5_000 }), ['4', '2'])
    assert.deepEqual(await ids({ pmin: 1, pmax: 4 }), ['2'])
    assert.deepEqual(await ids({ tf: 'timestamp', from: t + 60_000, to: t + 120_000 }), ['3', '2'])
    // Emails and long numbers are masked, so both 421 errors share one signature.
    assert.deepEqual(await ids({ err: 'SMTPError: 421 for <email>' }), ['2', '1'])
    assert.deepEqual(await ids({ names: ['welcome'], att: 'exhausted' }), ['1'])
  })

  test('filters read every job, a batch at a time, and sort and page across batches', async () => {
    const caps = { ...LIMITS }
    const page = (filter: Record<string, unknown>, more: Partial<Parameters<typeof service.jobs>[2]> = {}) =>
      service.jobs('t', queue, { tab: 'failed', dir: 'desc', start: 0, pageSize: 10, filter, ...more })
    const seen = (r: Awaited<ReturnType<typeof page>>) => [r.jobs.map((j) => j.id), r.total, r.scanned]
    LIMITS.filterScan = 1
    try {
      // Job 1 is the oldest: a scan of only the newest jobs would never reach it.
      const progress: number[] = []
      const res = await page({ att: 'retried' }, { progress: (p) => progress.push(p.scanned) })
      assert.deepEqual(seen(res), [['4', '3', '1'], 3, 4])
      assert.deepEqual(progress, [1, 2, 3, 4])
      // Priority 5, then the two 0s by id; the second of them is on page 2 of 1.
      assert.deepEqual(seen(await page({ att: 'retried' }, { sort: 'priority', start: 1, pageSize: 1 })), [['1'], 3, 4])
      // Past maxSortJobs a page is in queue order (failed: newest finished first), and says so.
      LIMITS.maxSortJobs = 1
      const deep = await page({ att: 'retried' }, { sort: 'priority', start: 1, pageSize: 1 })
      assert.deepEqual([...seen(deep), deep.sort], [['3'], 3, 4, null])
      assert.match(deep.sortNote ?? '', /queue order/)
      LIMITS.maxSortJobs = caps.maxSortJobs
      // Payloads end a batch at the byte budget (3 bytes: one 2-byte payload each), and the search goes on.
      LIMITS.filterScan = 5_000
      LIMITS.filterBytes = 3
      assert.deepEqual(seen(await page({ data: '{}' })), [['4', '3', '2', '1'], 4, 4])
    } finally {
      Object.assign(LIMITS, caps)
    }
  })

  test('a poll of a filtered page on screen reuses its rows instead of reading the tab again', async () => {
    let batches = 0
    const read = (since?: number) =>
      service.jobs('t', queue, {
        tab: 'failed',
        dir: 'desc',
        start: 0,
        pageSize: 10,
        filter: { names: ['receipt'] },
        since,
        progress: () => batches++,
      })
    const first = await read()
    assert.equal(batches, 1)
    const poll = await read(first.now)
    assert.deepEqual([poll.jobs.map((j) => j.id), poll.total, batches], [['4'], 1, 1])
    // Any other since is a new read.
    await read(first.now - 1)
    assert.equal(batches, 2)
  })

  test('fresh counts arrivals that match', async () => {
    const fresh = async (filter: Record<string, unknown>) =>
      (await service.jobs('t', queue, { tab: 'failed', dir: 'desc', start: 0, pageSize: 1, filter, since: t + 60_000 }))
        .fresh
    // Failed jobs arrive when they finish: 2, 3 and 4 finished after the minute mark.
    assert.equal(await fresh({}), 3)
    assert.equal(await fresh({ names: ['welcome'] }), 1)
  })
})

describe('errors tab', () => {
  test('one row per error type; a resolved type that fails again reopens as regressed; muted types leave Open', async () => {
    const queue = 'errtab'
    const now = Date.now()
    const reasons = [
      'SMTPError: 421 for a@b.co after 30000 ms',
      'SMTPError: 421 for c@d.co after 45000 ms',
      'SMTPError: 421 for a@b.co after 30000 ms',
      "TypeError: Cannot read properties of undefined (reading 'plan')",
      "TypeError: Cannot read properties of undefined (reading 'email')",
      'NotFound: order 3f2a9c1e-77aa-4b1c-9d2e-0123456789ab missing',
    ]
    for (const [i, reason] of reasons.entries())
      await failedJob(
        queue,
        String(i + 1),
        { failedReason: reason, finishedOn: String(now - 60_000 * (10 - i)) },
        now - 60_000 * (10 - i)
      )
    const rows = async () =>
      Object.fromEntries((await service.errorTab('t', queue, '24h')).groups.map((g) => [g.fp, g]))

    let g = await rows()
    assert.deepEqual(
      Object.keys(g).sort(),
      [
        'NotFound: order <id> missing',
        'SMTPError: 421 for <email> after <n> ms',
        "TypeError: Cannot read properties of undefined (reading '<key>')",
      ].sort()
    )
    // Short codes such as 421 stay: they tell error types apart.
    const smtp = 'SMTPError: 421 for <email> after <n> ms'
    assert.deepEqual([g[smtp].count, g[smtp].distinct], [3, 2])

    await service.setErrorState('t', queue, { fp: smtp, action: 'resolve', by: 'sam' })
    assert.equal((await rows())[smtp].status, 'resolved')
    await failedJob(
      queue,
      '7',
      { failedReason: 'SMTPError: 421 for e@f.co after 1000 ms', finishedOn: String(Date.now() + 1000) },
      Date.now() + 1000
    )
    g = await rows()
    assert.equal(g[smtp].status, 'open')
    assert.equal(g[smtp].regressed?.by, 'sam')

    const te = "TypeError: Cannot read properties of undefined (reading '<key>')"
    await service.setErrorState('t', queue, { fp: te, action: 'mute', mode: '1h' })
    assert.equal((await rows())[te].status, 'muted')
    await service.setErrorState('t', queue, { fp: te, action: 'unmute' })
    assert.equal((await rows())[te].status, 'open')
  })

  test('a group and its error filter find the same jobs, whether Bullship or Redis works out the fingerprint', async () => {
    // Bullship groups and filters in this process; the "N new jobs" count fingerprints in Lua.
    // Both must cut, hide and mask the same bytes, or a group's filter misses its own jobs.
    const queue = 'errsame'
    const t = Date.now() - 60_000
    const reasons = [
      // Fingerprints keep 160 bytes, not characters: the job's number is past them.
      (i: number) => `${'é'.repeat(100)} ${i}`,
      // A no-break space is not whitespace to Lua, so it is part of the hidden value.
      (i: number) => `Auth failed for ÉVE${i}@example.com, token=\u00a0abc${i}`,
      (i: number) => `GET https://admin:s3cret${i}@api.example.com failed, Authorization: Bearer x.${i}`,
      (i: number) => `Rejected {"apiKey": "k-${i}", "user": "Zoë"} after ${1000 + i} ms`,
      // Not a hidden key, and not a whole hex word: both stay as they are.
      (i: number) => `Header: Bearer zz${i} from job-ffffffff99z`,
      // Prisma's messages start with a line break: the group is named by the first line with text.
      (i: number) => `\n  Invalid \`prisma.verdict.create()\` invocation:\n\n\nUnique constraint failed on ${i}`,
    ]
    for (const [k, reason] of reasons.entries())
      for (const i of [1, 2])
        await failedJob(
          queue,
          `${k}-${i}`,
          // BullMQ 6 writes attempts: 0 when none were asked for: one attempt, not "1 of 0".
          { failedReason: reason(i), finishedOn: String(t + k * 10 + i), opts: '{"attempts":0}' },
          t + k * 10 + i
        )
    const groups = (await service.errorTab('t', queue, '24h')).groups
    assert.deepEqual(
      groups.map((g) => g.count),
      [2, 1, 1, 2, 2, 2, 2]
    )
    assert.ok(groups.some((g) => g.fp === 'Invalid `prisma.verdict.create()` invocation:'))
    assert.deepEqual(new Set(groups.map((g) => g.latest.maxAttempts)), new Set([1]))
    for (const { fp, count } of groups) {
      const res = await service.jobs('t', queue, {
        tab: 'failed',
        dir: 'desc',
        start: 0,
        pageSize: 10,
        filter: { err: fp },
        since: t - 1,
      })
      assert.deepEqual([res.total, res.fresh], [count, count], fp)
    }
  })
})

describe('schedulers tab', () => {
  test('next 24 hours: every-N runs on the grid, cron in its timezone, stopping at the limit and end date', () => {
    const HOUR = 3_600_000
    const from = Date.UTC(2026, 10, 25, 0, 0, 1) // one second past midnight UTC
    const day = from + 24 * HOUR
    // 00:15, 00:30, … 24:00 (the 24:00 run is inside the window because it starts 1 s late).
    assert.equal(upcomingRuns({ every: 15 * 60_000 }, from, day, 300).count, 96)
    // 10:00 in Berlin in November is 09:00 UTC.
    assert.deepEqual(upcomingRuns({ pattern: '0 10 * * *', tz: 'Europe/Berlin' }, from, day, 300).times, [
      Date.UTC(2026, 10, 25, 9),
    ])
    // 28 of 30 added: the 28th waits for its time, so 3 runs are left; once it is overdue it is
    // no longer ahead, and 2 more follow it, on the grid through it after the time a worker takes it.
    const lim = { every: HOUR, limit: 30, iterationCount: 28 }
    assert.equal(upcomingRuns({ ...lim, next: from + HOUR - 1 }, from, day, 300).count, 3)
    assert.deepEqual(upcomingRuns({ ...lim, next: from - 2 * HOUR + 7_000 }, from, day, 300).times, [
      from + 7_000,
      from + HOUR + 7_000,
    ])
    // A worker adds the next job while the clock is before the end date, so it runs once after it.
    assert.equal(upcomingRuns({ every: HOUR, next: from + 1, endDate: from + 5 * HOUR }, from, day, 300).count, 6)
    // Counted in full, not stopped at the listed or 5,000 runs: every 5 s and a cron each second.
    assert.equal(upcomingRuns({ every: 5_000, next: from + 1 }, from, day, 300).count, 17_280)
    assert.equal(upcomingRuns({ pattern: '* * * * * *' }, from, day, 300).count, 86_400)
    assert.equal(upcomingRuns({ pattern: '*/10 * 9-17 * * 1-5', tz: 'Asia/Kolkata' }, from, day, 300).count, 3_240)
    assert.equal(upcomingRuns({ pattern: '* * * * * *', limit: 10, iterationCount: 4 }, from, day, 300).count, 6)

    // Across the days clocks change, cron runs match cron-parser stepping through each one.
    for (const [pattern, tz, at] of [
      ['7 * * * *', 'Europe/Berlin', '2026-10-24T23:00:01Z'],
      ['*/20 * 2 * * *', 'America/New_York', '2026-03-08T04:30:00Z'],
      ['15,45 */2 * * *', 'Australia/Lord_Howe', '2026-04-04T14:31:07Z'],
      ['0 */7 * * * *', 'Europe/London', '2026-03-28T22:59:59Z'],
    ]) {
      const start = Date.parse(at)
      const it = CronExpressionParser.parse(pattern, { currentDate: new Date(start - 1), tz })
      const each: number[] = []
      for (let t = it.next().getTime(); t < start + 24 * HOUR; t = it.next().getTime()) each.push(t)
      const runs = upcomingRuns({ pattern, tz }, start, start + 24 * HOUR, 300)
      assert.deepEqual([runs.count, runs.times], [each.length, each.slice(0, 300)], `${pattern} in ${tz}`)
    }
  })

  test("reads the template and finds each scheduler's runs by job id", async () => {
    const name = 'scheds'
    const queue = new Queue(name, { connection: { url }, prefix })
    try {
      await queue.upsertJobScheduler(
        'sweep',
        { every: 60_000 },
        { name: 'trial-ending', data: { daysLeft: 3 }, opts: { attempts: 3 } }
      )
      await failedJob(
        name,
        'repeat:sweep:1000',
        { failedReason: 'SMTPError: 421 busy\nat x', processedOn: '5000', finishedOn: '5900' },
        5900
      )
      await failedJob(name, 'repeat:other:1000', { failedReason: 'nope' }, 6000)
      const res = await service.schedulers('t', name)
      const sweep = res.schedulers.find((s) => s.id === 'sweep')!
      assert.deepEqual(
        [sweep.name, sweep.every, sweep.data, sweep.opts.attempts],
        ['trial-ending', 60_000, { daysLeft: 3 }, 3]
      )
      assert.deepEqual(sweep.runs, [
        { id: 'repeat:sweep:1000', failed: true, at: 5900, duration: 900, reason: 'SMTPError: 421 busy' },
      ])
      // The Schedulers page lists it with its queue, and reads only queues that have schedulers.
      service.forgetQueues('t')
      const all = await service.allSchedulers('t')
      assert.deepEqual(
        all.schedulers.filter((s) => s.id === 'sweep').map((s) => [s.queue, s.runs.length]),
        [[name, 1]]
      )
      assert.ok(all.schedulers.every((s) => s.queue))
    } finally {
      await queue.close()
    }
  })
  test('a scheduler that ran its limit has ended: no next run and no upcoming runs', async () => {
    const name = 'sched-ended'
    const queue = new Queue(name, { connection: { url }, prefix })
    const worker = new Worker(name, async () => {}, { connection: { url }, prefix })
    try {
      await queue.upsertJobScheduler('twice', { every: 50, limit: 2 }, { opts: { removeOnComplete: true } })
      await queue.upsertJobScheduler('later', { every: 3_600_000, limit: 2, startDate: Date.now() + 3_600_000 })
      while ((await redis.hget(`${prefix}:${name}:repeat:twice`, 'ic')) !== '2' || (await queue.count()) > 1)
        await new Promise((r) => setTimeout(r, 20))
      await new Promise((r) => setTimeout(r, 100))
      const res = await service.schedulers('t', name)
      const twice = res.schedulers.find((s) => s.id === 'twice')!
      assert.deepEqual([twice.ended, twice.next, twice.upcomingCount], [true, undefined, 0])
      // The other's first job waits for its start date: it and the one after it are still to come.
      const later = res.schedulers.find((s) => s.id === 'later')!
      assert.deepEqual([later.ended, later.upcomingCount], [undefined, 2])
      assert.equal(res.total, 2)
    } finally {
      await worker.close()
      await queue.close()
    }
  })
})

describe('queue settings', () => {
  test('limits Bullship writes are recorded with who set them; a later write by the app no longer matches', async () => {
    const name = 'limits'
    const queue = new Queue(name, { connection: { url }, prefix })
    try {
      // BullMQ writes the queue's meta hash just after waitUntilReady resolves, without waiting for it.
      while (!(await redis.exists(`${prefix}:${name}:meta`))) await new Promise((r) => setTimeout(r, 10))
      let s = await service.queueSettings('t', name)
      assert.deepEqual([s.concurrency, s.rate, s.setFromBullship.concurrency], [null, null, undefined])

      await service.setLimit('t', name, { kind: 'concurrency', value: 20, by: 'sam' })
      await service.setLimit('t', name, { kind: 'rate', value: 50, duration: 1000, by: 'sam' })
      s = await service.queueSettings('t', name)
      assert.deepEqual([s.concurrency, s.rate], [20, { max: 50, duration: 1000 }])
      assert.equal(await queue.getGlobalConcurrency(), 20)
      assert.equal(s.setFromBullship.concurrency?.by, 'sam')

      // The app's code wins the next write; the record still says 20, so the tab says "your code".
      await queue.setGlobalConcurrency(8)
      s = await service.queueSettings('t', name)
      assert.deepEqual([s.concurrency, s.setFromBullship.concurrency?.value], [8, 20])

      await service.setLimit('t', name, { kind: 'rate', value: 0, by: 'sam' })
      s = await service.queueSettings('t', name)
      assert.deepEqual([s.rate, s.setFromBullship.rate], [null, undefined])
      assert.equal(await redis.hget(`${prefix}:${name}:meta`, 'max'), null)
    } finally {
      await queue.close()
      await redis.del(`bullship:settings:${prefix}:${name}`)
    }
  })
})

describe('job attempts', () => {
  test('stack traces align with the newest failed attempts when older ones were dropped', async () => {
    await failedJob(
      'attempts',
      '7',
      {
        atm: '3',
        opts: '{"attempts":3,"backoff":{"type":"exponential","delay":2000},"removeOnComplete":1000,"removeOnFail":{"age":86400}}',
        pb: 'email-7f9c',
        failedReason: 'third',
        stacktrace: JSON.stringify(['Error: second\n    at a', 'Error: third\n    at b']),
        parentKey: `${prefix}:users.onboard:9921`,
      },
      Date.now()
    )
    const detail = await service.jobDetail('t', 'attempts', '7')
    assert.deepEqual(
      detail.attempts.map((a) => [a.n, a.outcome, a.trace?.value.split('\n')[0], a.reason?.value]),
      [
        [1, 'failed', undefined, undefined],
        [2, 'failed', 'Error: second', undefined],
        [3, 'failed', 'Error: third', 'third'],
      ]
    )
    assert.equal(detail.maxAttempts, 3)
    assert.equal(detail.backoff, 'exponential · 2 s')
    assert.equal(detail.worker, 'email-7f9c')
    assert.deepEqual(detail.kept, { completed: '1,000', failed: 'up to 1 d' })
    assert.deepEqual(detail.parent, { queue: 'users.onboard', id: '9921' })
  })

  test('a job failed by BullMQ before 5 (attemptsMade, no atm) keeps its attempts and error', async () => {
    const at = Date.now()
    const legacy = {
      opts: '{"attempts":3}',
      attemptsMade: '3',
      processedOn: String(at - 10),
      finishedOn: String(at),
      failedReason: 'old boom',
      stacktrace: JSON.stringify(['Error: a', 'Error: b', 'Error: old boom']),
    }
    await failedJob('legacy', 'old', legacy, at)
    await redis.hdel(`${prefix}:legacy:old`, 'atm') // failedJob writes BullMQ 5's atm
    const detail = await service.jobDetail('t', 'legacy', 'old')
    assert.equal(detail.attemptsMade, 3)
    assert.deepEqual(
      detail.attempts.map((a) => [a.n, a.outcome, a.trace?.value, a.reason?.value]),
      [
        [1, 'failed', 'Error: a', undefined],
        [2, 'failed', 'Error: b', undefined],
        [3, 'failed', 'Error: old boom', 'old boom'],
      ]
    )
    assert.equal((await service.listJobs('t', 'legacy', 'failed', 0, 1)).jobs[0].attemptsMade, 3)
    // A failed job that never ran (a parent failed by its child) still shows its error.
    await failedJob('legacy', 'parent', { atm: '0', failedReason: 'child failed' }, at)
    const parent = await service.jobDetail('t', 'legacy', 'parent')
    assert.deepEqual(
      parent.attempts.map((a) => [a.outcome, a.reason?.value]),
      [['failed', 'child failed']]
    )
  })

  test('an active job whose lock expired (its worker died) is told apart from one a worker holds', async () => {
    const base = `${prefix}:locks:`
    for (const id of ['held', 'orphan']) {
      await redis.hset(`${base}${id}`, {
        name: 'job',
        data: '{}',
        opts: '{}',
        timestamp: '1',
        processedOn: '2',
        atm: '1',
      })
      await redis.lpush(`${base}active`, id)
    }
    await redis.set(`${base}held:lock`, 'token', 'PX', 30_000)
    assert.equal((await service.jobDetail('t', 'locks', 'held')).lockExpired, undefined)
    assert.equal((await service.jobDetail('t', 'locks', 'orphan')).lockExpired, true)
    const rows = (await service.listJobs('t', 'locks', 'active', 0, 10)).jobs
    assert.deepEqual(
      rows.map((j) => [j.id, j.lockExpired]),
      [
        ['orphan', true],
        ['held', undefined],
      ]
    )
  })

  test('earlier attempts get their times from the event stream, newest first; stalls and other jobs are skipped', async () => {
    const t0 = Date.now() - 60_000
    const events = `${prefix}:timed:events`
    const ev = (ms: number, event: string, jobId: string, ...more: string[]) =>
      redis.xadd(events, `${ms}-*`, 'event', event, 'jobId', jobId, ...more)
    await ev(t0, 'added', '5')
    await ev(t0 + 1_000, 'active', '5', 'prev', 'waiting') // stalls: BullMQ writes waiting, then stalled
    await ev(t0 + 2_000, 'waiting', '5', 'prev', 'active')
    await ev(t0 + 2_000, 'stalled', '5')
    await ev(t0 + 3_000, 'active', '5', 'prev', 'waiting') // attempt 1, retried without backoff
    await ev(t0 + 3_500, 'active', '6', 'prev', 'waiting') // another job
    await ev(t0 + 3_600, 'progress', '5', 'data', '50')
    await ev(t0 + 4_000, 'waiting', '5', 'prev', 'active')
    await ev(t0 + 5_000, 'failed', '6')
    await ev(t0 + 9_000, 'active', '5', 'prev', 'waiting') // attempt 2, retried with backoff
    await ev(t0 + 9_250, 'delayed', '5')
    await ev(t0 + 20_000, 'active', '5', 'prev', 'waiting') // attempt 3, also on the job hash
    await ev(t0 + 20_100, 'failed', '5')
    await ev(t0 + 20_100, 'retries-exhausted', '5')
    await failedJob(
      'timed',
      '5',
      { atm: '3', timestamp: String(t0), processedOn: String(t0 + 20_000), finishedOn: String(t0 + 20_100) },
      t0 + 20_100
    )
    const times = (d: JobDetail) =>
      d.attempts.map((a) => [a.n, a.startedAt && a.startedAt - t0, a.finishedAt && a.finishedAt - t0])
    let detail = await service.jobDetail('t', 'timed', '5')
    assert.deepEqual(times(detail), [
      [1, 3_000, 4_000],
      [2, 9_000, 9_250],
      [3, 20_000, 20_100],
    ])
    assert.equal(detail.eventStream, undefined)

    // With fewer entries read than reach back to attempt 1, attempt 2 still gets its own times.
    const cap = LIMITS.maxEventScan
    LIMITS.maxEventScan = 6
    try {
      detail = await service.jobDetail('t', 'timed', '5')
    } finally {
      LIMITS.maxEventScan = cap
    }
    assert.deepEqual(times(detail), [
      [1, undefined, undefined],
      [2, 9_000, 9_250],
      [3, 20_000, 20_100],
    ])
    assert.deepEqual(detail.eventStream, { since: t0, maxLen: 10_000, cutShort: true })
  })

  test("a real retry without backoff keeps the first attempt's times", async () => {
    const name = 'retry-now'
    const queue = new Queue(name, { connection: { url }, prefix })
    const worker = new Worker(
      name,
      async (job) => {
        if (job.attemptsMade === 0) throw new Error('first try fails')
      },
      { connection: { url }, prefix }
    )
    try {
      const job = await queue.add('once-more', {}, { attempts: 2 })
      while ((await job.getState()) !== 'completed') await new Promise((r) => setTimeout(r, 20))
      const detail = await service.jobDetail('t', name, job.id!)
      const [first, second] = detail.attempts
      assert.equal(first.outcome, 'failed')
      assert.ok(
        first.startedAt && first.finishedAt && first.finishedAt <= second.startedAt!,
        JSON.stringify(detail.attempts)
      )
    } finally {
      await worker.close()
      await queue.close()
    }
  })
})

describe('workers and writes', () => {
  test('counts connected BullMQ workers per queue, ignoring Queue clients; the Workers tab credits runs by processedBy', async () => {
    const name = 'with-worker'
    const queue = new Queue(name, { connection: { url }, prefix })
    await queue.waitUntilReady()
    const worker = new Worker(
      name,
      async (job) => {
        if (job.data.fail) throw new Error('nope')
      },
      { connection: { url }, prefix, name: 'w-a' }
    )
    await worker.waitUntilReady()
    // A run by a worker that has since gone away: it isn't credited to w-a.
    await failedJob(
      name,
      'gone',
      { failedReason: 'old', pb: 'w-old', finishedOn: String(Date.now() - 60_000) },
      Date.now() - 60_000
    )
    await queue.addBulk([
      { name: 'a', data: {} },
      { name: 'b', data: {} },
      { name: 'c', data: { fail: true } },
    ])
    try {
      service.forgetQueues('t')
      await new Promise((r) => setTimeout(r, 5_100)) // CLIENT LIST results are shared for 5 s
      const res = await service.listQueues('t', { page: 1, pageSize: 100, search: name })
      assert.equal(res.queues.find((q) => q.name === name)?.workers, 1)
      // Runs by a worker whose name has a space: Redis refuses it as a client name, so no row has it.
      for (const id of ['s1', 's2']) await failedJob(name, id, { failedReason: 'x', pb: 'w b' }, Date.now())
      const tab = await service.workerTab('t', name)
      assert.equal(tab.processed, 5, 'every run in the span, whoever ran it')
      assert.deepEqual(tab.uncounted, [{ name: 'w b', runs: 2 }])
      assert.deepEqual(
        tab.workers.map((w) => [
          w.name,
          w.named,
          w.addrs.length,
          w.completed,
          w.failed,
          w.blocks.reduce((n, b) => n + b.completed + b.failed, 0),
        ]),
        [['w-a', true, 1, 2, 1, 3]]
      )
    } finally {
      await worker.close()
      await queue.close()
    }
  })

  test('writes use the shared client without closing it', async () => {
    await failedJob('writes', '1', { failedReason: 'boom' }, Date.now())
    const client = await pool.get('t')
    await service.mutate('t', 'writes', async (q) => {
      const job = await q.getJob('1')
      await job!.retry('failed')
    })
    assert.equal(client.status, 'ready')
    assert.equal(await pool.get('t'), client)
    assert.equal(pool.openClients(), 1)
    assert.equal(await redis.zscore(`${prefix}:writes:failed`, '1'), null)
  })
})

describe('health', () => {
  const counts = {
    waiting: 0,
    active: 0,
    delayed: 0,
    prioritized: 0,
    'waiting-children': 0,
    paused: 0,
    completed: 0,
    failed: 0,
  }
  const q = (over: object) => ({
    name: 'q',
    isPaused: false,
    counts,
    workers: 1,
    recent: { completed: 100, failed: 0 },
    ...over,
  })

  test('waiting jobs with no workers is the worst state, unless paused or workers are unknown', () => {
    assert.equal(healthOf(q({ workers: 0, counts: { ...counts, waiting: 3 } })).tone, 'danger')
    assert.equal(healthOf(q({ workers: 0, isPaused: true, counts: { ...counts, waiting: 3 } })).tone, 'paused')
    assert.equal(healthOf(q({ workers: null, counts: { ...counts, waiting: 3 } })).tone, 'success')
  })

  test('verdict words: paused beats a spike, stalled needs known workers, few failures are degraded', () => {
    const word = (over: object) => {
      const base = q(over) as Parameters<typeof healthOf>[0]
      return verdictOf({ ...base, health: healthOf(base) }).word
    }
    const spike = { recent: { completed: 10, failed: 60 } }
    assert.equal(word({ ...spike, isPaused: true }), 'Paused')
    assert.equal(word(spike), 'Failing')
    assert.equal(word({ workers: 0, counts: { ...counts, waiting: 5 } }), 'Stalled')
    assert.equal(word({ workers: null, counts: { ...counts, waiting: 5 } }), 'Healthy')
    assert.equal(word({ recent: { completed: 100, failed: 3 } }), 'Degraded')
    assert.equal(word({ recent: { completed: 0, failed: 0 } }), 'Idle')
    assert.equal(word({ recent: { completed: 0, failed: 0 }, counts: { ...counts, waiting: 2 } }), 'Healthy')
  })

  test('a spike is 50+ failures, or 10+ that are over 20% of finished jobs', () => {
    assert.equal(healthOf(q({ recent: { completed: 10_000, failed: 50 } })).tone, 'danger')
    assert.equal(healthOf(q({ recent: { completed: 30, failed: 10 } })).tone, 'danger')
    assert.equal(healthOf(q({ recent: { completed: 40, failed: 10 } })).tone, 'warning')
    assert.equal(healthOf(q({ recent: { completed: 0, failed: 9 } })).tone, 'warning')
  })

  test('a queue already in a spike leaves it only below 15%, so it does not flicker at the line', () => {
    const nearLine = q({ recent: { completed: 45, failed: 10 } }) // 18%
    assert.equal(healthOf(nearLine).tone, 'warning')
    assert.equal(healthOf(nearLine, true).tone, 'danger')
    assert.equal(healthOf(q({ recent: { completed: 60, failed: 10 } }), true).tone, 'warning') // 14%
  })
})

describe('dismissing from Needs attention', () => {
  test('a dismissal holds through a milder problem and ends when the queue gets worse, changes or recovers', () => {
    const verdicts: Record<string, QueueVerdict> = {
      Stalled: { word: 'Stalled', rank: 0, attention: true },
      Failing: { word: 'Failing', rank: 0, attention: true },
      Degraded: { word: 'Degraded', rank: 1, attention: true },
      Healthy: { word: 'Healthy', rank: 2, attention: false },
    }
    const v = (word: string) => verdicts[word]
    const failing = { word: 'Failing' as const, at: 0 }
    assert.equal(stillDismissed(failing, v('Failing')), true)
    assert.equal(stillDismissed(failing, v('Degraded')), true)
    assert.equal(stillDismissed(failing, v('Stalled')), false)
    assert.equal(stillDismissed(failing, v('Healthy')), false)
    assert.equal(stillDismissed({ word: 'Degraded', at: 0 }, v('Failing')), false)
  })

  test('a dismissed queue leaves the attention list for everyone until it recovers, and stays back after', async () => {
    const name = 'dq'
    const queue = new Queue(name, { connection: redis, prefix })
    await queue.add('j', {})
    const attention = async () => {
      service.forgetQueues('t')
      return service.listQueues('t', { page: 1, pageSize: 50, filter: 'attention', dismissals: true, names: [name] })
    }
    assert.deepEqual(
      (await attention()).queues.map((q) => q.name),
      [name]
    ) // stalled: waiting, no workers
    service.forgetQueues('t')
    assert.equal((await service.setDismissed('t', name, true, 'Sam'))?.word, 'Stalled')
    const hidden = await attention()
    assert.deepEqual(hidden.queues, [])
    assert.equal(hidden.dismissed?.[name]?.by, 'Sam')
    await queue.drain()
    assert.equal((await attention()).dismissed?.[name], undefined) // idle: the dismissal ended
    await queue.add('j', {})
    assert.deepEqual(
      (await attention()).queues.map((q) => q.name),
      [name]
    ) // stalled again shows
    await queue.close()
  })
})

describe('queue grouping', () => {
  const counts = {
    waiting: 0,
    active: 0,
    delayed: 0,
    prioritized: 0,
    'waiting-children': 0,
    paused: 0,
    completed: 0,
    failed: 0,
  }
  const row = (name: string, failed = 0) => {
    const base = { name, isPaused: false, counts, workers: 1, recent: { completed: 100, failed }, day: null }
    return { ...base, health: healthOf(base) }
  }
  const rows = [row('a.x'), row('b.ok1'), row('b.bad', 3), row('b.ok2'), row('c.solo'), row('plain'), row('a.y')]
  const fleet = rows.map((r) => r.name)
  const shape = (gs: ReturnType<typeof groupQueues>) => gs.map((g) => [g.key, g.open, g.rows.map((r) => r.name)])

  test('groups of one and names without the separator go to Other, last; problem groups open with every queue', () => {
    assert.deepEqual(shape(groupQueues(fleet, rows, DEFAULT_GROUPING)), [
      ['b', true, ['b.ok1', 'b.bad', 'b.ok2']],
      ['a', false, []],
      [null, false, []],
    ])
  })

  test('the detected separator is the one the names share, not just any character in them', () => {
    // Hyphens appear in every name, but only the colon puts queues into groups of two or more.
    assert.equal(detectSep(['billing:charge-card', 'billing:refund-card', 'mail:send-now', 'mail:bounce-in']), ':')
    assert.equal(detectSep(['email-send', 'email-bounce', 'sms-send', 'sms-retry', 'cleanup']), '-')
    // One group is no convention: fall back to the dot.
    assert.equal(detectSep(['eu_billing', 'eu_mail', 'heartbeat']), '.')
    assert.equal(detectSep(['a/b/x', 'a/b/y', 'a/c/z', 'a/c/w'], 2), '/')
  })

  test('throughput is the last 5 full minutes per minute: it sorts and sums by that, without metrics last', () => {
    const spark = (completed: number[], failed = completed.map(() => 0)) => ({ completed, failed })
    const minutes = (recent: number[]) => [...Array(30 - recent.length).fill(0), ...recent]
    // Busy 25 minutes ago and quiet since: more jobs in 30 minutes, but none now.
    const burst = { ...row('a.burst'), spark: spark([100, ...Array(29).fill(0)]) }
    const steady = { ...row('a.steady'), spark: spark(minutes([2, 2, 2, 2, 2]), minutes([0, 0, 0, 0, 1])) }
    const none: QueueSummary = row('b.none')
    assert.equal(throughputOf(steady), 2.2)
    assert.equal(throughputOf(burst), 0)
    assert.equal(throughputOf(none), null)
    const names = (qs: QueueSummary[]) => qs.map((q) => q.name)
    assert.deepEqual(names(sortQueues([burst, none, steady], 'throughput', 'desc')), ['a.steady', 'a.burst', 'b.none'])
    assert.deepEqual(names(sortQueues([steady, none, burst], 'throughput', 'asc')), ['a.burst', 'a.steady', 'b.none'])
    const sums = (qs: QueueSummary[]) =>
      groupQueues(names(qs), qs, DEFAULT_GROUPING).map((g) => [g.key, g.sums.throughput])
    assert.deepEqual(sums([burst, steady, none, row('b.none2')]), [
      ['a', 2.2],
      ['b', null],
    ])
  })

  test('a flip closes a problem group and opens a healthy one', () => {
    const gs = groupQueues(fleet, rows, DEFAULT_GROUPING, new Set(['b', 'a']))
    assert.deepEqual(shape(gs).slice(0, 2), [
      ['b', false, []],
      ['a', true, ['a.x', 'a.y']],
    ])
  })
})

describe('flows', () => {
  const node = (over: Partial<FlowNode>): FlowNode => ({
    queue: 'q',
    id: '1',
    name: 'n',
    state: 'completed',
    timestamp: 0,
    attemptsMade: 1,
    delay: 0,
    depth: 1,
    parent: 0,
    failParent: false,
    letsParentGoOn: false,
    ...over,
  })
  const root = node({ id: 'root', state: 'waiting-children', depth: 0, parent: -1 })
  test('a parent waiting on a child that is out of attempts is blocked, unless an option lets it go on', () => {
    const failed = node({ id: 'c', state: 'failed', attemptsMade: 3, maxAttempts: 3 })
    assert.equal(summarizeFlow([root, node({ id: 'a' }), failed]).status, 'blocked')
    assert.equal(summarizeFlow([root, failed]).culprit?.id, 'c')
    // Attempts left: BullMQ will retry it, so the flow is still running.
    assert.equal(summarizeFlow([root, { ...failed, attemptsMade: 2 }]).status, 'running')
    assert.equal(summarizeFlow([root, { ...failed, letsParentGoOn: true }]).status, 'running')
    // A failed root names the child whose failParentOnFailure failed it.
    const failedRoot = { ...root, state: 'failed' as const }
    const out = summarizeFlow([failedRoot, { ...failed, failParent: true }])
    assert.deepEqual([out.status, out.culprit?.id, out.children.failed], ['failed', 'c', 1])
  })

  test('a fan-out group: its failed child blocks the parent, its queue counts, and a deferred failure fails the root', () => {
    const group = { queue: 'kids', name: '', count: 2000, done: 1999, running: 0, failed: 1 }
    const bad = { ...node({ id: 'k-1999', queue: 'kids', state: 'failed', attemptsMade: 1 }) }
    const wide = summarizeFlow([{ ...root, groups: [{ ...group, waitsOn: bad }] }])
    assert.deepEqual([wide.status, wide.culprit?.id, wide.queues], ['blocked', 'k-1999', ['q', 'kids']])
    // Children not read have no queue: they don't add one.
    assert.deepEqual(summarizeFlow([{ ...root, groups: [{ ...group, queue: '', failed: 0 }] }]).queues, ['q'])
    // Children done, waiting for a worker, with a child that had failParentOnFailure: failed already.
    const doomed = summarizeFlow([
      { ...root, state: 'waiting', deferredFailure: 'child bull:q:c failed' },
      node({ id: 'c', state: 'failed', failParent: true }),
    ])
    assert.deepEqual([doomed.status, doomed.rootState, doomed.culprit?.id], ['failed', 'waiting', 'c'])
  })

  test('the Flows page finds parents waiting for a worker, and reads a bounded number of a big parent’s children', async () => {
    const base = `${prefix}:fq:`
    const t = Date.now() - 60_000
    await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
    // A parent whose children are done waits in the wait list, not in waiting-children.
    await redis.hset(`${base}ready`, { name: 'ready', data: '{}', opts: '{}', timestamp: t })
    await redis.hset(`${base}ready:processed`, `${base}kid`, '1')
    await redis.hset(`${base}kid`, { name: 'kid', data: '{}', opts: '{}', timestamp: t, parentKey: `${base}ready` })
    await redis.zadd(`${base}completed`, t, 'kid')
    await redis.rpush(`${base}wait`, 'ready')
    // A big parent: more children than one read takes.
    await redis.hset(`${base}big`, { name: 'big', data: '{}', opts: '{}', timestamp: t })
    await redis.zadd(`${base}waiting-children`, t, 'big')
    const many = LIMITS.flowGroupRead + 500
    await redis.sadd(`${base}big:dependencies`, ...Array.from({ length: many }, (_, i) => `${base}b${i}`))

    // Earlier tests found the queues before this one existed.
    service.forgetQueues('t')
    const { flows } = await service.flows('t', 50)
    const ready = flows.find((f) => f.id === 'ready')
    assert.deepEqual([ready?.status, ready?.rootState], ['running', 'waiting'])
    const { nodes } = await service.flow('t', 'fq', 'big')
    const groups = nodes[0].groups ?? []
    assert.equal(
      groups.reduce((n, g) => n + g.count, 0),
      many
    )
    assert.equal(groups.find((g) => g.queue === '')?.count, 500)
  })

  test('a flow lists each parent’s children by when they started, then the rest by when they were added', async () => {
    const base = `${prefix}:fo:`
    const t = Date.now() - 60_000
    const job = async (id: string, fields: Record<string, number | string>, list?: string) => {
      await redis.hset(`${base}${id}`, { name: id, data: '{}', opts: '{}', timestamp: t, ...fields })
      if (list === 'active') await redis.lpush(`${base}active`, id)
      else if (list) await redis.zadd(`${base}${list}`, t, id)
    }
    const parentOf = (id: string) => ({ parentKey: `${base}${id}`, parent: JSON.stringify({ id, queueKey: 'fo' }) })
    await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000')
    await job('root', {}, 'waiting-children')
    // Redis hands back the unfinished children first and the finished ones in the order they
    // finished: neither is the order they ran in.
    await job('queued-2', { ...parentOf('root'), timestamp: t + 20 })
    await job('queued-1', { ...parentOf('root'), timestamp: t + 10 })
    await job('running', { ...parentOf('root'), processedOn: t + 200 }, 'active')
    await job('sub', parentOf('root'), 'waiting-children')
    await job('sub-a', { ...parentOf('sub'), processedOn: t + 50, finishedOn: t + 60 }, 'completed')
    await job('late', { ...parentOf('root'), processedOn: t + 300, finishedOn: t + 400 }, 'completed')
    await job('early', { ...parentOf('root'), processedOn: t + 100, finishedOn: t + 500 }, 'completed')
    await redis.sadd(`${base}root:dependencies`, ...['queued-2', 'queued-1', 'running', 'sub'].map((id) => base + id))
    await redis.hset(`${base}root:processed`, `${base}late`, '1', `${base}early`, '1')
    await redis.hset(`${base}sub:processed`, `${base}sub-a`, '1')

    const { nodes } = await service.flow('t', 'fo', 'root')
    // The sub-flow started when its first child did; steps not started yet follow in added order.
    assert.deepEqual(
      nodes.map((n) => [n.id, n.parent === -1 ? null : nodes[n.parent].id]),
      [
        ['root', null],
        ['sub', 'root'],
        ['sub-a', 'sub'],
        ['early', 'root'],
        ['running', 'root'],
        ['late', 'root'],
        ['queued-1', 'root'],
        ['queued-2', 'root'],
      ]
    )
  })
})

describe('Prometheus', () => {
  test('reports every queue with counts, totals only when metrics exist, and the oldest waiting age', async () => {
    const now = Date.now()
    const a = `${prefix}:prom-a:`
    const b = `${prefix}:prom"b:`
    await redis.hset(`${a}meta`, 'paused', '1')
    // New jobs are pushed on the left: "old" (added 90 s ago) is the oldest, at the right end.
    await redis.rpush(`${a}wait`, 'new', 'old')
    await redis.hset(`${a}old`, 'timestamp', String(now - 90_000))
    await redis.hset(`${a}new`, 'timestamp', String(now - 1_000))
    await redis.zadd(`${a}failed`, now, 'f1', now, 'f2')
    await redis.hset(`${a}metrics:completed`, 'count', '1234')
    await redis.hset(`${a}metrics:failed`, 'count', '7')
    await redis.hset(`${b}meta`, 'opts.maxLenEvents', '10000')

    const text = await prometheusText(new QueueService(pool), ['t', 'missing'])
    const line = (start: string) => text.split('\n').find((l) => l.startsWith(start))
    const value = (start: string) => Number(line(start)?.split(' ').pop())

    assert.equal(value('bullmq_job_count{connection="t",queue="prom-a",state="waiting"}'), 2)
    assert.equal(value('bullmq_job_count{connection="t",queue="prom-a",state="failed"}'), 2)
    assert.equal(value('bullmq_job_completed_total{connection="t",queue="prom-a"}'), 1234)
    assert.equal(value('bullmq_job_failed_total{connection="t",queue="prom-a"}'), 7)
    assert.equal(value('bullship_queue_paused{connection="t",queue="prom-a"}'), 1)
    const age = value('bullship_queue_oldest_waiting_seconds{connection="t",queue="prom-a"}')
    assert.ok(age >= 90 && age < 100, `oldest waiting age ${age}`)
    // A quote in a queue name is escaped; a queue without worker metrics has no totals.
    assert.equal(value('bullmq_job_count{connection="t",queue="prom\\"b",state="waiting"}'), 0)
    assert.equal(line('bullmq_job_completed_total{connection="t",queue="prom\\"b"}'), undefined)
    assert.equal(value('bullship_queue_oldest_waiting_seconds{connection="t",queue="prom\\"b"}'), 0)
    // An unknown or unreachable connection reads as down instead of failing the scrape.
    assert.equal(value('bullship_connection_up{connection="t"}'), 1)
    assert.equal(value('bullship_connection_up{connection="missing"}'), 0)
    assert.equal(text.match(/^# TYPE bullmq_job_count gauge$/gm)?.length, 1)
  })

  test('the queue page, the alert metric and Prometheus agree on the oldest waiting job and the backlog growth', async () => {
    const now = Date.now()
    const opened: Queue[] = []
    const add = async (queue: string, ageMs: number, opts: Parameters<Queue['add']>[2] = {}, n = 1) => {
      let q = opened.find((x) => x.name === queue)
      if (!q) opened.push((q = new Queue(queue, { connection: redis, prefix })))
      for (let i = 0; i < n; i++) {
        const job = await q.add('j', {}, opts)
        await redis.hset(`${prefix}:${queue}:${job.id}`, 'timestamp', String(now - ageMs))
      }
    }
    // Only prioritized jobs: the oldest is behind newer jobs of a higher priority.
    await add('old-prio', 60_000, { priority: 1 }, 2)
    await add('old-prio', 7_200_000, { priority: 7 })
    await add('old-prio', 120_000, { priority: 1 })
    // Plain jobs from 2 h ago, then more lifo jobs than the tail read covers.
    await add('old-lifo', 7_200_000, {}, 3)
    await add('old-lifo', 30_000, { lifo: true }, 40)
    // Only lifo jobs: the first one added is at the left end.
    await add('all-lifo', 3_600_000, { lifo: true })
    await add('all-lifo', 10_000, { lifo: true }, 20)
    // Delayed by 10 min, added 10 min 30 s ago: it has waited 30 s, not 10 min.
    await add('was-delayed', 630_000, { delay: 600_000 })
    await (await opened.at(-1)!.getJob('1'))!.promote()
    // 30 jobs all added 10 min ago and nothing since: not growing.
    await add('static', 600_000, {}, 30)

    const expected: Record<string, number> = {
      'old-prio': 7_200,
      'old-lifo': 7_200,
      'all-lifo': 3_600,
      'was-delayed': 30,
      static: 600,
    }
    const names = Object.keys(expected)
    const { values } = await service.alertReadings('t', 'oldest', names, 60_000)
    const text = await prometheusText(new QueueService(pool), ['t'])
    for (const name of names) {
      const close = (s: number, what: string) => assert.ok(Math.abs(s - expected[name]) <= 5, `${name} ${what}: ${s} s`)
      const d = await service.queueDetail('t', name)
      close((d.generatedAt - d.backlog.oldestWaitingAt!) / 1000, 'page')
      close(values.get(name)!, 'alert')
      const line = text
        .split('\n')
        .find((l) => l.startsWith(`bullship_queue_oldest_waiting_seconds{connection="t",queue="${name}"}`))
      close(Number(line?.split(' ').pop()), 'Prometheus')
    }
    const still = await service.queueDetail('t', 'static')
    assert.equal(still.backlog.addedPerMin, 0)
    assert.ok(Math.abs(still.backlog.lastAddedAt! - (now - 600_000)) < 1000)

    // 200 jobs arriving within a few seconds is far more than 50 a minute, the sample size.
    const fast = new Queue('fast', { connection: redis, prefix })
    opened.push(fast)
    for (let i = 0; i < 4; i++) {
      await fast.addBulk(Array.from({ length: 50 }, () => ({ name: 'f', data: {} })))
      await new Promise((r) => setTimeout(r, 250))
    }
    const rate = (await service.queueDetail('t', 'fast')).backlog.addedPerMin!
    assert.ok(rate > 2_000, `fast backlog grows by ${rate} a minute`)
    for (const q of opened) await q.close()
  })
})

describe('alert readings', () => {
  test('stalled jobs are counted per queue across batches of event streams', async () => {
    // 11 queues over batches of 8: queue i has i stalled events in the window and one older one.
    const now = Date.now()
    const names = Array.from({ length: 11 }, (_, i) => `stall${i}`)
    for (const [i, q] of names.entries()) {
      await redis.xadd(`${prefix}:${q}:events`, `${now - 3_600_000}-0`, 'event', 'stalled', 'jobId', 'old')
      for (let n = 0; n < i; n++) await redis.xadd(`${prefix}:${q}:events`, '*', 'event', 'stalled', 'jobId', String(n))
      await redis.xadd(`${prefix}:${q}:events`, '*', 'event', 'completed', 'jobId', 'x')
    }
    const { values } = await service.alertReadings('t', 'stalled', names, 60_000)
    assert.deepEqual(
      names.map((q) => values.get(q)),
      names.map((_, i) => i)
    )
  })
})

test('the queue list shows a new job on a quiet queue at the first refresh after its event', async () => {
  const q = new Queue('lq', { connection: redis, prefix })
  const waiting = async () => {
    const res = await service.listQueues('t', { page: 1, pageSize: 100, search: 'lq' })
    return res.queues.find((r) => r.name === 'lq')?.counts.waiting
  }
  const pause = () => new Promise((r) => setTimeout(r, 2_100))
  try {
    await q.add('a', {})
    service.forgetQueues('t')
    assert.equal(await waiting(), 1)
    // Read again with nothing new, it is quiet: the next refresh only asks Redis whether it changed.
    await pause()
    assert.equal(await waiting(), 1)
    await pause()
    assert.equal(await waiting(), 1)
    await q.add('b', {})
    await pause()
    assert.equal(await waiting(), 2)
  } finally {
    await q.close()
  }
})

describe('queue discovery', () => {
  test('a queue made after discovery is listed once it is opened, without another SCAN; a missing one is not', async () => {
    const fresh = new QueueService(pool)
    await redis.hset(`${prefix}:disc-old:meta`, 'opts.maxLenEvents', '10000')
    assert.ok((await fresh.listNames('t')).names.includes('disc-old'))
    await redis.hset(`${prefix}:disc-new:meta`, 'opts.maxLenEvents', '10000')
    assert.ok(!(await fresh.listNames('t')).names.includes('disc-new'), 'names are not rediscovered on every call')
    await fresh.queueDetail('t', 'disc-new')
    await assert.rejects(fresh.queueDetail('t', 'disc-missing'), /Queue not found/)
    const { names } = await fresh.listNames('t')
    assert.ok(names.includes('disc-new') && names.includes('disc-old') && !names.includes('disc-missing'))
    assert.deepEqual(names, [...names].sort())
  })
})

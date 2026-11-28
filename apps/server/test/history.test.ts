// Integration tests for metrics history against a real Redis (REDIS_URL, default redis://localhost:6379).
// Jobs are written the way BullMQ stores them, and the sampler runs at chosen times.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Redis } from 'ioredis'
import { HistoryService } from '../src/history.ts'
import { QueueService } from '../src/queues.ts'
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
  extra: { delay?: number; atm?: number } = {}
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
  })
  await redis.zadd(`${base}completed`, finishedOn, id)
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

  const h = history.queue('t', 'h', '1h', m0 + 4 * minute)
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

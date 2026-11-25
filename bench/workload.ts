// A small live workload for demos: workers with metrics on, a failure spike on one queue,
// and a queue with jobs but no workers, so health, sparklines and top errors have data.
//   node bench/workload.ts
import { MetricsTime, Queue, Worker } from 'bullmq'
import { Redis } from 'ioredis'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const conn = () => new Redis(url, { maxRetriesPerRequest: null })

const plans = [
  { name: 'email.send', failRate: 0.6, perMin: 40, err: (i: number) => `SMTPError: 421 4.7.0 Too many concurrent connections (user-${i}@example.com)` },
  { name: 'webhooks.deliver', failRate: 0.05, perMin: 30, err: (i: number) => `TimeoutError: Target did not respond within 10000 ms (hook ${i}12345)` },
  { name: 'billing.charge', failRate: 0, perMin: 10, err: () => '' },
  { name: 'media.transcode', failRate: 0, perMin: 8, err: () => '', noWorker: true },
  { name: 'reports.nightly', failRate: 0, perMin: 0, err: () => '' },
]

for (const plan of plans) {
  const queue = new Queue(plan.name, { connection: conn() })
  await queue.waitUntilReady()
  if (plan.name === 'reports.nightly') await queue.upsertJobScheduler('nightly', { pattern: '0 2 * * *' }, { name: 'nightly-rollup' })
  if (!plan.noWorker) {
    new Worker(
      plan.name,
      async (job) => {
        await job.log(`start ${job.id}`)
        if (Math.random() < plan.failRate) throw new Error(plan.err(job.data.i))
        return { ok: true }
      },
      { connection: conn(), name: `${plan.name}-w1`, metrics: { maxDataPoints: MetricsTime.ONE_WEEK }, concurrency: 5 }
    )
  }
  let i = 0
  if (plan.perMin) {
    setInterval(() => {
      const n = i++
      queue.add('job', { i: n, user: `user-${n}@example.com` }, { removeOnComplete: 500, removeOnFail: 2000, ...(plan.name === 'email.send' ? { attempts: 3, backoff: { type: 'exponential', delay: 1000 } } : {}) })
    }, 60_000 / plan.perMin)
  }
}
console.log('workload running')

// Seeds Redis with BullMQ queues for demos and benchmarks.
//   node bench/seed.ts [queues=20] [jobsPerQueue=2000] [payloadBytes=2048]
// Produces waiting, delayed, prioritized, completed and failed jobs, logs, and a scheduler.
import { Queue, Worker } from 'bullmq'
import { Redis } from 'ioredis'

const [queues = 20, jobsPerQueue = 2000, payloadBytes = 2048] = process.argv.slice(2).map(Number)
const url = process.env.REDIS_URL || 'redis://localhost:6379'
const connection = new Redis(url, { maxRetriesPerRequest: null })
const padding = 'x'.repeat(payloadBytes)
const names = ['send-email', 'resize-image', 'sync-crm', 'charge-card', 'build-report']

for (let q = 0; q < queues; q++) {
  const name = `queue-${String(q).padStart(4, '0')}`
  const queue = new Queue(name, { connection })
  const failCount = Math.floor(jobsPerQueue * 0.3)
  const doneCount = Math.floor(jobsPerQueue * 0.3)

  // Jobs that a worker will finish: failures first, then successes.
  const toProcess = []
  for (let i = 0; i < failCount + doneCount; i++) {
    toProcess.push({
      name: names[i % names.length],
      data: { i, user: `user-${i}@example.com`, fail: i < failCount, padding },
      opts: { attempts: 1, removeOnComplete: false, removeOnFail: false },
    })
  }
  for (let i = 0; i < toProcess.length; i += 500) await queue.addBulk(toProcess.slice(i, i + 500))

  const worker = new Worker(
    name,
    async (job) => {
      await job.log(`processing ${job.name} #${job.data.i}`)
      if (job.data.fail) throw new Error(`Upstream returned 502 for ${job.data.user}`)
      return { ok: true, at: Date.now() }
    },
    { connection: new Redis(url, { maxRetriesPerRequest: null }), concurrency: 100, autorun: true }
  )
  await new Promise<void>((resolve) => {
    const check = setInterval(async () => {
      const counts = await queue.getJobCounts('completed', 'failed')
      if (counts.completed + counts.failed >= toProcess.length) {
        clearInterval(check)
        resolve()
      }
    }, 100)
  })
  await worker.close()

  // Jobs left pending: waiting, delayed, prioritized.
  const pending = []
  const rest = jobsPerQueue - toProcess.length
  for (let i = 0; i < rest; i++) {
    const kind = i % 3
    pending.push({
      name: names[i % names.length],
      data: { i, user: `user-${i}@example.com`, padding },
      opts: kind === 1 ? { delay: 3_600_000 + i } : kind === 2 ? { priority: 1 + (i % 5) } : {},
    })
  }
  for (let i = 0; i < pending.length; i += 500) await queue.addBulk(pending.slice(i, i + 500))
  if (q % 4 === 0) await queue.upsertJobScheduler('nightly', { pattern: '0 2 * * *' }, { name: 'nightly-rollup' })
  if (q % 5 === 0) await queue.pause()
  await queue.close()
  process.stdout.write(`\rseeded ${q + 1}/${queues}`)
}
process.stdout.write('\n')
await connection.quit()
process.exit(0)

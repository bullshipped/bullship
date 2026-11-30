// Starts Bullship from this checkout for the browser tests, on a fresh data directory and a Redis
// key prefix of its own, after seeding a few queues the way an app using BullMQ fills them:
//   email.send      failed welcome jobs, completed receipts, one delayed job
//   reports.daily   waiting jobs and no worker
// PORT, REDIS_URL and BULLSHIP_PREFIX come from playwright.config.ts, as do the other BULLSHIP_*.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Queue, Worker } from 'bullmq'
import { Redis } from 'ioredis'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = process.env.BULLSHIP_PREFIX!
const connection = new Redis(url, { maxRetriesPerRequest: null })

let cursor = '0'
do {
  const [next, keys] = await connection.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 1000)
  cursor = next
  if (keys.length) await connection.del(...keys)
} while (cursor !== '0')

const email = new Queue('email.send', { connection, prefix })
const reports = new Queue('reports.daily', { connection, prefix })
for (let i = 1; i <= 6; i++) await email.add('welcome', { to: `user${i}@example.com` }, { attempts: 1 })
for (let i = 1; i <= 4; i++) await email.add('receipt', { to: `buyer${i}@example.com`, total: i * 10 })
const worker = new Worker(
  'email.send',
  async (job) => {
    if (job.name === 'welcome') throw new Error(`SMTPError: 421 try again later for ${job.data.to}`)
    return { sent: true }
  },
  { connection, prefix, concurrency: 5 }
)
const finished = async () => {
  const c = await email.getJobCounts('failed', 'completed')
  return (c.failed ?? 0) + (c.completed ?? 0)
}
while ((await finished()) < 10) await new Promise((r) => setTimeout(r, 50))
await worker.close()
await email.add('reminder', { to: 'later@example.com' }, { delay: 3_600_000 })
for (let i = 1; i <= 3; i++) await reports.add('daily', { day: i })
await email.close()
await reports.close()
await connection.quit()

process.env.BULLSHIP_DATA_DIR ||= mkdtempSync(join(tmpdir(), 'bullship-e2e-'))
// BULLSHIP_STAND_IN_PORT: Google and GitHub sign-in, against test/stand-in.ts on that port. The
// browser test sends the two providers' authorize pages there; Bullship's own requests go there too.
if (process.env.BULLSHIP_STAND_IN_PORT) {
  const { CLIENTS, PEOPLE, routeProviders, startStandIn } = await import('../test/stand-in.ts')
  const standIn = await startStandIn({ port: Number(process.env.BULLSHIP_STAND_IN_PORT), people: PEOPLE })
  routeProviders(standIn.origin)
  process.env.BULLSHIP_GOOGLE_CLIENT_ID = CLIENTS.google.clientId
  process.env.BULLSHIP_GOOGLE_CLIENT_SECRET = CLIENTS.google.clientSecret
  process.env.BULLSHIP_GITHUB_CLIENT_ID = CLIENTS.github.clientId
  process.env.BULLSHIP_GITHUB_CLIENT_SECRET = CLIENTS.github.clientSecret
  // PEOPLE's acme.dev Workspace and acme organization may join; Mallory may not.
  process.env.BULLSHIP_GOOGLE_DOMAINS ||= 'acme.dev'
  process.env.BULLSHIP_GITHUB_ORG ||= 'acme'
  process.env.BULLSHIP_URL ||= `http://localhost:${process.env.PORT}`
}
await import('../src/index.ts')

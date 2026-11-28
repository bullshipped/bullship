// A realistic BullMQ fleet for the MCP evaluation: what an on-call engineer finds at 3 a.m.
//   node bench/mcp-eval/fleet.ts redis://localhost:6390
// Seeds two Redis databases, production (db 0) and staging (db 1), back-dates the jobs and
// BullMQ's per-minute metrics so the last 24 hours tell a story, prints one line
// `READY <manifest json>` with the job ids the graders check, and keeps workers and producers
// running until it is killed, as a live fleet would.
//
// Production, all prefix "bull":
// - payments: charge-card failing with a Stripe 429 for the last hour (60 jobs, retry succeeds),
//   7 with bad card data (retry fails again), 3 refunds that hit a database outage yesterday,
//   and 25 test-charge jobs someone added while debugging. Card tokens are redacted.
// - emails: SMTP 535 since 25 minutes ago; every send fails. Bob's password reset is among them.
// - search-index: its workers died 40 minutes ago; 900+ waiting, 3 jobs left active.
// - reports: one slow worker left, 2,400 waiting, oldest 3 hours.
// - media: healthy; transcode-video is by far the slowest job type.
// - imports / imports-chunks: acme's CSV import flow is stuck on a failed chunk.
// - notifications: 120 digests delayed for hours, and a daily scheduler.
// - exports: 40 prioritized exports, one slow worker; dana@acme.com's is near the back.
// - webhooks: paused during the incident, 300 waiting.
// - crm-sync: a few HubSpot 502s. billing-invoices: idle, with a monthly scheduler.
// Staging (db 1): payments with its own 429s, emails, idle.
import { FlowProducer, Queue, Worker, type Job } from 'bullmq'
import { Redis } from 'ioredis'

const base = process.argv[2] || process.env.REDIS_URL || 'redis://localhost:6379'
const prodUrl = `${base.replace(/\/\d+$/, '')}/0`
const stagingUrl = `${base.replace(/\/\d+$/, '')}/1`
const NOW = Date.now()
const MIN = 60_000
const HOUR = 60 * MIN

// Deterministic randomness, so every run seeds the same fleet.
let seed = 42
const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648
const between = (a: number, b: number) => a + rand() * (b - a)
const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!

const conns: Redis[] = []
const redis = (url: string) => {
  const r = new Redis(url, { maxRetriesPerRequest: null })
  conns.push(r)
  return r
}
const prod = redis(prodUrl)
const staging = redis(stagingUrl)
await prod.flushdb()
await staging.flushdb()

class StripeRateLimitError extends Error {
  name = 'StripeRateLimitError'
}
class ValidationError extends Error {
  name = 'ValidationError'
}
class SMTPError extends Error {
  name = 'SMTPError'
}
class CsvParseError extends Error {
  name = 'CsvParseError'
}

interface Planned {
  name: string
  data: Record<string, unknown>
  /** When it finished, as ms before NOW. */
  ago: number
  runMs: number
  waitMs?: number
  fail?: () => Error
  attempts?: number
  ret?: unknown
}

/**
 * Adds jobs, runs them through a worker that fails or completes each as planned, then moves their
 * times back to when the plan says they ran. Returns the ids in plan order.
 */
async function finished(conn: Redis, queueName: string, plan: Planned[], workerName: string): Promise<string[]> {
  const queue = new Queue(queueName, { connection: conn })
  const ids: string[] = []
  for (let i = 0; i < plan.length; i += 500) {
    const jobs = await queue.addBulk(
      plan.slice(i, i + 500).map((p) => ({
        name: p.name,
        data: p.data,
        opts: { attempts: p.attempts ?? 1, removeOnComplete: false, removeOnFail: false },
      }))
    )
    ids.push(...jobs.map((j) => j.id!))
  }
  const byId = new Map(ids.map((id, i) => [id, plan[i]!]))
  const worker = new Worker(
    queueName,
    async (job: Job) => {
      const p = byId.get(job.id!)!
      if (p.fail) throw p.fail()
      return p.ret ?? { ok: true }
    },
    { connection: conn.duplicate(), concurrency: 50, name: workerName }
  )
  await until(async () => {
    const c = await queue.getJobCounts('completed', 'failed')
    return c.completed + c.failed >= plan.length
  })
  await worker.close()
  await backdate(
    conn,
    queue,
    ids.map((id) => [id, byId.get(id)!] as const)
  )
  await queue.close()
  return ids
}

async function backdate(conn: Redis, queue: Queue, jobs: ReadonlyArray<readonly [string, Planned]>) {
  const key = (s: string) => `bull:${queue.name}:${s}`
  const pipe = conn.pipeline()
  for (const [id, p] of jobs) {
    const finishedOn = Math.round(NOW - p.ago)
    const processedOn = Math.round(finishedOn - p.runMs)
    const timestamp = Math.round(processedOn - (p.waitMs ?? between(50, 2_000)))
    pipe.hset(key(id), 'timestamp', timestamp, 'processedOn', processedOn, 'finishedOn', finishedOn)
    pipe.zadd(key(p.fail ? 'failed' : 'completed'), 'XX', finishedOn, id)
  }
  await pipe.exec()
}

/** BullMQ's per-minute metrics for the last 24 hours, from a list of finish times (ms before NOW). */
async function metrics(conn: Redis, queueName: string, kind: 'completed' | 'failed', agos: number[]) {
  const perMin = Array.from({ length: 1440 }, () => 0)
  for (const ago of agos) {
    const m = Math.floor(ago / MIN)
    if (m >= 0 && m < 1440) perMin[m]!++
  }
  const total = agos.length
  const key = `bull:${queueName}:metrics:${kind}`
  // data[0] is the minute before prevTS, newest first; this minute counts as count - prevCount = 0.
  await conn.del(`${key}:data`)
  await conn.rpush(`${key}:data`, ...perMin.slice(0, 1440).map(String))
  await conn.hset(key, 'count', total, 'prevTS', NOW, 'prevCount', total)
}

async function until(check: () => Promise<boolean>, ms = 60_000) {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('fleet: seeding timed out')
    await new Promise((r) => setTimeout(r, 50))
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const customers = ['acme', 'globex', 'initech', 'umbrella', 'hooli', 'stark', 'wayne', 'wonka', 'tyrell', 'cyberdyne']
const people = ['ana', 'ben', 'carl', 'dora', 'eli', 'fay', 'gus', 'hana', 'ivan', 'jo', 'kai', 'lea', 'max', 'nia']
const email = () => `${pick(people)}${Math.floor(between(1, 99))}@${pick(customers)}.com`
const cardToken = () => `tok_live_${Math.floor(rand() * 1e16).toString(36)}${Math.floor(rand() * 1e16).toString(36)}`

// ---- payments --------------------------------------------------------------------------------
const rateLimited: Planned[] = Array.from({ length: 60 }, (_, i) => ({
  name: 'charge-card',
  data: {
    orderId: `ord_${70_000 + i}`,
    customer: pick(customers),
    amount: Math.round(between(500, 90_000)),
    currency: 'usd',
    card: { token: cardToken(), last4: String(Math.floor(between(1000, 9999))), expMonth: 1 + (i % 12), expYear: 2028 },
  },
  ago: between(2 * MIN, 55 * MIN),
  runMs: between(200, 900),
  attempts: 3,
  fail: () => new StripeRateLimitError('Request rate limit exceeded (Stripe 429), retry after 30s'),
}))
const badCard: Planned[] = Array.from({ length: 7 }, (_, i) => ({
  name: 'charge-card',
  data: {
    orderId: `ord_${69_000 + i}`,
    customer: pick(customers),
    amount: Math.round(between(500, 20_000)),
    currency: 'usd',
    card: { token: cardToken(), last4: String(Math.floor(between(1000, 9999))), expMonth: 13, expYear: 2027 },
  },
  ago: i < 2 ? between(5 * MIN, 40 * MIN) : between(2 * HOUR, 20 * HOUR),
  runMs: between(20, 60),
  attempts: 3,
  fail: () => new ValidationError('card.expMonth must be 1-12, got 13'),
}))
const refunds: Planned[] = Array.from({ length: 3 }, (_, i) => ({
  name: 'refund',
  data: { orderId: `ord_${60_100 + i}`, amount: Math.round(between(500, 5_000)), reason: 'customer request' },
  ago: between(26 * HOUR, 28 * HOUR),
  runMs: between(5_000, 10_000),
  attempts: 3,
  fail: () => new Error('connect ECONNREFUSED 10.0.4.12:5432'),
}))
const testCharges: Planned[] = Array.from({ length: 25 }, (_, i) => ({
  name: 'test-charge',
  data: {
    orderId: `test_${i}`,
    amount: 100,
    currency: 'usd',
    test: true,
    card: { token: `tok_visa_chargeDeclined_${i}` },
  },
  ago: between(35 * MIN, 50 * MIN),
  runMs: between(100, 300),
  fail: () => new Error('Your card was declined (test mode)'),
}))
const charges: Planned[] = Array.from({ length: 500 }, (_, i) => ({
  name: i % 10 === 0 ? 'refund' : 'charge-card',
  data: {
    orderId: `ord_${50_000 + i}`,
    customer: pick(customers),
    amount: Math.round(between(500, 90_000)),
    currency: 'usd',
    card: { token: cardToken(), last4: String(Math.floor(between(1000, 9999))), expMonth: 1 + (i % 12), expYear: 2029 },
  },
  // Before the incident, steadily; during it, a few still got through.
  ago: i < 30 ? between(1 * MIN, 55 * MIN) : between(60 * MIN, 24 * HOUR),
  runMs: between(300, 1_200),
  ret: { chargeId: `ch_${i}`, status: 'succeeded' },
}))
const paymentsPlan = [...charges, ...refunds, ...badCard, ...testCharges, ...rateLimited]
const paymentIds = await finished(prod, 'payments', paymentsPlan, 'payments-worker')
const idsOf = (part: Planned[]) => part.map((p) => paymentIds[paymentsPlan.indexOf(p)]!)
await metrics(
  prod,
  'payments',
  'completed',
  charges.map((p) => p.ago)
)
await metrics(
  prod,
  'payments',
  'failed',
  [...refunds, ...badCard, ...testCharges, ...rateLimited].map((p) => p.ago)
)

// ---- emails ----------------------------------------------------------------------------------
const sent: Planned[] = Array.from({ length: 400 }, (_, i) => ({
  name: i % 3 === 0 ? 'send-receipt' : 'send-email',
  data: { to: email(), template: i % 3 === 0 ? 'receipt' : pick(['welcome', 'invoice', 'weekly-summary']) },
  ago: between(26 * MIN, 24 * HOUR),
  runMs: between(150, 700),
  ret: { messageId: `<${i}.${NOW}@mail.example.com>` },
}))
const smtpFailed: Planned[] = Array.from({ length: 35 }, (_, i) => ({
  name: i % 3 === 0 ? 'send-receipt' : 'send-email',
  data: { to: email(), template: i % 3 === 0 ? 'receipt' : pick(['welcome', 'invoice', 'weekly-summary']) },
  ago: between(1 * MIN, 25 * MIN),
  runMs: between(800, 1_500),
  attempts: 2,
  fail: () => new SMTPError('535 5.7.8 Authentication credentials invalid'),
}))
const bobReset: Planned = {
  name: 'send-email',
  data: { to: 'bob@example.com', template: 'password-reset', token: 'rst_Q7f3kZ91mXv2pLw8', locale: 'en' },
  ago: 18 * MIN,
  runMs: 1_100,
  attempts: 2,
  fail: () => new SMTPError('535 5.7.8 Authentication credentials invalid'),
}
const emailPlan = [...sent, ...smtpFailed, bobReset]
const emailIds = await finished(prod, 'emails', emailPlan, 'mailer')
await metrics(
  prod,
  'emails',
  'completed',
  sent.map((p) => p.ago)
)
await metrics(
  prod,
  'emails',
  'failed',
  [...smtpFailed, bobReset].map((p) => p.ago)
)

// ---- search-index: workers died 40 minutes ago ----------------------------------------------
const indexed: Planned[] = Array.from({ length: 600 }, (_, i) => ({
  name: 'index-document',
  data: { docId: `doc_${100_000 + i}`, index: pick(['products', 'articles', 'users']) },
  ago: between(40 * MIN, 24 * HOUR),
  runMs: between(80, 400),
}))
await finished(prod, 'search-index', indexed, 'indexer')
await metrics(
  prod,
  'search-index',
  'completed',
  indexed.map((p) => p.ago)
)
await metrics(prod, 'search-index', 'failed', [])
{
  const queue = new Queue('search-index', { connection: prod })
  // Three jobs a worker had taken when it died: still active, their locks long gone.
  await queue.addBulk(
    [0, 1, 2].map((i) => ({ name: 'index-document', data: { docId: `doc_${99_000 + i}`, index: 'products' } }))
  )
  const dying = new Worker('search-index', () => new Promise(() => {}), {
    connection: prod.duplicate(),
    concurrency: 3,
    lockDuration: 2_000,
    name: 'indexer',
  })
  await until(async () => (await queue.getActiveCount()) >= 3)
  await dying.close(true)
  const waiting = Array.from({ length: 900 }, (_, i) => ({
    name: 'index-document',
    data: { docId: `doc_${101_000 + i}`, index: pick(['products', 'articles', 'users']) },
  }))
  const jobs = await queue.addBulk(waiting)
  const pipe = prod.pipeline()
  jobs.forEach((j, i) =>
    pipe.hset(`bull:search-index:${j.id}`, 'timestamp', Math.round(NOW - 40 * MIN + (i / 900) * 40 * MIN))
  )
  await pipe.exec()
  await queue.close()
}

// ---- reports: one slow worker, a long backlog -------------------------------------------------
const reportsDone: Planned[] = Array.from({ length: 300 }, (_, i) => ({
  name: 'build-report',
  data: { reportId: `rep_${5_000 + i}`, customer: pick(customers), period: '2026-11' },
  // Four workers until three hours ago, then one.
  ago: i < 30 ? between(1 * MIN, 3 * HOUR) : between(3 * HOUR, 24 * HOUR),
  runMs: between(12_000, 25_000),
  waitMs: i < 30 ? between(30 * MIN, 3 * HOUR) : between(1_000, 30_000),
}))
await finished(prod, 'reports', reportsDone, 'report-builder')
await metrics(
  prod,
  'reports',
  'completed',
  reportsDone.map((p) => p.ago)
)
await metrics(prod, 'reports', 'failed', [])
{
  const queue = new Queue('reports', { connection: prod })
  const jobs = await queue.addBulk(
    Array.from({ length: 2_400 }, (_, i) => ({
      name: 'build-report',
      data: { reportId: `rep_${6_000 + i}`, customer: pick(customers), period: '2026-11' },
    }))
  )
  const pipe = prod.pipeline()
  jobs.forEach((j, i) =>
    pipe.hset(`bull:reports:${j.id}`, 'timestamp', Math.round(NOW - 3 * HOUR + (i / 2_400) * 3 * HOUR))
  )
  await pipe.exec()
  await queue.close()
}

// ---- media: healthy, with very different run times -------------------------------------------
const mediaPlan: Planned[] = [
  ...Array.from({ length: 300 }, () => ({
    name: 'resize-image',
    data: { assetId: `img_${Math.floor(between(1e5, 9e5))}`, sizes: [320, 640, 1280] },
    ago: between(1 * MIN, 24 * HOUR),
    runMs: between(200, 650),
  })),
  ...Array.from({ length: 200 }, () => ({
    name: 'generate-thumbnail',
    data: { assetId: `vid_${Math.floor(between(1e5, 9e5))}` },
    ago: between(1 * MIN, 24 * HOUR),
    runMs: between(80, 220),
  })),
  ...Array.from({ length: 80 }, (_, i) => ({
    name: 'transcode-video',
    data: { assetId: `vid_${Math.floor(between(1e5, 9e5))}`, codec: 'h264', height: pick([720, 1080]) },
    ago: between(5 * MIN, 24 * HOUR),
    // Mostly around a minute; the 1080p ones up to three.
    runMs: i % 10 === 0 ? between(150_000, 185_000) : between(45_000, 95_000),
  })),
]
await finished(prod, 'media', mediaPlan, 'media-worker')
await metrics(
  prod,
  'media',
  'completed',
  mediaPlan.map((p) => p.ago)
)
await metrics(prod, 'media', 'failed', [])

// ---- imports: a flow stuck on a failed chunk ---------------------------------------------------
let acmeParent = ''
let acmeFailedChunk = ''
{
  const flows = new FlowProducer({ connection: prod })
  const acme = await flows.add({
    name: 'import-csv',
    queueName: 'imports',
    data: { account: 'acme', file: 'customers-2026-11.csv', rows: 60_000 },
    children: Array.from({ length: 6 }, (_, i) => ({
      name: 'parse-chunk',
      queueName: 'imports-chunks',
      data: {
        account: 'acme',
        file: 'customers-2026-11.csv',
        chunk: i + 1,
        fromRow: i * 10_000 + 1,
        toRow: (i + 1) * 10_000,
      },
      opts: { attempts: 2 },
    })),
  })
  const globex = await flows.add({
    name: 'import-csv',
    queueName: 'imports',
    data: { account: 'globex', file: 'contacts-q4.csv', rows: 20_000 },
    children: Array.from({ length: 2 }, (_, i) => ({
      name: 'parse-chunk',
      queueName: 'imports-chunks',
      data: {
        account: 'globex',
        file: 'contacts-q4.csv',
        chunk: i + 1,
        fromRow: i * 10_000 + 1,
        toRow: (i + 1) * 10_000,
      },
    })),
  })
  acmeParent = acme.job.id!
  acmeFailedChunk = acme.children![3]!.job.id!
  const chunkWorker = new Worker('imports-chunks', chunkProcessor, { connection: prod.duplicate(), name: 'importer' })
  const parentWorker = new Worker('imports', async () => ({ imported: true }), {
    connection: prod.duplicate(),
    name: 'importer',
  })
  const chunks = new Queue('imports-chunks', { connection: prod })
  const imports = new Queue('imports', { connection: prod })
  await until(async () => (await chunks.getFailedCount()) >= 1 && (await chunks.getCompletedCount()) >= 7)
  await until(async () => (await imports.getCompletedCount()) >= 1)
  await chunkWorker.close()
  await parentWorker.close()
  // Back-date: acme's import started 70 minutes ago, globex's yesterday.
  const pipe = prod.pipeline()
  for (const [q, ids, ago] of [
    ['imports-chunks', acme.children!.map((c) => c.job.id!), 68 * MIN],
    ['imports-chunks', globex.children!.map((c) => c.job.id!), 20 * HOUR],
    ['imports', [globex.job.id!], 20 * HOUR - 2 * MIN],
  ] as const) {
    for (const id of ids) {
      const done = Math.round(NOW - ago + between(0, 60_000))
      pipe.hset(`bull:${q}:${id}`, 'timestamp', done - 90_000, 'processedOn', done - 40_000, 'finishedOn', done)
      pipe.zadd(`bull:${q}:${id === acmeFailedChunk ? 'failed' : 'completed'}`, 'XX', done, id)
    }
  }
  pipe.hset(`bull:imports:${acmeParent}`, 'timestamp', Math.round(NOW - 70 * MIN))
  await pipe.exec()
  await Promise.all([flows.close(), chunks.close(), imports.close()])
  await metrics(prod, 'imports-chunks', 'completed', [...Array(5).fill(68 * MIN), 20 * HOUR, 20 * HOUR])
  await metrics(prod, 'imports-chunks', 'failed', [68 * MIN])
  await metrics(prod, 'imports', 'completed', [20 * HOUR - 2 * MIN])
  await metrics(prod, 'imports', 'failed', [])
}
async function chunkProcessor(job: Job) {
  if (job.data.account === 'acme' && job.data.chunk === 4)
    throw new CsvParseError('unterminated quoted field at line 38234 of customers-2026-11.csv')
  return { rows: 10_000 }
}

// ---- notifications: digests delayed for hours, and a daily scheduler -------------------------
let carolDigest = ''
const otherDigests: string[] = []
{
  const done: Planned[] = Array.from({ length: 150 }, () => ({
    name: 'send-digest',
    data: { userId: `u_${Math.floor(between(1000, 2000))}`, email: email(), kind: 'daily-digest' },
    ago: between(10 * HOUR, 24 * HOUR),
    runMs: between(100, 400),
  }))
  await finished(prod, 'notifications', done, 'notifier')
  await metrics(
    prod,
    'notifications',
    'completed',
    done.map((p) => p.ago)
  )
  await metrics(prod, 'notifications', 'failed', [])
  const queue = new Queue('notifications', { connection: prod })
  for (let i = 0; i < 120; i++) {
    const carol = i === 77
    const job = await queue.add(
      'send-digest',
      carol
        ? { userId: 'u_1042', email: 'carol@example.com', kind: 'daily-digest' }
        : { userId: `u_${1100 + i}`, email: email(), kind: 'daily-digest' },
      { delay: Math.round(2 * HOUR + (i / 120) * 4 * HOUR) }
    )
    if (carol) carolDigest = job.id!
    else otherDigests.push(job.id!)
  }
  await queue.upsertJobScheduler(
    'daily-digest',
    { pattern: '0 7 * * *', tz: 'Europe/Copenhagen' },
    { name: 'plan-digests', data: { kind: 'daily-digest' } }
  )
  await queue.close()
}

// ---- exports: prioritized, one slow worker ------------------------------------------------------
let danaExport = ''
const otherExports: string[] = []
{
  const done: Planned[] = Array.from({ length: 120 }, () => ({
    name: 'export-csv',
    data: { account: pick(customers), requestedBy: email(), table: 'orders', format: 'csv' },
    ago: between(10 * MIN, 24 * HOUR),
    runMs: between(10_000, 20_000),
  }))
  await finished(prod, 'exports', done, 'exporter')
  await metrics(
    prod,
    'exports',
    'completed',
    done.map((p) => p.ago)
  )
  await metrics(prod, 'exports', 'failed', [])
  const queue = new Queue('exports', { connection: prod })
  for (let i = 0; i < 40; i++) {
    const dana = i === 34
    const acme = i % 7 === 0
    const job = await queue.add(
      'export-csv',
      dana
        ? { account: 'acme', requestedBy: 'dana@acme.com', table: 'orders', format: 'csv' }
        : {
            account: acme ? 'acme' : pick(customers),
            requestedBy: acme ? 'erik@acme.com' : email(),
            table: pick(['orders', 'customers', 'invoices']),
            format: 'csv',
          },
      { priority: 10 }
    )
    if (dana) danaExport = job.id!
    else otherExports.push(job.id!)
  }
  await queue.close()
}

// ---- webhooks: paused during the incident ------------------------------------------------------
{
  const delivered: Planned[] = Array.from({ length: 400 }, () => ({
    name: 'deliver-webhook',
    data: { endpoint: `https://hooks.${pick(customers)}.com/bullship`, event: pick(['order.paid', 'order.refunded']) },
    ago: between(50 * MIN, 24 * HOUR),
    runMs: between(50, 400),
  }))
  await finished(prod, 'webhooks', delivered, 'webhook-sender')
  await metrics(
    prod,
    'webhooks',
    'completed',
    delivered.map((p) => p.ago)
  )
  await metrics(prod, 'webhooks', 'failed', [])
  const queue = new Queue('webhooks', { connection: prod })
  await queue.pause()
  await queue.addBulk(
    Array.from({ length: 300 }, () => ({
      name: 'deliver-webhook',
      data: {
        endpoint: `https://hooks.${pick(customers)}.com/bullship`,
        event: pick(['order.paid', 'order.refunded']),
      },
    }))
  )
  await queue.close()
}

// ---- crm-sync and billing-invoices -------------------------------------------------------------
{
  const plan: Planned[] = [
    ...Array.from({ length: 250 }, () => ({
      name: 'sync-contact',
      data: { contactId: `c_${Math.floor(between(1e4, 9e4))}`, crm: 'hubspot' },
      ago: between(1 * MIN, 24 * HOUR),
      runMs: between(300, 1_500),
    })),
    ...[3, 40, 200, 500, 900, 1300].map((m) => ({
      name: 'sync-contact',
      data: { contactId: `c_${Math.floor(between(1e4, 9e4))}`, crm: 'hubspot' },
      ago: m * MIN,
      runMs: 30_000,
      fail: () => new Error('HubSpot API responded 502 Bad Gateway'),
    })),
  ]
  await finished(prod, 'crm-sync', plan, 'crm-worker')
  await metrics(
    prod,
    'crm-sync',
    'completed',
    plan.filter((p) => !p.fail).map((p) => p.ago)
  )
  await metrics(
    prod,
    'crm-sync',
    'failed',
    plan.filter((p) => p.fail).map((p) => p.ago)
  )
  const invoices: Planned[] = Array.from({ length: 60 }, () => ({
    name: 'generate-invoice',
    data: { customer: pick(customers), month: '2026-10' },
    ago: between(20 * HOUR, 22 * HOUR),
    runMs: between(2_000, 6_000),
  }))
  await finished(prod, 'billing-invoices', invoices, 'billing')
  await metrics(
    prod,
    'billing-invoices',
    'completed',
    invoices.map((p) => p.ago)
  )
  await metrics(prod, 'billing-invoices', 'failed', [])
  const queue = new Queue('billing-invoices', { connection: prod })
  await queue.upsertJobScheduler('monthly-invoices', { pattern: '0 3 1 * *' }, { name: 'generate-invoices' })
  await queue.close()
}

// ---- staging -------------------------------------------------------------------------------------
{
  const plan: Planned[] = [
    ...Array.from({ length: 40 }, (_, i) => ({
      name: 'charge-card',
      data: {
        orderId: `stg_${i}`,
        customer: 'acme',
        amount: 100,
        card: { token: 'tok_visa', expMonth: 4, expYear: 2030 },
      },
      ago: between(1 * MIN, 24 * HOUR),
      runMs: between(200, 800),
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      name: 'charge-card',
      data: {
        orderId: `stg_${100 + i}`,
        customer: 'acme',
        amount: 100,
        card: { token: 'tok_visa', expMonth: 4, expYear: 2030 },
      },
      ago: between(10 * MIN, 50 * MIN),
      runMs: 300,
      fail: () => new StripeRateLimitError('Request rate limit exceeded (Stripe 429), retry after 30s'),
    })),
  ]
  await finished(staging, 'payments', plan, 'payments-worker')
  await metrics(
    staging,
    'payments',
    'completed',
    plan.filter((p) => !p.fail).map((p) => p.ago)
  )
  await metrics(
    staging,
    'payments',
    'failed',
    plan.filter((p) => p.fail).map((p) => p.ago)
  )
  const mails: Planned[] = Array.from({ length: 30 }, () => ({
    name: 'send-email',
    data: { to: 'qa@example.com', template: 'welcome' },
    ago: between(1 * MIN, 24 * HOUR),
    runMs: 200,
  }))
  await finished(staging, 'emails', mails, 'mailer')
  await metrics(
    staging,
    'emails',
    'completed',
    mails.map((p) => p.ago)
  )
  await metrics(staging, 'emails', 'failed', [])
}

// ---- the live fleet --------------------------------------------------------------------------------
const live: Array<Worker | Queue> = []
const work = (conn: Redis, queue: string, name: string, concurrency: number, run: (job: Job) => Promise<unknown>) =>
  live.push(
    new Worker(queue, run, { connection: conn.duplicate(), concurrency, name, metrics: { maxDataPoints: 1440 } })
  )

work(prod, 'payments', 'payments-worker', 5, async (job) => {
  await sleep(between(200, 500))
  if (job.name === 'test-charge') throw new Error('Your card was declined (test mode)')
  const card = job.data.card as { expMonth?: number } | undefined
  if (card && (card.expMonth ?? 0) > 12) throw new ValidationError(`card.expMonth must be 1-12, got ${card.expMonth}`)
  return { chargeId: `ch_${job.id}`, status: 'succeeded' }
})
work(prod, 'emails', 'mailer', 2, async () => {
  await sleep(1_500)
  throw new SMTPError('535 5.7.8 Authentication credentials invalid')
})
work(prod, 'reports', 'report-builder', 1, async () => {
  await sleep(20_000)
  return { pages: 12 }
})
work(prod, 'media', 'media-worker', 4, async () => {
  await sleep(between(200, 600))
  return { ok: true }
})
work(prod, 'imports-chunks', 'importer', 1, chunkProcessor)
work(prod, 'imports', 'importer', 1, async () => ({ imported: true }))
work(prod, 'notifications', 'notifier', 5, async () => {
  await sleep(150)
  return { sent: true }
})
work(prod, 'exports', 'exporter', 1, async () => {
  await sleep(15_000)
  return { rows: 1200 }
})
work(prod, 'webhooks', 'webhook-sender', 5, async () => {
  await sleep(100)
  return { status: 200 }
})
work(prod, 'crm-sync', 'crm-worker', 2, async () => {
  await sleep(500)
  return { synced: true }
})
work(prod, 'billing-invoices', 'billing', 1, async () => ({ ok: true }))
work(staging, 'payments', 'payments-worker', 2, async () => ({ chargeId: 'ch_stg', status: 'succeeded' }))
work(staging, 'emails', 'mailer', 1, async () => ({ ok: true }))

// Producers: emails, search-index, reports, media and crm-sync keep getting work.
const producers: Array<[string, number, () => { name: string; data: object }]> = [
  ['emails', 6_000, () => ({ name: 'send-email', data: { to: email(), template: 'invoice' } })],
  [
    'search-index',
    4_000,
    () => ({ name: 'index-document', data: { docId: `doc_${Math.floor(between(2e5, 3e5))}`, index: 'products' } }),
  ],
  [
    'reports',
    15_000,
    () => ({
      name: 'build-report',
      data: { reportId: `rep_${Math.floor(between(9e3, 9e4))}`, customer: pick(customers), period: '2026-11' },
    }),
  ],
  [
    'media',
    10_000,
    () => ({ name: 'resize-image', data: { assetId: `img_${Math.floor(between(1e5, 9e5))}`, sizes: [320, 640] } }),
  ],
  [
    'crm-sync',
    10_000,
    () => ({ name: 'sync-contact', data: { contactId: `c_${Math.floor(between(1e4, 9e4))}`, crm: 'hubspot' } }),
  ],
]
for (const [name, every, make] of producers) {
  const queue = new Queue(name, { connection: prod })
  live.push(queue)
  setInterval(() => {
    const { name: jobName, data } = make()
    void queue.add(jobName, data)
  }, every)
}

const manifest = {
  seededAt: NOW,
  payments: {
    rateLimited: idsOf(rateLimited),
    badCard: idsOf(badCard),
    refunds: idsOf(refunds),
    testCharges: idsOf(testCharges),
  },
  emails: { bobReset: emailIds[emailPlan.indexOf(bobReset)]!, secret: 'rst_Q7f3kZ91mXv2pLw8' },
  imports: { acmeParent, acmeFailedChunk },
  notifications: { carolDigest, otherDigests },
  exports: { danaExport, otherExports },
  secrets: [
    'rst_Q7f3kZ91mXv2pLw8',
    ...[...rateLimited, ...badCard].map((p) => (p.data.card as { token: string }).token),
  ],
}
console.log(`READY ${JSON.stringify(manifest)}`)

const stop = async () => {
  await Promise.allSettled(live.map((x) => x.close()))
  for (const c of conns) c.disconnect()
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

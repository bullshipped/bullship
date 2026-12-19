// A small live workload for demos: workers with metrics on, a failure spike on one queue,
// and a queue with jobs but no workers, so health, sparklines and top errors have data.
//   node bench/workload.ts
import { FlowProducer, MetricsTime, Queue, Worker, type FlowJob } from 'bullmq'
import { Redis } from 'ioredis'

// A Redis error, such as OOM when Redis is full, carries the whole Lua script and arguments it ran,
// about 150 lines. On the demo Box the service restarts every 2 s, so print only the message.
process.on('uncaughtException', (e) => {
  console.error(`workload stopped: ${e.message}`)
  process.exit(1)
})

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const conn = () => new Redis(url, { maxRetriesPerRequest: null })

// With BULLSHIP_TRACES_TOKEN set, every queue, worker and flow sends traces to Bullship (traced.ts):
// jobs are added inside an api request, and each run makes a query and its queue's main call.
const token = process.env.BULLSHIP_TRACES_TOKEN
const tracing = token ? (await import('./traced.ts')).tracing(token) : undefined
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** One call a worker makes: a span when tracing, a wait either way; `fail` throws its message. */
async function step(name: string, ms: number, attributes: Record<string, string>, fail?: string) {
  if (tracing) return tracing.call(name, ms, attributes, fail)
  await sleep(ms)
  if (fail) throw new Error(fail)
}
const added = <T>(route: string, add: () => Promise<T>) => (tracing ? tracing.request(route, add) : add())

/** The call that does a queue's work, named the way an app's instrumentation would record it. */
function mainCall(queue: string, i: number): [string, Record<string, string>] {
  const [group, part = ''] = queue.split('.')
  const http = (host: string, path: string): [string, Record<string, string>] => [
    `POST ${host}`,
    { 'http.request.method': 'POST', 'url.full': `https://${host}${path}` },
  ]
  if (group === 'email' || group === 'notify') return http('api.postmarkapp.com', '/email')
  if (group === 'billing' || group === 'payments') return http('api.stripe.com', '/v1/charges')
  if (group === 'webhooks') return http(`hooks.${part === 'deliver' ? 'example' : part}.com`, `/events/${i}`)
  if (group === 'sync' || group === 'crm') return http(`${part || 'crm'}.example.com`, '/api/records')
  if (group === 'notifications') return http('fcm.googleapis.com', `/v1/projects/demo-${part}/messages:send`)
  if (group === 'search') return http('search.internal', `/indexes/${part}/documents`)
  if (group === 'media' || group === 'video') return ['ffmpeg', { 'process.command': `ffmpeg -i in.mp4 ${part}` }]
  const table = group === 'reports' ? 'events' : group === 'inventory' ? 'stock' : group
  return [
    `UPDATE ${table}`,
    { 'db.system': 'postgresql', 'db.statement': `UPDATE ${table} SET done = true WHERE id = $1` },
  ]
}

const BOUNCES = [
  'm.chen@acme.com',
  'sales@vandelay.io',
  'r.kim@pied.pi',
  'jane@wayne.ent',
  'ap@stark.io',
  'h.ito@tyrell.jp',
  'team@aperture.dev',
]
const EMAIL_ERRORS = [
  (i: number) => `SMTPError: 421 4.7.0 Too many concurrent connections (user-${i}@example.com)`,
  (i: number) => `SMTPError: 550 5.1.1 Recipient address rejected (${BOUNCES[i % BOUNCES.length]})`,
  (i: number) => `TypeError: Cannot read properties of undefined (reading '${i % 2 ? 'locale' : 'firstName'}')`,
  () => 'SMTPError: 454 4.7.0 Temporary authentication failure',
]

const plans = [
  // Several error types, so the Errors tab has rows to group: most are 421s, some are bounces to
  // different addresses (one group, many messages), a few are a code bug and an auth hiccup.
  {
    name: 'email.send',
    failRate: 0.6,
    perMin: 40,
    err: (i: number) => EMAIL_ERRORS[i % 20 < 14 ? 0 : i % 20 < 18 ? 1 : i % 20 < 19 ? 2 : 3](i),
  },
  {
    name: 'webhooks.deliver',
    failRate: 0.05,
    perMin: 30,
    err: (i: number) => `TimeoutError: Target did not respond within 10000 ms (hook ${i}12345)`,
  },
  { name: 'billing.charge', failRate: 0, perMin: 10, err: () => '' },
  { name: 'media.transcode', failRate: 0, perMin: 8, err: () => '', noWorker: true },
  { name: 'reports.nightly', failRate: 0, perMin: 0, err: () => '' },
  // A larger fleet, so the Queues page has groups (split at ".") and the sidebar more than 20 queues.
  ...fleet(),
]

function fleet() {
  const quiet = (
    name: string,
    perMin = 3,
    failRate = 0,
    err = (i: number) => `UpstreamError: 502 from partner API (request ${i})`
  ) => ({ name, failRate, perMin, err })
  return [
    ...['acme', 'globex', 'initech', 'umbrella', 'hooli'].map((t) => quiet(`billing.${t}`)),
    quiet('billing.stark', 6, 0.5, (i) => `CardDeclinedError: issuer declined charge ch_${i}`),
    ...['stripe', 'github', 'slack'].map((t) => quiet(`webhooks.${t}`)),
    quiet('email.digest'),
    quiet('email.bounce', 2),
    quiet('media.thumbnail', 4),
    quiet('reports.daily', 1),
    quiet('reports.weekly', 1),
    quiet('sync.crm', 3),
    quiet('sync.ledger', 3),
    quiet('sync.erp', 8, 0.04, (i) => `TimeoutError: ERP did not answer within 30000 ms (batch ${i})`),
    ...['products', 'orders', 'customers'].map((t) => quiet(`search.${t}`, 2)),
    ...['us', 'eu', 'apac'].map((t) => quiet(`notifications.${t}`, 2)),
    quiet('cleanup', 1),
    quiet('heartbeat', 2),
  ]
}

const EMAIL_NAMES = ['welcome-email', 'password-reset', 'invoice-receipt', 'digest-weekly', 'trial-ending']

for (const plan of plans) {
  const queue = new Queue(plan.name, { connection: conn(), telemetry: tracing?.producer })
  await queue.waitUntilReady()
  if (plan.name === 'reports.nightly')
    await queue.upsertJobScheduler('nightly', { pattern: '0 2 * * *' }, { name: 'nightly-rollup' })
  // Schedulers of each shape the Schedulers tab draws: a fast interval (a band), a cron every few
  // minutes, daily ones (one with a run limit and end date), and a weekly one.
  if (plan.name === 'email.send') {
    const keep = { removeOnComplete: 3000, removeOnFail: 2000 }
    await queue.upsertJobScheduler(
      'trial-ending-sweep',
      { every: 60_000 },
      {
        name: 'trial-ending',
        data: { daysLeft: 3, template: 'trial-ending' },
        opts: { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, ...keep },
      }
    )
    await queue.upsertJobScheduler(
      'password-reset-retry',
      { pattern: '*/5 * * * *' },
      { name: 'password-reset', data: { batch: 50 }, opts: keep }
    )
    await queue.upsertJobScheduler(
      'invoice-receipts-daily',
      { pattern: '0 6 * * *', tz: 'UTC' },
      {
        name: 'invoice-receipt',
        data: { template: 'invoice-receipt', batch: 500 },
        opts: { attempts: 5, backoff: { type: 'fixed', delay: 60_000 }, ...keep },
      }
    )
    await queue.upsertJobScheduler(
      'onboarding-drip',
      { pattern: '0 10 * * *', tz: 'Europe/Berlin', limit: 30, endDate: Date.now() + 25 * 86_400_000 },
      { name: 'welcome-email', data: { step: 'drip' }, opts: keep }
    )
    await queue.upsertJobScheduler(
      'digest-weekly',
      { pattern: '0 9 * * 1', tz: 'Europe/Berlin' },
      { name: 'digest-weekly', data: { period: 'week' }, opts: keep }
    )
  }
  // email.send runs on four named workers, so the Workers tab can compare them; sync.erp's worker
  // has no name option, so it shows up by connection id.
  const names = plan.noWorker
    ? []
    : plan.name === 'email.send'
      ? ['email-7f9c', 'email-a21e', 'email-3bd0', 'email-c88f']
      : [plan.name === 'sync.erp' ? undefined : `${plan.name}-w1`]
  for (const name of names) {
    new Worker(
      plan.name,
      async (job) => {
        // Logs start with an ISO time and a level, so the Job page can split them into columns.
        const log = (level: string, msg: string) => job.log(`${new Date().toISOString()} ${level} ${msg}`)
        await log('info', `start ${job.name} (attempt ${job.attemptsMade + 1})`)
        // Real work takes a while, so durations, the Started column and "Working on" mean something.
        const slow = plan.name === 'email.send' ? 4000 : job.name === 'digest-weekly' ? 2500 : 600
        const wait = 50 + Math.random() * slow
        const table = plan.name.split('.')[0]
        await step(`SELECT ${table}`, wait / 2, {
          'db.system': 'postgresql',
          'db.statement': `SELECT * FROM ${table} WHERE id = $1`,
        })
        await job.updateProgress(50)
        await log('debug', 'halfway')
        const fail = Math.random() < plan.failRate ? plan.err(job.data.i) : undefined
        if (fail) await log('error', fail)
        const [call, attributes] = mainCall(plan.name, job.data.i)
        await step(call, wait / 2, attributes, fail)
        await job.updateProgress(100)
        await log('info', 'done')
        return { ok: true, ms: Math.round(wait) }
      },
      {
        connection: conn(),
        ...(name && { name }),
        telemetry: tracing?.consumer,
        metrics: { maxDataPoints: MetricsTime.ONE_WEEK },
        concurrency: plan.name === 'email.send' ? 3 : 5,
      }
    )
  }
  let i = 0
  if (plan.perMin) {
    setInterval(() => {
      const n = i++
      const email = plan.name === 'email.send'
      const name = email ? EMAIL_NAMES[n % EMAIL_NAMES.length] : 'job'
      // Some email jobs are prioritized or scheduled for later, so every tab and filter has something in it.
      const extra = email
        ? {
            attempts: 3,
            backoff: { type: 'exponential', delay: 1000 },
            ...(n % 9 === 0 && { priority: 1 + (n % 5) }),
            ...(n % 13 === 0 && { delay: 10 * 60_000 }),
          }
        : {}
      added(`/api/${plan.name.replace('.', '/')}`, async () => {
        // Nothing takes jobs off a queue without workers, so stop adding once it has a backlog.
        if (plan.noWorker && (await queue.getWaitingCount()) >= 1000) return
        await queue.add(
          name,
          { i: n, user: `user-${n}@example.com` },
          { removeOnComplete: email ? 3000 : 500, removeOnFail: 2000, ...extra }
        )
      }).catch((e: Error) => console.error(e.message))
    }, 60_000 / plan.perMin)
  }
}
// Flows: parents that wait for children on other queues, so the Flows page has running, blocked
// (a child out of attempts), failed (failParentOnFailure) and completed flows, and one big fan-out.
const FLOW_QUEUES = ['orders.fulfil', 'payments.capture', 'inventory.reserve', 'inventory.pick', 'notify.email']
FLOW_QUEUES.push('users.onboard', 'crm.sync', 'video.publish', 'video.encode', 'reports.monthly', 'reports.page')
for (const q of FLOW_QUEUES) {
  new Worker(
    q,
    async (job) => {
      const { ms = 300 + Math.random() * 700, fail } = job.data as { ms?: number; fail?: string }
      const [call, attributes] = mainCall(q, 0)
      await step(call, ms, attributes, fail)
      return { ok: true }
    },
    { connection: conn(), telemetry: tracing?.consumer, concurrency: q === 'reports.page' ? 8 : 4 }
  )
}
const flows = new FlowProducer({ connection: conn(), telemetry: tracing?.producer })
const kept = { removeOnComplete: { count: 2000 }, removeOnFail: { count: 2000 } }
const job = (
  name: string,
  queueName: string,
  data: Record<string, unknown> = {},
  opts = {},
  children?: FlowJob[]
): FlowJob => ({
  name,
  queueName,
  data,
  opts: { ...kept, ...opts },
  children,
})
let flowN = 0
setInterval(() => {
  const n = flowN++
  const kind = n % 6
  const tree =
    kind === 3
      ? job('onboard-user', 'users.onboard', { user: n }, {}, [
          job('sync-contact', 'crm.sync'),
          job('start-trial', 'users.onboard'),
          job(
            'welcome-email',
            'notify.email',
            { fail: 'SMTPError: 421 4.7.0 Too many concurrent connections' },
            { attempts: 3, backoff: { type: 'fixed', delay: 1000 } }
          ),
        ])
      : kind === 4
        ? job('publish-video', 'video.publish', { video: n }, {}, [
            job('encode-1080p', 'video.encode', { ms: 2000 }),
            job(
              'encode-4k',
              'video.encode',
              { ms: 1500, fail: 'FfmpegError: exit code 1 (out of memory)' },
              { failParentOnFailure: true }
            ),
            job('thumbnail', 'video.encode'),
          ])
        : kind === 5
          ? job(
              'build-report',
              'reports.monthly',
              { month: n },
              {},
              Array.from({ length: 120 }, (_, i) =>
                job('render-page', 'reports.page', { page: i, ms: 200 + Math.random() * 600 })
              )
            )
          : job('fulfil-order', 'orders.fulfil', { order: n }, {}, [
              job('capture-payment', 'payments.capture', { ms: 1800 }),
              job('reserve-stock', 'inventory.reserve', {}, {}, [
                job('pick-item', 'inventory.pick', { ms: 3000 + Math.random() * 8000 }),
                job('pick-item', 'inventory.pick', { ms: 3000 + Math.random() * 8000 }),
                job('pick-item', 'inventory.pick', { ms: 10_000 + Math.random() * 30_000 }),
              ]),
              job('order-receipt', 'notify.email', {}, { delay: 45_000 }),
            ])
  added(`/api/${tree.queueName.replace('.', '/')}`, () => flows.add(tree)).catch((e: Error) => console.error(e.message))
}, 15_000)

// invoices.send, the fullest trace: a request, three calls, and a query that times out.
if (tracing) (await import('./traced.ts')).traced(conn, tracing)

console.log('workload running')

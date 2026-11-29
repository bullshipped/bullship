// Recommendations on real BullMQ workloads: producers and workers that should trigger each rule,
// next to look-alike queues where the rule must stay silent, watched by Bullship as it ships
// (apps/server/dist). After the run it compares what Bullship found with what each queue should get.
//
//   pnpm build && REDIS_URL=redis://localhost:6379 node bench/recommendations.ts [minutes=20]
//
// Everything lives under the key prefix "recbench", which is wiped first; nothing else in the Redis
// is touched. The concurrency and limit rules need 15 minutes of history, so runs under 17 minutes
// leave them waiting. pdf.render keeps two CPU cores busy for the whole run.
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Queue, Worker, type Processor } from 'bullmq'
import { Redis } from 'ioredis'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = 'recbench'
const { hostname: host, port } = new URL(url)
const connection = { host, port: Number(port) || 6379, maxRetriesPerRequest: null }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// A child process: one worker whose processor blocks its event loop (cpu) or waits (sleep).
if (process.argv[2] === 'child') {
  const [, , , queue, mode, ms, concurrency] = process.argv
  const work: Processor =
    mode === 'cpu'
      ? async () => {
          const end = Date.now() + Number(ms)
          while (Date.now() < end);
        }
      : () => sleep(Number(ms))
  new Worker(queue, work, { connection, prefix, concurrency: Number(concurrency), name: `${queue}-${process.pid}` })
} else await main()

async function main() {
  const minutes = Number(process.argv[2]) || 20
  const redis = new Redis(url)
  const old = await redis.keys(`${prefix}:*`)
  for (let i = 0; i < old.length; i += 5_000) await redis.del(...old.slice(i, i + 5_000))

  /** What each queue should get from Bullship; null: nothing. */
  const expected: Record<string, string | null> = {}
  const closers: Array<() => Promise<unknown>> = []
  const children = new Set<ChildProcess>()
  const queue = (name: string) => {
    const q = new Queue(name, { connection, prefix })
    closers.push(() => q.close())
    return q
  }
  const worker = (name: string, fn: Processor, opts: Record<string, unknown> = {}) => {
    const w = new Worker(name, fn, { connection, prefix, ...opts })
    closers.push(() => w.close(true))
  }
  /** Adds `perSec` jobs a second, built by `data`, for the whole run. */
  const produce = (q: Queue, perSec: number, data: (i: number) => object = () => ({}), opts: object = {}) => {
    let i = 0
    let owed = 0
    const t = setInterval(() => {
      owed += perSec / 4
      const n = Math.floor(owed)
      owed -= n
      if (n) void q.addBulk(Array.from({ length: n }, () => ({ name: 'job', data: data(i++), opts })))
    }, 250)
    closers.push(async () => clearInterval(t))
  }
  /** Waits for the queue's 30,000 jobs to complete, then spreads them over the last 30 days, as a
   * month of jobs kept forever would be: BullMQ scores the completed set by finishedOn. */
  const aged = async (q: Queue) => {
    while ((await q.getCompletedCount()) < 30_000) await sleep(500)
    const key = `${prefix}:${q.name}:`
    const ids = await redis.zrange(`${key}completed`, 0, -1)
    for (let i = 0; i < ids.length; i += 1_000) {
      const p = redis.pipeline()
      ids.slice(i, i + 1_000).forEach((id, j) => {
        const at = Date.now() - 30 * 86_400_000 + Math.floor(((i + j) * 30 * 86_400_000) / ids.length)
        p.zadd(`${key}completed`, at, id)
        p.hset(`${key}${id}`, 'processedOn', at - 5, 'finishedOn', at)
      })
      await p.exec()
    }
  }
  const child = (name: string, mode: 'cpu' | 'sleep', ms: number, concurrency: number) => {
    const c = fork(import.meta.filename, ['child', name, mode, String(ms), String(concurrency)], { stdio: 'ignore' })
    children.add(c)
    c.on('exit', () => children.delete(c))
    return c
  }

  // Concurrency: 2 workers × 3 jobs of 1.5 s can start 4 a second; 4.5 a second arrive.
  expected['webhooks.deliver'] = 'concurrency'
  for (const n of ['a', 'b']) worker('webhooks.deliver', () => sleep(1_500), { concurrency: 3, name: `hooks-${n}` })
  produce(queue('webhooks.deliver'), 4.5)
  // Jobs wait too, but a worker limiter of 4 a second holds them, not concurrency: workers sit below their most.
  expected['mail.send'] = null
  for (const n of ['a', 'b'])
    worker('mail.send', () => sleep(1_500), {
      concurrency: 10,
      limiter: { max: 4, duration: 1_000 },
      name: `mail-${n}`,
    })
  produce(queue('mail.send'), 4.5)
  // A global concurrency of 4 holds 2 workers × 5.
  expected['reports.build'] = 'global-limit'
  const reports = queue('reports.build')
  await reports.setGlobalConcurrency(4)
  for (const n of ['a', 'b']) worker('reports.build', () => sleep(1_000), { concurrency: 5, name: `reports-${n}` })
  produce(reports, 4.5)
  // A global rate limit of 3 a second, with 3.5 a second arriving.
  expected['sms.send'] = 'global-limit'
  const sms = queue('sms.send')
  await sms.setGlobalRateLimit(3, 1_000)
  for (const n of ['a', 'b']) worker('sms.send', () => sleep(100), { concurrency: 5, name: `sms-${n}` })
  produce(sms, 3.5)
  // Plenty of room: nothing waits.
  expected['thumbs.resize'] = null
  for (const n of ['a', 'b']) worker('thumbs.resize', () => sleep(200), { concurrency: 10, name: `thumbs-${n}` })
  produce(queue('thumbs.resize'), 5)

  // Stalls: jobs that keep the CPU busy for 35 s, longer than the default 30 s lock, in two processes.
  expected['pdf.render'] = 'stalls'
  child('pdf.render', 'cpu', 35_000, 1)
  child('pdf.render', 'cpu', 35_000, 1)
  produce(queue('pdf.render'), 1 / 40)
  // 20 s jobs whose worker is killed once: one burst of stalls, which is a restart, not a lock problem.
  expected['import.rows'] = null
  let imports = child('import.rows', 'sleep', 20_000, 6)
  child('import.rows', 'sleep', 20_000, 6)
  produce(queue('import.rows'), 0.25)
  const kill = setTimeout(
    () => {
      imports.kill('SIGKILL')
      imports = child('import.rows', 'sleep', 20_000, 6)
    },
    Math.min(6, minutes / 3) * 60_000
  )
  closers.push(async () => clearTimeout(kill))

  // A service refusing: 70% of charges get a 429.
  expected['payments.charge'] = 'throttled'
  worker(
    'payments.charge',
    async () => {
      await sleep(50)
      if (Math.random() < 0.7) throw new Error('Request failed with status code 429: Too Many Requests')
    },
    { concurrency: 5, name: 'payments' }
  )
  produce(queue('payments.charge'), 2)
  // A code bug: 10% of orders fail the same way on all 3 attempts.
  expected['orders.sync'] = 'retry-futile'
  worker(
    'orders.sync',
    async (job) => {
      if (job.data.bad) throw new TypeError("Cannot read properties of undefined (reading 'customerId')")
    },
    { concurrency: 5, name: 'orders' }
  )
  produce(queue('orders.sync'), 2, (i) => ({ bad: i % 10 === 0 }), { attempts: 3 })
  // A deadlock a retry usually fixes: 3% fail all 3 attempts, 20% fail once and pass.
  expected['search.index'] = null
  worker(
    'search.index',
    async (job) => {
      if (job.data.always || (job.data.once && job.attemptsMade === 0))
        throw new Error('Deadlock found when trying to get lock')
    },
    { concurrency: 5, name: 'search' }
  )
  produce(queue('search.index'), 2, (i) => ({ always: i % 33 === 0, once: i % 5 === 1 }), { attempts: 3 })

  // Memory: a month of completed jobs of about 2 KB each, kept forever, 30,000 of them.
  expected['audit.archive'] = 'retention'
  const audit = queue('audit.archive')
  const pad = 'x'.repeat(2_000)
  for (let i = 0; i < 30_000; i += 1_000)
    await audit.addBulk(Array.from({ length: 1_000 }, (_, j) => ({ name: 'archive', data: { i: i + j, pad } })))
  worker('audit.archive', async () => {}, { concurrency: 50, name: 'audit' })
  await aged(audit)
  produce(audit, 0.5, (i) => ({ i, pad }))
  // The same number of jobs, nearly empty: a small share of memory.
  expected['audit.ping'] = null
  const ping = queue('audit.ping')
  for (let i = 0; i < 30_000; i += 1_000)
    await ping.addBulk(Array.from({ length: 1_000 }, (_, j) => ({ name: 'ping', data: { i: i + j } })))
  worker('audit.ping', async () => {}, { concurrency: 50, name: 'ping' })
  await aged(ping)
  produce(ping, 0.5, (i) => ({ i }))

  // Bullship as it ships, on a fresh data directory, watching only this prefix.
  const dataDir = mkdtempSync(join(tmpdir(), 'bullship-recbench-'))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BULLSHIP_REDIS_URL_BENCH: url,
    BULLSHIP_REDIS_URL_BENCH_PREFIX: prefix,
  }
  delete env.REDIS_URL
  const server = spawn(process.execPath, [join(import.meta.dirname, '../apps/server/dist/server.js')], {
    env: { ...env, BULLSHIP_DATA_DIR: dataDir, BULLSHIP_AUTH: 'false', PORT: '3311', HOST: '127.0.0.1' },
    stdio: 'ignore',
  })
  const started = Date.now()
  for (let m = 1; m <= minutes; m++) {
    await sleep(started + m * 60_000 - Date.now())
    console.log(`${m}/${minutes} min`)
  }

  const api = async (path: string) => (await fetch(`http://127.0.0.1:3311/api${path}`)).json() as Promise<any>
  const conn = (await api('/connections')).connections[0].id as string
  const r = await api(`/c/${conn}/recommendations`)
  let wrong = 0
  console.log('\nqueue                expected        found')
  for (const [q, want] of Object.entries(expected)) {
    const got = r.recommendations.filter((x: any) => x.queue === q).map((x: any) => x.rule) as string[]
    const ok = want ? got.includes(want) && got.length === 1 : got.length === 0
    if (!ok) wrong++
    console.log(`${ok ? '✔' : '✖'} ${q.padEnd(18)} ${String(want ?? '—').padEnd(15)} ${got.join(', ') || '—'}`)
  }
  const others = r.recommendations.filter((x: any) => !(x.queue in expected))
  for (const x of others) console.log(`  also: ${x.queue ?? '(connection)'} ${x.rule}: ${x.title}`)
  console.log(`\nrules: ${r.rules.map((x: any) => `${x.rule} ${x.status}`).join(', ')}`)
  console.log(JSON.stringify(r.recommendations, null, 2))

  server.kill()
  for (const c of children) c.kill('SIGKILL')
  for (const close of closers) await close().catch(() => {})
  const keys = await redis.keys(`${prefix}:*`)
  for (let i = 0; i < keys.length; i += 5_000) await redis.del(...keys.slice(i, i + 5_000))
  await redis.quit()
  rmSync(dataDir, { recursive: true, force: true })
  console.log(wrong ? `\n${wrong} queue(s) got the wrong answer` : '\nEvery queue got the answer it should')
  process.exit(wrong ? 1 : 0)
}

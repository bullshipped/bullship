// Runs Durabull's API, Bull Board's standalone CLI and Bullship's server, one after the other,
// against the same Redis with the same dashboard traffic, and reports memory, Redis connections,
// latency and bytes sent.
//
//   DURABULL_DIR=/path/to/durabull BULL_BOARD_DIR=/path/to/dir \
//     node bench/compare.ts [queues=300] [bigJobs=20000] [payloadKB=10]
//
// Needs redis-server on PATH and `pnpm build` run first: Bullship runs as it ships, from
// apps/server/dist, once with sign-in off and once signed in as an admin. Durabull runs too when
// DURABULL_DIR points at a checkout with `bun install` done (and bun is on PATH). Bull Board runs
// when BULL_BOARD_DIR is a directory where `npm i @bull-board/cli` was run; its CLI has no job
// search, so its search rows stay empty.
// It starts its own Redis on BENCH_REDIS_PORT (default 6390) and wipes it.
//
// The small queues look like a working fleet: BullMQ worker metrics for the last 24 hours (some
// failing hard, some a little, some not at all), waiting jobs on some, and connected workers on
// others, so health sorting, verdicts and sparklines have real work to do. Each server runs
// BENCH_RUNS times (default 3), interleaved with the others so drift on the machine hits all of
// them alike; each cell is the median run, with the range of the timings in brackets.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Redis } from 'ioredis'

const [QUEUES = 300, BIG_JOBS = 20_000, PAYLOAD_KB = 10] = process.argv.slice(2).map(Number)
const DURABULL_DIR = process.env.DURABULL_DIR
if (DURABULL_DIR && !existsSync(join(DURABULL_DIR, 'apps/api/src/index.ts'))) {
  console.error(
    'DURABULL_DIR is not a Durabull checkout (git clone https://github.com/durabullhq/durabull && bun install).'
  )
  process.exit(1)
}
if (!DURABULL_DIR) console.log('DURABULL_DIR is not set; skipping Durabull.')
const BULL_BOARD_BIN =
  process.env.BULL_BOARD_DIR && join(process.env.BULL_BOARD_DIR, 'node_modules/@bull-board/cli/dist/bin.js')
if (BULL_BOARD_BIN && !existsSync(BULL_BOARD_BIN)) {
  console.error('BULL_BOARD_DIR has no node_modules/@bull-board/cli (run `npm i @bull-board/cli` in it).')
  process.exit(1)
}
if (!BULL_BOARD_BIN) console.log('BULL_BOARD_DIR is not set; skipping Bull Board.')
const REDIS_PORT = Number(process.env.BENCH_REDIS_PORT) || 6390
const REDIS_URL = `redis://127.0.0.1:${REDIS_PORT}`
/**
 * Nobody looking: the server's first readings are left out, then commands are counted this long and
 * reported per minute. Five minutes, because Bullship rereads each quiet queue in full once every
 * 5 minutes: a shorter window catches some queues' turns and misses others'.
 */
const IDLE_WARM_MS = Number(process.env.BENCH_IDLE_WARM_S ?? 35) * 1000
const IDLE_MS = Number(process.env.BENCH_IDLE_S ?? 300) * 1000
const RUNS = Number(process.env.BENCH_RUNS) || 3
const BIG = 'big-queue'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function rssMB(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8')
  const kb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0)
  return kb / 1024
}

/** Samples a process's RSS every 50 ms while `fn` runs; returns fn's result and the peak. */
async function withPeak<T>(pid: number, fn: () => Promise<T>): Promise<{ result: T; peakMB: number }> {
  let peak = rssMB(pid)
  let running = true
  const sampler = (async () => {
    while (running) {
      peak = Math.max(peak, rssMB(pid))
      await sleep(50)
    }
  })()
  try {
    const result = await fn()
    return { result, peakMB: Math.max(peak, rssMB(pid)) }
  } finally {
    running = false
    await sampler
  }
}

let redis: Redis | undefined

async function seed(redis: Redis) {
  await redis.flushall()
  const now = Date.now()
  const write = async (queue: string, count: number, payloadBytes: number) => {
    const base = `bull:${queue}:`
    const pad = 'x'.repeat(payloadBytes)
    await redis.hset(`${base}meta`, 'opts.maxLenEvents', '10000', 'version', 'bullmq:5.62.0')
    for (let start = 0; start < count; start += 1000) {
      const p = redis.pipeline()
      for (let i = start; i < Math.min(count, start + 1000); i++) {
        const id = String(i + 1)
        const finishedOn = now - (count - i) * 10
        p.hset(`${base}${id}`, {
          name: ['send-email', 'charge-card', 'sync-crm'][i % 3],
          data: JSON.stringify({ i, user: `user-${i}@example.com`, pad }),
          opts: '{"attempts":1}',
          timestamp: String(finishedOn - 100),
          delay: '0',
          priority: '0',
          processedOn: String(finishedOn - 50),
          finishedOn: String(finishedOn),
          atm: '1',
          ats: '1',
          failedReason: `Upstream returned 502 for user-${i}@example.com`,
          stacktrace: JSON.stringify([`Error: Upstream returned 502\n    at handler (worker.ts:${i % 90}:1)`]),
        })
        p.zadd(`${base}failed`, finishedOn, id)
      }
      await p.exec()
    }
    await redis.set(`${base}id`, String(count))
    // BullMQ writes an event for every change a queue goes through; the newest is enough here.
    await redis.xadd(`${base}events`, 'MAXLEN', '~', '10000', '*', 'event', 'failed', 'jobId', String(count))
  }
  for (let q = 0; q < QUEUES; q++) {
    const name = `queue-${String(q).padStart(4, '0')}`
    await write(name, 20, 512)
    await fleet(name, q, now)
  }
  await write(BIG, BIG_JOBS, PAYLOAD_KB * 1024)
  const info = await redis.info('memory')
  return /used_memory_human:(\S+)/.exec(info)?.[1]
}

/** Connections named the way BullMQ names a worker's, held open for the whole run. */
const workers: Redis[] = []

/**
 * What a working queue holds besides its failed jobs: per-minute completed and failed counts as
 * BullMQ's worker metrics store them (count, prevTS and prevCount, and a data list, newest
 * first, with one value a minute for 24 hours), and, depending on the queue, waiting jobs and
 * a connected worker. Every 10th queue fails hard, every 4th a little.
 */
async function fleet(name: string, q: number, now: number) {
  const base = `bull:${name}:`
  const p = redis!.pipeline()
  for (const kind of ['completed', 'failed'] as const) {
    const perMinute = kind === 'completed' ? 20 + (q % 30) : q % 10 === 0 ? 15 : q % 4 === 0 ? 1 : 0
    const values = Array.from({ length: 1440 }, (_, i) => String(Math.max(0, perMinute + ((i + q) % 5) - 2)))
    const count = 1_000_000 + q * 1000
    p.hset(
      `${base}metrics:${kind}`,
      'count',
      String(count),
      'prevTS',
      String(now - 20_000),
      'prevCount',
      String(count - perMinute)
    )
    p.lpush(`${base}metrics:${kind}:data`, ...values)
  }
  if (q % 3 === 0) {
    const ids = Array.from({ length: 5 + (q % 20) }, (_, i) => `w${i}`)
    for (const id of ids)
      p.hset(`${base}${id}`, {
        name: 'send-email',
        data: '{}',
        opts: '{}',
        timestamp: String(now - 60_000),
        delay: '0',
        priority: '0',
      })
    p.lpush(`${base}wait`, ...ids)
  }
  await p.exec()
  // Workers on most queues with waiting jobs; the rest read as stalled.
  if (q % 3 === 0 && q % 9 !== 0) {
    const worker = new Redis(REDIS_URL, { connectionName: `bull:${Buffer.from(name).toString('base64')}:w:bench` })
    await worker.ping()
    workers.push(worker)
  }
}

interface Server {
  name: string
  start(): Promise<ChildProcess>
  /** Milliseconds from spawning the process until it answered. */
  readyMs?: number
  base: string
  connectionId?: string
  queues(page: number): string[] // paths for one dashboard refresh of the queue list
  /** Pages in the queue list; default 50 queues a page. */
  queuePages?: number
  /** The queue-list requests its UI polls at once on the home page; default `queues(1)`. */
  poll?(): string[]
  /** How many queues the first queue-list response says there are; default `body.total`. */
  queueTotal?(body: unknown): number | undefined
  jobsPage(): string
  /** The jobs in a jobs-page response; default `body.jobs`. */
  jobsIn?(body: unknown): unknown[] | undefined
  /** Left out when the server can't search jobs. */
  search?(cursor: number): string
  nextCursor?(body: unknown): number | null
}

async function waitFor(url: string, timeoutMs = 60_000, intervalMs = 250) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {}
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for ${url}`)
}

/** The session cookie of the signed-in benchmark user, sent with every request. */
let cookie = ''

async function get(url: string): Promise<{ bytes: number; ms: number; body: unknown; status: number }> {
  const t = performance.now()
  const res = await fetch(url, { headers: cookie ? { cookie } : {} })
  const text = await res.text()
  const ms = performance.now() - t
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {}
  return { bytes: Buffer.byteLength(text), ms, body, status: res.status }
}

/** Polls one queue-list page until it lists every queue: the moment a user's first page load
 * shows the whole fleet. Start times end here for every server. */
async function untilListed(server: Server, url: string) {
  const until = Date.now() + 120_000
  for (;;) {
    const r = await get(url).catch(() => null)
    const total =
      r?.status === 200
        ? server.queueTotal
          ? server.queueTotal(r.body)
          : (r.body as { total?: number }).total
        : undefined
    if (total === QUEUES + 1) return
    if (Date.now() > until) throw new Error(`${server.name} did not list every queue within 120 s`)
    await sleep(10)
  }
}

/** Durabull data directories, removed at the end. */
const durabullData: string[] = []

/** Durabull as the bench runs it: no alert rules, so its background work never reads a queue. With
 * alertRule, one failure alert on every queue (queueName null) makes it read every queue on each
 * alert poll, as Bullship's history and alerts do. Each variant keeps its own database so the rule
 * can't reach the plain run. */
function durabullServer(alertRule: boolean): Server {
  const dataDir = mkdtempSync(join(tmpdir(), 'durabull-bench-'))
  durabullData.push(dataDir)
  return {
    name: alertRule ? 'Durabull, alert rule on every queue' : 'Durabull',
    base: 'http://127.0.0.1:3301/api',
    async start() {
      const t = performance.now()
      const child = spawn('bun', ['src/index.ts'], {
        cwd: join(DURABULL_DIR!, 'apps/api'),
        stdio: ['ignore', 'ignore', 'inherit'],
        env: {
          ...process.env,
          PORT: '3301',
          NODE_ENV: 'production',
          DURABULL_AUTHLESS: 'true',
          DURABULL_ENV_CONNECTIONS: 'true',
          DURABULL_REDIS_URL_MAIN: REDIS_URL,
          DURABULL_REDIS_URL_DEFAULT: 'MAIN',
          DURABULL_REDIS_URL_MAIN_ENVIRONMENT: 'development',
          BETTER_AUTH_SECRET: 'bench-secret-bench-secret-bench-secret',
          DURABULL_REDIS_URL_ENCRYPTION_KEY: 'a'.repeat(64),
          DURABULL_SECRET_ENCRYPTION_KEY: 'b'.repeat(64),
          MCP_AUTHLESS_BEARER_TOKEN: 'bench-token-0123456789abcdef',
          DURABULL_PGLITE_DIR: dataDir,
          DATABASE_URL: '',
          DISABLE_RATE_LIMIT: 'true',
          APP_BASE_URL: 'http://localhost:5173',
        },
      })
      await waitFor(`${this.base}/connections`)
      const { body } = await get(`${this.base}/connections`)
      this.connectionId = (body as { connections: { id: string }[] }).connections[0].id
      // Index queues the way the UI's first load does, and wait for it to finish.
      await fetch(`${this.base}/c/${this.connectionId}/queues/discovery?wait=1`, { method: 'POST' })
      await untilListed(this, this.queues(1)[0])
      this.readyMs = performance.now() - t
      // Setting up the rule is a one-time step, after start; it persists across runs in dataDir.
      if (alertRule) {
        const rules = await get(`${this.base}/c/${this.connectionId}/alerts/rules`)
        const existing = (rules.body as { rules?: unknown[] } | null)?.rules?.length ?? 0
        if (existing === 0) {
          const res = await fetch(`${this.base}/c/${this.connectionId}/alerts/rules`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: 'Failures on any queue',
              type: 'failure_threshold',
              queueName: null,
              config: { count: 10, windowMinutes: 5 },
            }),
          })
          if (!res.ok) throw new Error(`Durabull alert rule failed: HTTP ${res.status} ${await res.text()}`)
        }
      }
      return child
    },
    queues(page) {
      const c = `${this.base}/c/${this.connectionId}`
      return [`${c}/queues?page=${page}&pageSize=50`, `${c}/workers?page=${page}&pageSize=50`]
    },
    jobsPage() {
      return `${this.base}/c/${this.connectionId}/queues/${BIG}/jobs?status=failed&page=1&pageSize=100`
    },
    search() {
      return `${this.base}/c/${this.connectionId}/queues/${BIG}/jobs?status=failed&name=no-such-job`
    },
  }
}

/** Bull Board's standalone CLI, as `npx @bull-board/cli -r <redis>` runs it: it discovers the
 * queues itself and serves every queue in one list. */
const bullBoard: Server = {
  name: 'Bull Board',
  base: 'http://127.0.0.1:3303/api',
  async start() {
    const t = performance.now()
    const child = spawn(process.execPath, [BULL_BOARD_BIN!, '-r', REDIS_URL, '-p', '3303'], {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, NODE_ENV: 'production' },
    })
    // Ready once discovery has found every queue.
    await untilListed(this, `${this.base}/queues`)
    this.readyMs = performance.now() - t
    return child
  },
  queuePages: 1,
  queues() {
    return [`${this.base}/queues`, `${this.base}/queues/has-workers`]
  },
  queueTotal(body) {
    return (body as { queues?: unknown[] }).queues?.length
  },
  jobsPage() {
    return `${this.base}/queues?activeQueue=${BIG}&status=failed&page=1&jobsPerPage=100`
  },
  jobsIn(body) {
    return (body as { queues?: { name: string; jobs: unknown[] }[] }).queues?.find((q) => q.name === BIG)?.jobs
  },
}

/** Bullship as it ships. With sign-in on, the benchmark creates the admin account first and
 * sends its session cookie with every request, so session checks are part of every number. */
function bullshipServer(auth: boolean): Server {
  return {
    name: auth ? 'Bullship' : 'Bullship, sign-in off',
    base: 'http://127.0.0.1:3302/api',
    async start() {
      const dataDir = mkdtempSync(join(tmpdir(), 'bullship-bench-'))
      const t = performance.now()
      const child = spawn(process.execPath, ['--max-semi-space-size=1', 'dist/server.js'], {
        cwd: join(import.meta.dirname, '../apps/server'),
        stdio: ['ignore', 'ignore', 'inherit'],
        env: {
          ...process.env,
          PORT: '3302',
          REDIS_URL,
          NODE_ENV: 'production',
          BULLSHIP_DATA_DIR: dataDir,
          BULLSHIP_AUTH: String(auth),
        },
      })
      child.once('exit', () => rmSync(dataDir, { recursive: true, force: true }))
      await waitFor(`${this.base}/health`, 60_000, 10)
      // Creating the admin account is a one-time step, not part of starting: its time is left out.
      const signUpStart = performance.now()
      cookie = ''
      if (auth) {
        const res = await fetch(`${this.base}/auth/sign-up/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3302' },
          body: JSON.stringify({ name: 'Bench', email: 'bench@example.com', password: 'bench-password' }),
        })
        if (!res.ok) throw new Error(`sign-up failed: HTTP ${res.status} ${await res.text()}`)
        cookie = res.headers
          .getSetCookie()
          .map((c) => c.split(';')[0])
          .join('; ')
      }
      const signUpMs = performance.now() - signUpStart
      await untilListed(this, this.queues(1)[0])
      this.readyMs = performance.now() - t - signUpMs
      return child
    },
    queues(page) {
      // Bullship's queue list already includes worker counts.
      return [`${this.base}/c/default/queues?page=${page}&pageSize=50`]
    },
    poll() {
      // The home page's list and attention bar, and the sidebar's list, plus its attention list
      // when the fleet has more than its 20 rows (apps/web/src/HomePage.tsx and App.tsx). A fleet
      // on one page is one list of every queue: the attention bar is worked out from it, and up to
      // 20 queues the sidebar shares it too.
      const c = `${this.base}/c/default/queues`
      const all = `${c}?pageSize=50&list=flat`
      const sidebar = [
        `${c}?list=flat&sort=health&dir=asc&pageSize=20`,
        `${c}?list=flat&sort=health&dir=asc&filter=attention&pageSize=6`,
      ]
      if (QUEUES + 1 <= 20) return [all]
      if (QUEUES + 1 <= 50) return [all, ...sidebar]
      return [
        `${c}?page=1&pageSize=50&sort=health&dir=asc&filter=all&search=&list=auto&flip=`,
        `${c}?filter=attention&sort=health&dir=asc&pageSize=10`,
        ...sidebar,
      ]
    },
    jobsPage() {
      return `${this.base}/c/default/queues/${BIG}/jobs?state=failed&start=0&pageSize=100`
    },
    // One filtered read: it reads every job in the tab, 5,000 per Redis script.
    search() {
      return `${this.base}/c/default/queues/${BIG}/jobs?tab=failed&name=no-such-job`
    },
  }
}

async function clientCount(redis: Redis): Promise<number> {
  const list = (await redis.client('LIST')) as string
  return list.trim().split('\n').length
}

async function run(server: Server, redis: Redis) {
  const before = await clientCount(redis)
  const child = await server.start()
  const pid = child.pid!
  const out: Record<string, string | number> = {}
  try {
    if (server.readyMs) out['Start until the queue list shows every queue (ms)'] = server.readyMs.toFixed(0)
    await sleep(2000)
    out['Idle RSS after start (MB)'] = rssMB(pid).toFixed(0)

    // Nobody looking: what the server sends Redis on its own, past its first readings. Counted the
    // way Redis services that bill per command count it: every command, each one a Lua script
    // runs included, but not PING or INFO, which they don't bill.
    await sleep(IDLE_WARM_MS)
    const idleStart = await redisCost(redis)
    await sleep(IDLE_MS)
    const idleEnd = await redisCost(redis)
    out['Redis commands per minute, nobody looking'] = Math.round(
      ((idleEnd.billed - idleStart.billed) * 60_000) / IDLE_MS
    )

    // 1. A dashboard open on the queue list, refreshing every page of queues 10 times.
    const pages = server.queuePages ?? Math.ceil((QUEUES + 1) / 50)
    const overview = await withPeak(pid, async () => {
      for (let round = 0; round < 10; round++) {
        for (let page = 1; page <= pages; page++) {
          const responses = await Promise.all(server.queues(page).map(get))
          for (const r of responses) if (r.status !== 200) throw new Error(`queue list failed: HTTP ${r.status}`)
          if (round === 0 && page === 1) {
            const body = responses[0].body
            const total = server.queueTotal ? server.queueTotal(body) : (body as { total?: number }).total
            if (total !== QUEUES + 1) throw new Error(`${server.name} listed ${total} queues, expected ${QUEUES + 1}`)
          }
        }
      }
    })
    out['Queue list: peak RSS (MB)'] = overview.peakMB.toFixed(0)
    out['Redis connections held'] = (await clientCount(redis)) - before

    // The back-to-back rounds above mostly hit short-lived caches. The app polls every few
    // seconds, so time the requests its home page polls at once the way it does: 2.5 s apart,
    // past any 2 s cache, for a minute. A server that keeps the list warm while it is polled
    // answers these from memory, so the minute's commands say what that costs Redis, along with
    // any background work (rescans, monitors) a server does meanwhile. Commands, not Redis CPU:
    // over a minute Redis's own housekeeping, about 110 ms, would drown the difference.
    const poll = server.poll?.() ?? server.queues(1)
    const refresh: number[] = []
    let bytes = 0
    await sleep(2500)
    const minuteStart = await redisCost(redis)
    for (let i = 0; i < 24; i++) {
      const t = performance.now()
      const responses = await Promise.all(poll.map(get))
      refresh.push(performance.now() - t)
      bytes = responses.reduce((n, r) => n + r.bytes, 0)
      await sleep(2500)
    }
    const minuteEnd = await redisCost(redis)
    out['Queue list: refresh polled every 2.5 s, median (ms)'] = median(refresh).toFixed(0)
    out['Queue list: polled response size (KB)'] = (bytes / 1024).toFixed(0)
    out['Redis commands per minute, polled'] = minuteEnd.billed - minuteStart.billed
    // After 6 s without polls nothing is warm, so the refresh reads Redis itself. Redis CPU is the
    // main thread's, which also counts the time spent reading and writing the sockets. Its mean,
    // not median, so work a server does only every few refreshes still counts.
    const cold: number[] = []
    const cpu: number[] = []
    const commands: number[] = []
    for (let i = 0; i < 3; i++) {
      await sleep(6000)
      const start = await redisCost(redis)
      const t = performance.now()
      await Promise.all(poll.map(get))
      cold.push(performance.now() - t)
      const end = await redisCost(redis)
      cpu.push(end.cpuMs - start.cpuMs)
      commands.push(end.commands - start.commands)
    }
    out['Queue list: cold refresh, median (ms)'] = median(cold).toFixed(0)
    out['Queue list: Redis CPU per cold refresh, mean (ms)'] = (cpu.reduce((a, b) => a + b, 0) / cpu.length).toFixed(1)
    out['Queue list: Redis commands per cold refresh'] = median(commands)

    // 2. The failed-jobs page of a queue whose jobs carry large payloads.
    const jobs = await withPeak(pid, async () => {
      const r = []
      for (let i = 0; i < 10; i++) r.push(await get(server.jobsPage()))
      return r
    })
    const first = jobs.result[0].body
    const listed = (server.jobsIn ? server.jobsIn(first) : (first as { jobs?: unknown[] }).jobs)?.length
    if (jobs.result[0].status !== 200 || listed !== 100)
      throw new Error(`${server.name} jobs page returned ${listed} jobs`)
    out['Failed jobs page: response size (KB)'] = (jobs.result[0].bytes / 1024).toFixed(0)
    out['Failed jobs page: median time (ms)'] = median(jobs.result.map((r) => r.ms)).toFixed(0)
    out['Failed jobs page: peak RSS (MB)'] = jobs.peakMB.toFixed(0)

    // 3. Searching the big queue by job name (no match, so the whole state is scanned).
    const search =
      server.search &&
      (await withPeak(pid, async () => {
        const t = performance.now()
        let cursor: number | null = 0
        let requests = 0
        while (cursor !== null) {
          const res = await get(server.search!(cursor))
          if (res.status !== 200) throw new Error(`search failed: HTTP ${res.status} ${JSON.stringify(res.body)}`)
          requests++
          cursor = server.nextCursor ? server.nextCursor(res.body) : null
        }
        return { ms: performance.now() - t, requests }
      }))
    if (search) {
      out['Full search: time (ms)'] = search.result.ms.toFixed(0)
      out['Full search: peak RSS (MB)'] = search.peakMB.toFixed(0)
    }

    // 4. Five people searching at once.
    const concurrent =
      server.search &&
      (await withPeak(pid, () =>
        Promise.all(
          Array.from({ length: 5 }, async () => {
            let cursor: number | null = 0
            while (cursor !== null) {
              const res = await get(server.search!(cursor))
              if (res.status !== 200) throw new Error(`search failed: HTTP ${res.status}`)
              cursor = server.nextCursor ? server.nextCursor(res.body) : null
            }
          })
        )
      ))
    if (concurrent) out['5 concurrent searches: peak RSS (MB)'] = concurrent.peakMB.toFixed(0)

    await sleep(5000)
    out['RSS after load, 5 s idle (MB)'] = rssMB(pid).toFixed(0)
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
  }
  return out
}

/**
 * Redis main-thread CPU (ms) and commands run so far, scripts' own commands included, INFO left
 * out; billed also leaves out PING, which Upstash doesn't bill either.
 */
async function redisCost(redis: Redis): Promise<{ cpuMs: number; commands: number; billed: number }> {
  const info = await redis.info('everything')
  const field = (name: string) => Number(new RegExp(`^${name}:([\\d.]+)`, 'm').exec(info)?.[1] ?? 0)
  let commands = 0
  let pings = 0
  for (const [, name, calls] of info.matchAll(/^cmdstat_([^:]+):calls=(\d+)/gm)) {
    if (name !== 'info') commands += Number(calls)
    if (name === 'ping') pings += Number(calls)
  }
  return {
    cpuMs: (field('used_cpu_user_main_thread') + field('used_cpu_sys_main_thread')) * 1000,
    commands,
    billed: commands - pings,
  }
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

const redisServer = spawn('redis-server', ['--port', String(REDIS_PORT), '--save', '', '--appendonly', 'no'], {
  stdio: 'ignore',
})
try {
  await sleep(500)
  redis = new Redis(REDIS_URL)
  console.log(`Seeding ${QUEUES} queues + ${BIG} with ${BIG_JOBS.toLocaleString()} failed jobs of ${PAYLOAD_KB} KB…`)
  const used = await seed(redis)
  console.log(`Redis holds ${used}.`)

  const servers = [
    ...(DURABULL_DIR ? [durabullServer(false), durabullServer(true)] : []),
    ...(BULL_BOARD_BIN ? [bullBoard] : []),
    bullshipServer(false),
    bullshipServer(true),
  ]
  const runs: Record<string, Array<Record<string, string | number>>> = {}
  for (let i = 0; i < RUNS; i++)
    for (const server of servers) {
      console.log(`Run ${i + 1}/${RUNS}: ${server.name}…`)
      ;(runs[server.name] ??= []).push(await run(server, redis))
    }
  const results: Record<string, Record<string, string | number>> = {}
  for (const [name, list] of Object.entries(runs)) {
    results[name] = {}
    for (const row of Object.keys(list[0])) {
      const values = list.map((r) => Number(r[row])).filter((v) => Number.isFinite(v))
      if (!values.length) continue
      const mid = median(values)
      const digits = String(list[0][row]).split('.')[1]?.length ?? 0
      const fmt = (v: number) => v.toFixed(digits)
      const lo = Math.min(...values)
      const hi = Math.max(...values)
      results[name][row] =
        row.includes('(ms)') && RUNS > 1 && lo !== hi ? `${fmt(mid)} (${fmt(lo)}–${fmt(hi)})` : fmt(mid)
    }
  }
  const names = Object.keys(results)
  const rows = Object.keys(results.Bullship)
  const table = [
    `| Measure | ${names.join(' | ')} |`,
    `| --- |${names.map(() => ' ---: |').join('')}`,
    ...rows.map((r) => `| ${r} | ${names.map((n) => results[n][r] ?? '').join(' | ')} |`),
  ].join('\n')
  console.log(
    `\n${QUEUES + 1} queues, ${BIG_JOBS.toLocaleString()} failed jobs × ${PAYLOAD_KB} KB in ${BIG}, Redis ${used}, median of ${RUNS} runs\n`
  )
  console.log(table)
  if (process.env.BENCH_OUT)
    writeFileSync(
      process.env.BENCH_OUT,
      JSON.stringify({ queues: QUEUES, bigJobs: BIG_JOBS, payloadKB: PAYLOAD_KB, redis: used, runs, results }, null, 2)
    )
  await redis.quit()
  await Promise.all(workers.map((w) => w.quit()))
} finally {
  redisServer.kill()
  for (const dir of durabullData) rmSync(dir, { recursive: true, force: true })
}

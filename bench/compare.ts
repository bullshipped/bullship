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
  }
  for (let q = 0; q < QUEUES; q++) await write(`queue-${String(q).padStart(4, '0')}`, 20, 512)
  await write(BIG, BIG_JOBS, PAYLOAD_KB * 1024)
  const info = await redis.info('memory')
  return /used_memory_human:(\S+)/.exec(info)?.[1]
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

const durabullData = mkdtempSync(join(tmpdir(), 'durabull-bench-'))
const durabull: Server = {
  name: 'Durabull',
  base: 'http://127.0.0.1:3301/api',
  async start() {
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
        DURABULL_PGLITE_DIR: durabullData,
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
    const until = Date.now() + 60_000
    for (;;) {
      const r = await get(`${this.base}/queues`).catch(() => null)
      if (r?.status === 200 && this.queueTotal!(r.body) === QUEUES + 1) break
      if (Date.now() > until) throw new Error('Bull Board did not list every queue within 60 s')
      await sleep(10)
    }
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
      this.readyMs = performance.now() - t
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
      return child
    },
    queues(page) {
      // Bullship's queue list already includes worker counts.
      return [`${this.base}/c/default/queues?page=${page}&pageSize=50`]
    },
    jobsPage() {
      return `${this.base}/c/default/queues/${BIG}/jobs?state=failed&start=0&pageSize=100`
    },
    search(cursor) {
      return `${this.base}/c/default/queues/${BIG}/jobs?state=failed&name=no-such-job&cursor=${cursor}`
    },
    nextCursor(body) {
      return (body as { nextCursor: number | null }).nextCursor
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
    if (server.readyMs) out['Start until ready (ms)'] = server.readyMs.toFixed(0)
    await sleep(2000)
    out['Idle RSS after start (MB)'] = rssMB(pid).toFixed(0)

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
    // seconds, so time the first page the way it does: 2.5 s apart, past any 2 s cache.
    const refresh: number[] = []
    for (let i = 0; i < 6; i++) {
      await sleep(2500)
      const t = performance.now()
      await Promise.all(server.queues(1).map(get))
      refresh.push(performance.now() - t)
    }
    out['Queue list: refresh polled every 2.5 s, median (ms)'] = median(refresh).toFixed(0)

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

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

const redisServer = spawn('redis-server', ['--port', String(REDIS_PORT), '--save', '', '--appendonly', 'no'], {
  stdio: 'ignore',
})
try {
  await sleep(500)
  const redis = new Redis(REDIS_URL)
  console.log(`Seeding ${QUEUES} queues + ${BIG} with ${BIG_JOBS.toLocaleString()} failed jobs of ${PAYLOAD_KB} KB…`)
  const used = await seed(redis)
  console.log(`Redis holds ${used}.`)

  const results: Record<string, Record<string, string | number>> = {}
  const servers = [
    ...(DURABULL_DIR ? [durabull] : []),
    ...(BULL_BOARD_BIN ? [bullBoard] : []),
    bullshipServer(false),
    bullshipServer(true),
  ]
  for (const server of servers) {
    console.log(`Running ${server.name}…`)
    results[server.name] = await run(server, redis)
  }
  const names = Object.keys(results)
  const rows = Object.keys(results.Bullship)
  const table = [
    `| Measure | ${names.join(' | ')} |`,
    `| --- |${names.map(() => ' ---: |').join('')}`,
    ...rows.map((r) => `| ${r} | ${names.map((n) => results[n][r] ?? '').join(' | ')} |`),
  ].join('\n')
  console.log(
    `\n${QUEUES + 1} queues, ${BIG_JOBS.toLocaleString()} failed jobs × ${PAYLOAD_KB} KB in ${BIG}, Redis ${used}\n`
  )
  console.log(table)
  if (process.env.BENCH_OUT)
    writeFileSync(
      process.env.BENCH_OUT,
      JSON.stringify({ queues: QUEUES, bigJobs: BIG_JOBS, payloadKB: PAYLOAD_KB, redis: used, results }, null, 2)
    )
  await redis.quit()
} finally {
  redisServer.kill()
  rmSync(durabullData, { recursive: true, force: true })
}

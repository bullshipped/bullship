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
// search, so its search rows stay empty. The other open-source dashboards run when their variable
// is set, each in its own directory or image:
//   BULLSTUDIO_DIR   `npm i bullstudio`               (its standalone CLI)
//   BULLPANE_DIR     `npm i bullpane`                 (its standalone CLI, free edition)
//   ARENA_DIR        `npm i bull-arena bullmq@5 express` (Arena has no CLI: mounted in Express)
//   QUEUEDASH_IMAGE  ghcr.io/alexbudure/queuedash:<tag> (its standalone image, run with Docker)
//   WORKBENCH_IMAGE  ghcr.io/pontusab/workbench-standalone:<tag> (likewise)
// Tools that need every queue named (Arena, Workbench) are given all of them. A search row is
// filled only for tools whose search reads every job in the tab, and the bench checks that it did;
// QueueDash's filter reads at most 5,000 jobs and Workbench's search about 50 a state, so theirs
// stay empty rather than be compared with a full read.
// It starts its own Redis on BENCH_REDIS_PORT (default 6390) and wipes it.
//
// The small queues look like a working fleet: BullMQ worker metrics for the last 24 hours (some
// failing hard, some a little, some not at all), waiting jobs on some, and connected workers on
// others, so health sorting, verdicts and sparklines have real work to do. Each server runs
// BENCH_RUNS times (default 3), interleaved with the others so drift on the machine hits all of
// them alike; each cell is the median run, with the range of the timings in brackets.
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const { BULLSTUDIO_DIR, BULLPANE_DIR, ARENA_DIR, QUEUEDASH_IMAGE, WORKBENCH_IMAGE } = process.env
for (const [dir, file] of [
  [BULLSTUDIO_DIR, 'node_modules/bullstudio/dist/bin/cli.js'],
  [BULLPANE_DIR, 'node_modules/bullpane/bin/bullpane.mjs'],
  [ARENA_DIR, 'node_modules/bull-arena/package.json'],
] as const)
  if (dir && !existsSync(join(dir, file))) {
    console.error(`${dir} has no ${file}; see the top of bench/compare.ts.`)
    process.exit(1)
  }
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
/** How long the queue list is polled every 2.5 s. */
const POLL_MS = Number(process.env.BENCH_POLL_S ?? 60) * 1000
const BIG = 'big-queue'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Every dashboard process the bench starts, so one whose start fails can still be stopped. */
const launched: ChildProcess[] = []
function launch(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const child = spawn(command, args, options)
  launched.push(child)
  return child
}

/** A process and every process under it: Bullstudio's CLI starts its server as a child, and a
 * container's first process may start others. */
function tree(pid: number): number[] {
  let children: number[] = []
  try {
    for (const task of readdirSync(`/proc/${pid}/task`))
      children = children.concat(
        readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8').split(' ').filter(Boolean).map(Number)
      )
  } catch {}
  return [pid, ...children.flatMap(tree)]
}

/** Resident memory of a process and its children together. */
function rssMB(pid: number): number {
  let kb = 0
  for (const p of tree(pid)) {
    try {
      kb += Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p}/status`, 'utf8'))?.[1] ?? 0)
    } catch {}
  }
  return kb / 1024
}

/** CPU time (user + system, ms) a process and its children have used so far. */
function cpuMs(pid: number): number {
  let ticks = 0
  for (const p of tree(pid)) {
    try {
      // Fields after the command name, which is in brackets and may hold spaces: utime and stime
      // are the 12th and 13th.
      const fields = readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1].split(' ')
      ticks += Number(fields[11]) + Number(fields[12])
    } catch {}
  }
  return ticks * 10 // USER_HZ is 100 on Linux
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
  queueTotal?(body: unknown, text: string): number | undefined
  /** The process to measure, when it isn't the one start() returned (a container's). */
  pid?(): number
  /** A page of 100 failed jobs: from the top of the big queue's failed tab, or from `start` on. */
  jobsPage(start?: number, queue?: string): string
  /** The jobs in a jobs-page response; default `body.jobs`. */
  jobsIn?(body: unknown, text: string): unknown[] | undefined
  /** Left out when the server can't search every job in a tab by name. */
  search?(cursor: Cursor): string
  /** Likewise, for text in job payloads. */
  dataSearch?(cursor: Cursor): string
  /** The next request's cursor, or null when the search has read the whole tab. */
  nextCursor?(body: unknown): Cursor | null
  /** How many jobs one search response says it read, when it says; checked against the tab. */
  scanned?(body: unknown): number | undefined
}

type Cursor = number | string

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

async function get(url: string): Promise<{ bytes: number; ms: number; body: unknown; text: string; status: number }> {
  const t = performance.now()
  const res = await fetch(url, { headers: cookie ? { cookie } : {} })
  const text = await res.text()
  const ms = performance.now() - t
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {}
  return { bytes: Buffer.byteLength(text), ms, body, text, status: res.status }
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
          ? server.queueTotal(r.body, r.text)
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
      const child = launch('bun', ['src/index.ts'], {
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
    jobsPage(start = 0, queue = BIG) {
      return `${this.base}/c/${this.connectionId}/queues/${queue}/jobs?status=failed&page=${start / 100 + 1}&pageSize=100`
    },
    // A filter reads every job in the state into the server and matches there (apps/api/src/routes/jobs.ts).
    search() {
      return `${this.base}/c/${this.connectionId}/queues/${BIG}/jobs?status=failed&name=no-such-job`
    },
    dataSearch() {
      return `${this.base}/c/${this.connectionId}/queues/${BIG}/jobs?status=failed&data=no-such-text`
    },
  }
}

/** Bull Board's standalone CLI, as `npx @bull-board/cli -r <redis>` runs it: it discovers the
 * queues itself and serves every queue in one list. With history, `--history` also records each
 * queue's metrics into Redis once a minute, its closest match to Bullship's history. */
const bullBoardServer = (history: boolean): Server => ({
  name: history ? 'Bull Board --history' : 'Bull Board',
  base: 'http://127.0.0.1:3303/api',
  async start() {
    const t = performance.now()
    const args = [BULL_BOARD_BIN!, '-r', REDIS_URL, '-p', '3303', '--no-open', ...(history ? ['--history'] : [])]
    const child = launch(process.execPath, args, {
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
  jobsPage(start = 0, queue = BIG) {
    return `${this.base}/queues?activeQueue=${queue}&status=failed&page=${start / 100 + 1}&jobsPerPage=100`
  },
  jobsIn(body) {
    // Only the active queue's jobs are in the response.
    return (body as { queues?: { jobs: unknown[] }[] }).queues?.find((q) => q.jobs?.length)?.jobs
  },
})

/** Every queue's name, for the tools that need them listed. */
const allQueues = () => [...Array.from({ length: QUEUES }, (_, q) => `queue-${String(q).padStart(4, '0')}`), BIG]

/** A tRPC batch GET as the tools' UIs send it: procedures joined by commas, inputs by position. */
function trpc(base: string, calls: [procedure: string, input: unknown][]): string {
  const input = Object.fromEntries(calls.map(([, i], n) => [n, i]))
  return `${base}/${calls.map(([p]) => p).join(',')}?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`
}

/** Runs a tool's own image on the host network; the container's processes are the ones measured.
 * `docker run` stays in the foreground and passes SIGTERM on, and --rm removes the container.
 * --init puts a small init first, as a process that ignores SIGTERM as PID 1 would never stop. */
function docker(image: string, env: Record<string, string>): { child: ChildProcess; pid: () => number } {
  const cidfile = join(mkdtempSync(join(tmpdir(), 'bench-cid-')), 'cid')
  const child = launch(
    'docker',
    [
      'run',
      '--rm',
      '--init',
      '--network',
      'host',
      '--cidfile',
      cidfile,
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      image,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] }
  )
  return {
    child,
    pid: () =>
      Number(
        execFileSync('docker', ['inspect', '-f', '{{.State.Pid}}', readFileSync(cidfile, 'utf8')], { encoding: 'utf8' })
      ),
  }
}

/** Bullstudio's standalone CLI, as `npx bullstudio -r <redis>` runs it. It finds queues itself. Its
 * search box matches job ids and names over every job it read for the tab. */
const bullstudio: Server = {
  name: 'Bullstudio',
  // It listens on localhost only, which may be ::1 rather than 127.0.0.1.
  base: 'http://localhost:3304/api/trpc',
  async start() {
    const t = performance.now()
    const cli = join(BULLSTUDIO_DIR!, 'node_modules/bullstudio/dist/bin/cli.js')
    const child = launch(process.execPath, [cli, '-r', REDIS_URL, '-p', '3304', '--no-open'], {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, NODE_ENV: 'production' },
    })
    await untilListed(this, this.queues(1)[0])
    this.readyMs = performance.now() - t
    return child
  },
  queuePages: 1,
  // What its overview polls: the connection, every queue with its counts, and the last 5 minutes' metrics.
  queues() {
    const none = { json: null, meta: { values: ['undefined'], v: 1 } }
    return [
      trpc(this.base, [
        ['connection.info', none],
        ['queues.list', none],
        ['overview.metrics', { json: { timeRangeHours: 5 / 60 } }],
      ]),
    ]
  },
  queueTotal: (body) => (body as { result: { data: { json: unknown[] } } }[] | null)?.[1]?.result.data.json.length,
  jobsPage(start = 0, queue = BIG) {
    return bullstudioJobs(queue, start)
  },
  jobsIn: (body) =>
    (body as { result: { data: { json: { items: unknown[] } } } }[] | null)?.[0]?.result.data.json.items,
  search() {
    return bullstudioJobs(BIG, 0, 'no-such-job')
  },
}

/** One page of a failed tab, newest first, as Bullstudio's jobs table asks for it. */
function bullstudioJobs(queue: string, offset: number, search?: string) {
  const input = {
    queueName: queue,
    prefix: 'bull',
    status: 'failed',
    ...(search ? { search } : {}),
    sortField: 'timestamp',
    sortOrder: 'desc',
    limit: 100,
    offset,
  }
  return trpc(bullstudio.base, [['jobs.listSummary', { json: input }]])
}

/** Bullpane's free edition, as `npx bullpane --redis <redis>` runs it.
 * It finds queues itself and keeps its settings in SQLite. Its search is resumable: each request
 * reads up to 1,000 jobs and 8 MB of payloads inside Redis, matching ids, names, payloads and
 * errors, and returns a cursor. */
function bullpaneServer(): Server {
  let dataDir = ''
  return {
    name: 'Bullpane',
    base: 'http://127.0.0.1:3305/api',
    async start() {
      dataDir = mkdtempSync(join(tmpdir(), 'bullpane-bench-'))
      const t = performance.now()
      const cli = join(BULLPANE_DIR!, 'node_modules/bullpane/bin/bullpane.mjs')
      const child = launch(process.execPath, [cli, '--redis', REDIS_URL, '--port', '3305', '--data-dir', dataDir], {
        stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, NODE_ENV: 'production' },
      })
      child.once('exit', () => rmSync(dataDir, { recursive: true, force: true }))
      await waitFor(`${this.base}/connections`, 60_000, 10)
      const { body } = await get(`${this.base}/connections`)
      this.connectionId = (body as { id: string }[])[0].id
      await untilListed(this, this.queues(1)[0])
      this.readyMs = performance.now() - t
      return child
    },
    queuePages: 1,
    queues() {
      return [`${this.base}/connections/${this.connectionId}/queues`]
    },
    // Its overview polls the queue list, the connection overview and every connection's health.
    poll() {
      const c = `${this.base}/connections/${this.connectionId}`
      return [`${c}/queues`, `${c}/overview`, `${this.base}/health/connections`]
    },
    queueTotal: (body) => (body as unknown[] | null)?.length,
    jobsPage(start = 0, queue = BIG) {
      return `${this.base}/connections/${this.connectionId}/queues/${queue}/jobs?state=failed&page=${start / 100 + 1}&pageSize=100`
    },
    dataSearch(cursor) {
      return `${this.base}/connections/${this.connectionId}/queues/${BIG}/jobs/search?state=failed&q=no-such-text&cursor=${cursor}`
    },
    nextCursor: (body) => (body as { nextCursor: string | null }).nextCursor,
    scanned: (body) => (body as { scanned?: number }).scanned,
  }
}

/** QueueDash's standalone image with queue discovery on. Its UI lists queues with queue.list, then
 * fetches each queue in the sidebar (100 of them) with queue.byName, 4 to a request; a refresh
 * here does the same and leaves out the per-queue metrics charts its overview also fetches. Its
 * job filter reads at most 5,000 jobs, so it has no search row. */
function queuedashServer(): Server {
  let pid = () => 0
  return {
    name: 'QueueDash',
    base: 'http://127.0.0.1:3306/trpc',
    async start() {
      const t = performance.now()
      const run = docker(QUEUEDASH_IMAGE!, {
        PORT: '3306',
        // Discovery stops at 100 queues unless maxQueues is raised (up to 1,000).
        QUEUES_CONFIG_JSON: JSON.stringify({
          discovery: { type: 'bullmq', connectionUrl: REDIS_URL, prefix: 'bull', maxQueues: 1000 },
        }),
      })
      pid = run.pid
      await untilListed(this, this.queues(1)[0])
      this.readyMs = performance.now() - t
      return run.child
    },
    pid: () => pid(),
    queuePages: 1,
    queues() {
      const names = allQueues().sort().slice(0, 100)
      const byName = Array.from({ length: names.length / 4 }, (_, i) =>
        trpc(
          this.base,
          names.slice(i * 4, i * 4 + 4).map((queueName) => ['queue.byName', { queueName }])
        )
      )
      return [trpc(this.base, [['queue.list', {}]]), ...byName]
    },
    queueTotal: (body) => (body as { result: { data: unknown[] } }[] | null)?.[0]?.result.data.length,
    jobsPage(start = 0, queue = BIG) {
      const input = {
        queueName: queue,
        limit: 100,
        status: 'failed',
        sort: 'queue',
        direction: 'forward',
        ...(start ? { cursor: start } : {}),
      }
      return trpc(this.base, [['job.list', input]])
    },
    jobsIn: (body) => (body as { result: { data: { jobs: unknown[] } } }[] | null)?.[0]?.result.data.jobs,
  }
}

/** Workbench's standalone image (a Bun server). It doesn't find queues: QUEUE_NAMES lists every
 * one. Its search reads about 50 jobs a state, so it has no search row. */
function workbenchServer(): Server {
  let pid = () => 0
  return {
    name: 'Workbench',
    base: 'http://127.0.0.1:3307/api',
    async start() {
      const t = performance.now()
      const run = docker(WORKBENCH_IMAGE!, { PORT: '3307', REDIS_URL, QUEUE_NAMES: allQueues().join(',') })
      pid = run.pid
      await untilListed(this, this.queues(1)[0])
      this.readyMs = performance.now() - t
      return run.child
    },
    pid: () => pid(),
    queuePages: 1,
    // Its overview polls the queue list and the overview, which repeats every queue's counts.
    queues() {
      return [`${this.base}/queues`, `${this.base}/overview`]
    },
    queueTotal: (body) => (body as unknown[] | null)?.length,
    jobsPage(start = 0, queue = BIG) {
      return `${this.base}/queues/${queue}/jobs?status=failed&limit=100${start ? `&cursor=${start}` : ''}`
    },
    jobsIn: (body) => (body as { data?: unknown[] } | null)?.data,
  }
}

/** Arena mounted in Express, the way its README sets it up for BullMQ, with every queue named. Its
 * home page lists queue names without counts (each queue's page shows its own), and it has no
 * search. Its pages are HTML. */
const ARENA_APP = `
const Arena = require('bull-arena'); const { Queue, FlowProducer } = require('bullmq'); const express = require('express')
const app = express()
const queues = process.env.QUEUES.split(',').map((name) => ({ type: 'bullmq', name, hostId: 'bench', redis: { url: process.env.REDIS_URL } }))
app.use('/', Arena({ BullMQ: Queue, FlowBullMQ: FlowProducer, queues }, { disableListen: true }))
app.listen(3308)`
const arena: Server = {
  name: 'Arena',
  base: 'http://127.0.0.1:3308',
  async start() {
    const t = performance.now()
    // -e resolves require() from the working directory, where Arena is installed.
    const child = launch(process.execPath, ['-e', ARENA_APP], {
      cwd: ARENA_DIR,
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, NODE_ENV: 'production', REDIS_URL, QUEUES: allQueues().join(',') },
    })
    await untilListed(this, this.queues(1)[0])
    this.readyMs = performance.now() - t
    return child
  },
  queuePages: 1,
  queues() {
    return [`${this.base}/`]
  },
  queueTotal: (_body, text) => Number(/bench <span class="badge">(\d+)</.exec(text)?.[1]),
  jobsPage(start = 0, queue = BIG) {
    return `${this.base}/bench/${queue}/failed?page=${start / 100 + 1}&pageSize=100`
  },
  jobsIn: (_body, text) => [...new Set(text.match(/data-job-id="[^"]+"/g))],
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
      const child = launch(process.execPath, ['--max-semi-space-size=1', 'dist/server.js'], {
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
    jobsPage(start = 0, queue = BIG) {
      return `${this.base}/c/default/queues/${queue}/jobs?state=failed&start=${start}&pageSize=100`
    },
    // One filtered read: it reads every job in the tab, 5,000 per Redis script, and says how many.
    search() {
      return `${this.base}/c/default/queues/${BIG}/jobs?tab=failed&name=no-such-job`
    },
    dataSearch() {
      return `${this.base}/c/default/queues/${BIG}/jobs?tab=failed&data=no-such-text`
    },
    scanned: (body) => (body as { scanned?: number }).scanned,
  }
}

async function clientCount(redis: Redis): Promise<number> {
  const list = (await redis.client('LIST')) as string
  return list.trim().split('\n').length
}

async function run(server: Server, redis: Redis) {
  const before = await clientCount(redis)
  const child = await server.start()
  const pid = server.pid?.() ?? child.pid!
  const out: Record<string, string | number> = {}
  try {
    if (server.readyMs) out['Start until the queue list shows every queue (ms)'] = server.readyMs.toFixed(0)
    await sleep(2000)
    out['Idle RSS after start (MB)'] = rssMB(pid).toFixed(0)
    const idleCpuStart = cpuMs(pid)
    const idleCpuAt = performance.now()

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

    // The dashboard's own CPU over the same quiet stretch, its first readings included.
    out['Dashboard CPU, nobody looking (ms a minute)'] = Math.round(
      ((cpuMs(pid) - idleCpuStart) * 60_000) / (performance.now() - idleCpuAt)
    )

    // 1. A dashboard open on the queue list, refreshing every page of queues 10 times.
    const pages = server.queuePages ?? Math.ceil((QUEUES + 1) / 50)
    const overview = await withPeak(pid, async () => {
      for (let round = 0; round < 10; round++) {
        for (let page = 1; page <= pages; page++) {
          const responses = await Promise.all(server.queues(page).map(get))
          for (const r of responses) if (r.status !== 200) throw new Error(`queue list failed: HTTP ${r.status}`)
          if (round === 0 && page === 1) {
            const { body, text } = responses[0]
            const total = server.queueTotal ? server.queueTotal(body, text) : (body as { total?: number }).total
            if (total !== QUEUES + 1) throw new Error(`${server.name} listed ${total} queues, expected ${QUEUES + 1}`)
          }
        }
      }
    })
    out['Queue list: peak RSS (MB)'] = overview.peakMB.toFixed(0)
    out['Redis connections held'] = (await clientCount(redis)) - before

    // The back-to-back rounds above mostly hit short-lived caches. The app polls every few
    // seconds, so time the requests its home page polls at once the way it does: 2.5 s apart,
    // past any 2 s cache, for BENCH_POLL_S (a minute; 300 covers Bullship's 5-minute reread). A server that keeps the list warm while it is polled
    // answers these from memory, so the minute's commands say what that costs Redis, along with
    // any background work (rescans, monitors) a server does meanwhile. Commands, not Redis CPU:
    // over a minute Redis's own housekeeping, about 110 ms, would drown the difference.
    const poll = server.poll?.() ?? server.queues(1)
    const refresh: number[] = []
    let bytes = 0
    await sleep(2500)
    const minuteStart = await redisCost(redis)
    const minuteCpu = cpuMs(pid)
    const pollStart = performance.now()
    while (performance.now() - pollStart < POLL_MS) {
      const t = performance.now()
      const responses = await Promise.all(poll.map(get))
      refresh.push(performance.now() - t)
      bytes = responses.reduce((n, r) => n + r.bytes, 0)
      await sleep(2500)
    }
    const minuteEnd = await redisCost(redis)
    // Per minute of the time actually polled: a slow server fits fewer refreshes in it.
    const perMinute = 60_000 / (performance.now() - pollStart)
    const pollCpu = Math.round((cpuMs(pid) - minuteCpu) * perMinute)
    out['Queue list: refresh polled every 2.5 s, median (ms)'] = median(refresh).toFixed(0)
    out['Queue list: polled response size (KB)'] = (bytes / 1024).toFixed(0)
    out['Redis commands per minute, polled'] = Math.round((minuteEnd.billed - minuteStart.billed) * perMinute)
    out['Dashboard CPU, polled (ms a minute)'] = pollCpu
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
    const listed = (r: Awaited<ReturnType<typeof get>>) =>
      r.status === 200
        ? (server.jobsIn ? server.jobsIn(r.body, r.text) : (r.body as { jobs?: unknown[] }).jobs)?.length
        : -1
    if (listed(jobs.result[0]) !== 100)
      throw new Error(`${server.name} jobs page returned ${listed(jobs.result[0])} jobs`)
    out['Failed jobs page: response size (KB)'] = (jobs.result[0].bytes / 1024).toFixed(0)
    out['Failed jobs page: median time (ms)'] = median(jobs.result.map((r) => r.ms)).toFixed(0)
    out['Failed jobs page: peak RSS (MB)'] = jobs.peakMB.toFixed(0)
    // The same page deep in the tab (jobs 15,001 to 15,100), and a small queue's 20 failed jobs.
    const deep: number[] = []
    const small: number[] = []
    const deepStart = Math.min(15_000, BIG_JOBS - 100)
    for (let i = 0; i < 10; i++) {
      const d = await get(server.jobsPage(deepStart))
      if (listed(d) !== 100) throw new Error(`${server.name} deep jobs page returned ${listed(d)} jobs`)
      deep.push(d.ms)
      const s = await get(server.jobsPage(0, 'queue-0000'))
      if (listed(s) !== 20) throw new Error(`${server.name} small queue's jobs page returned ${listed(s)} jobs`)
      small.push(s.ms)
    }
    out[`Failed jobs page from job ${(deepStart + 1).toLocaleString('en')}: median time (ms)`] = median(deep).toFixed(0)
    out['Small queue, its 20 failed jobs: median time (ms)'] = median(small).toFixed(0)

    // 3. Searching the big queue's failed tab for a job name, then for text in the payloads. Nothing
    // matches, so a search reads the whole tab, in one request or by following its cursor. Where
    // a response says how many jobs it read, the bench checks it read all of them.
    const searchAll = async (url: (cursor: Cursor) => string) => {
      let cursor: Cursor | null = 0
      let scanned: number | undefined
      while (cursor !== null) {
        const res = await get(url(cursor))
        if (res.status !== 200) throw new Error(`search failed: HTTP ${res.status} ${res.text.slice(0, 300)}`)
        const n = server.scanned?.(res.body)
        if (n !== undefined) scanned = (scanned ?? 0) + n
        cursor = server.nextCursor ? server.nextCursor(res.body) : null
      }
      if (scanned !== undefined && scanned < BIG_JOBS)
        throw new Error(`${server.name}'s search read ${scanned} of ${BIG_JOBS} jobs`)
    }
    for (const [label, url] of [
      ['Name search, every job', server.search?.bind(server)],
      ['Payload text search, every job', server.dataSearch?.bind(server)],
    ] as const) {
      if (!url) continue
      const one = await withPeak(pid, async () => {
        const t = performance.now()
        await searchAll(url)
        return performance.now() - t
      })
      out[`${label}: time (ms)`] = one.result.toFixed(0)
      out[`${label}: peak RSS (MB)`] = one.peakMB.toFixed(0)
      // 4. Five people running the same search at once.
      const five = await withPeak(pid, () => Promise.all(Array.from({ length: 5 }, () => searchAll(url))))
      out[`${label}, 5 at once: peak RSS (MB)`] = five.peakMB.toFixed(0)
    }

    await sleep(5000)
    out['RSS after load, 5 s idle (MB)'] = rssMB(pid).toFixed(0)
    // Some tools open connections per queue as queues are opened, not at start.
    out['Redis connections held after load'] = (await clientCount(redis)) - before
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

  // Bullship first, so its rows, which include every measure, set the table's order.
  const servers = [
    bullshipServer(false),
    bullshipServer(true),
    ...(DURABULL_DIR ? [durabullServer(false), durabullServer(true)] : []),
    ...(BULL_BOARD_BIN ? [bullBoardServer(false), bullBoardServer(true)] : []),
    ...(BULLSTUDIO_DIR ? [bullstudio] : []),
    ...(BULLPANE_DIR ? [bullpaneServer()] : []),
    ...(QUEUEDASH_IMAGE ? [queuedashServer()] : []),
    ...(WORKBENCH_IMAGE ? [workbenchServer()] : []),
    ...(ARENA_DIR ? [arena] : []),
  ]
  const runs: Record<string, Array<Record<string, string | number>>> = {}
  // A tool that fails is reported and left out of later rounds, so one tool can't sink a long run.
  const failed: Record<string, string> = {}
  for (let i = 0; i < RUNS; i++)
    for (const server of servers) {
      if (failed[server.name]) continue
      console.log(`Run ${i + 1}/${RUNS}: ${server.name}…`)
      try {
        ;(runs[server.name] ??= []).push(await run(server, redis))
      } catch (error) {
        failed[server.name] = (error as Error).message
        delete runs[server.name]
        // A start that failed leaves its process running; stop it so it can't hold the bench open.
        for (const child of launched) if (child.exitCode === null) child.kill('SIGTERM')
        console.error(`${server.name} failed: ${failed[server.name]}`)
      }
    }
  for (const [name, error] of Object.entries(failed)) console.log(`${name} failed and has no results: ${error}`)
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
  const rows = [...new Set(Object.values(results).flatMap((r) => Object.keys(r)))]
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

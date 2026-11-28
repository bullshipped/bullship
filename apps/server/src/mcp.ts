// The MCP server: POST /api/mcp, Streamable HTTP without sessions, answering in plain JSON. Every
// tool calls Bullship's own /api routes with the caller's token (or session), so a tool can do
// exactly what that caller could do in the app: the same role checks, body limits, bounded Redis
// scripts and activity log. Tools answer in short summaries, not raw jobs, so an agent reading a
// failing queue gets a few lines per error group instead of thousands of stack traces.
//
// Read tools are open to viewers. Operators also get a short list of write tools (retry, promote,
// pause, resume). Nothing that deletes jobs or queues is offered over MCP.
import type { Context } from 'hono'
import {
  atLeast,
  ERROR_WINDOWS,
  JOB_TABS,
  QUEUE_FILTERS,
  verdictOf,
  type AlertsResponse,
  type ConnectionsResponse,
  type ErrorTabResponse,
  type JobDetail,
  type JobListResponse,
  type JobLogsResponse,
  type JobSummary,
  type QueueDetail,
  type QueueListResponse,
  type QueueSummary,
  type Role,
  type TextField,
  type WorkerTabResponse,
} from '@bullship/shared'
import bullshipPkg from '../package.json' with { type: 'json' }
import type { AuthEnv } from './auth.ts'

/** Calls an /api route as the caller; throws ToolError with the API's message on a 4xx or 5xx. */
export type ApiCall = (path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>

export class ToolError extends Error {}

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
/** Tool calls one caller may have running at once; more wait for a free slot by being refused. */
const MAX_IN_FLIGHT = 4
/** Characters of job data, return values and traces a tool answer includes. */
const TEXT_MAX = 4_000

interface Tool {
  name: string
  title: string
  description: string
  role: Extract<Role, 'viewer' | 'operator'>
  properties: Record<string, unknown>
  required?: string[]
  run(args: Args, call: ApiCall): Promise<unknown>
}

type Args = Record<string, unknown>
const enc = encodeURIComponent
const iso = (ms?: number | null) => (ms ? new Date(ms).toISOString() : undefined)

const str = (a: Args, k: string, required = true): string | undefined => {
  const v = a[k]
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`Give ${k}`)
    return undefined
  }
  if (typeof v !== 'string' && typeof v !== 'number') throw new ToolError(`${k} must be a string`)
  return String(v)
}
const int = (a: Args, k: string, fallback: number, max: number) => {
  const v = a[k] === undefined ? fallback : Number(a[k])
  if (!Number.isInteger(v) || v < 0) throw new ToolError(`${k} must be a whole number`)
  return Math.min(v, max)
}
const oneOf = <T extends string>(a: Args, k: string, allowed: readonly T[], fallback: T): T => {
  const v = a[k] ?? fallback
  if (!(allowed as readonly unknown[]).includes(v)) throw new ToolError(`${k} is one of ${allowed.join(', ')}`)
  return v as T
}

/** The connection id; may be left out when there is only one. */
async function conn(a: Args, call: ApiCall): Promise<string> {
  const given = str(a, 'connection', false)
  if (given) return given
  const { connections } = (await call('/connections')) as ConnectionsResponse
  if (connections.length === 1) return connections[0]!.id
  throw new ToolError(
    `Give connection: one of ${connections.map((c) => c.id).join(', ') || '(none yet; an admin adds one in Bullship)'}`
  )
}

const text = (f?: TextField) =>
  f &&
  (f.value.length > TEXT_MAX || f.truncated
    ? `${f.value.slice(0, TEXT_MAX)}… (${f.bytes.toLocaleString('en-US')} bytes in all; open the job in Bullship for the rest)`
    : f.value)

function queueLine(q: QueueSummary) {
  return {
    name: q.name,
    status: verdictOf(q).word,
    why: q.health.label,
    waiting: q.counts.waiting + q.counts.prioritized,
    active: q.counts.active,
    delayed: q.counts.delayed,
    failed: q.counts.failed,
    completedKept: q.counts.completed,
    workers: q.workers ?? 'unknown',
    last30min: q.recent ?? undefined,
    ...(q.isPaused && { paused: true }),
  }
}

function jobLine(j: JobSummary) {
  return {
    id: j.id,
    name: j.name,
    state: j.state,
    added: iso(j.timestamp),
    started: iso(j.processedOn),
    finished: iso(j.finishedOn),
    attempts: j.maxAttempts ? `${j.attemptsMade} of ${j.maxAttempts}` : j.attemptsMade,
    ...(j.failedReason && { error: j.failedReason }),
    ...(j.delay && { delayMs: j.delay }),
    ...(j.priority && { priority: j.priority }),
  }
}

const CONN = {
  connection: { type: 'string', description: 'Connection id from list_connections; optional when there is only one.' },
}
const QUEUE = { ...CONN, queue: { type: 'string', description: 'Queue name' } }
const JOB = { ...QUEUE, id: { type: 'string', description: 'Job id' } }
const qp = async (a: Args, call: ApiCall) => `/c/${enc(await conn(a, call))}/queues/${enc(str(a, 'queue')!)}`

const TOOLS: Tool[] = [
  {
    name: 'list_connections',
    title: 'List connections',
    description: 'The Redis connections Bullship watches, with their id, name and whether Redis answers.',
    role: 'viewer',
    properties: {},
    async run(_, call) {
      const { connections } = (await call('/connections')) as ConnectionsResponse
      return connections.map((c) => ({
        id: c.id,
        name: c.name,
        prefix: c.prefix,
        state: c.state,
        ...(c.lastError && { error: c.lastError }),
      }))
    },
  },
  {
    name: 'list_queues',
    title: 'List queues',
    description:
      'Queues on a connection, worst first, each with a one-word status (Failing, Stalled, Degraded, Healthy, Idle, Paused), the reason, job counts, workers and the last 30 minutes. Use filter "attention" to see only queues with a problem.',
    role: 'viewer',
    properties: {
      ...CONN,
      filter: { type: 'string', enum: QUEUE_FILTERS, description: 'Default all' },
      search: { type: 'string', description: 'Part of the queue name' },
      page: { type: 'integer', minimum: 1, description: '100 queues a page' },
    },
    async run(a, call) {
      const c = await conn(a, call)
      const params = new URLSearchParams({
        list: 'flat',
        sort: 'health',
        pageSize: '100',
        page: String(Math.max(1, int(a, 'page', 1, 10_000))),
        filter: oneOf(a, 'filter', QUEUE_FILTERS, 'all'),
      })
      const search = str(a, 'search', false)
      if (search) params.set('search', search)
      const r = (await call(`/c/${enc(c)}/queues?${params.toString()}`)) as QueueListResponse
      return {
        connection: c,
        total: r.total,
        needAttention: r.overall.attention,
        ...(r.truncated && { note: 'Discovery stopped at the queue cap; the list is partial.' }),
        page: r.page,
        pages: Math.max(1, Math.ceil(r.total / r.pageSize)),
        queues: r.queues.map(queueLine),
      }
    },
  },
  {
    name: 'get_queue',
    title: 'Get a queue',
    description:
      "One queue's health: status and reason, counts, workers, throughput now and an hour ago, the oldest waiting job, and the next scheduled run.",
    role: 'viewer',
    properties: QUEUE,
    required: ['queue'],
    async run(a, call) {
      const q = (await call(await qp(a, call))) as QueueDetail
      return {
        ...queueLine(q),
        last24h: q.day ?? undefined,
        finishedPer5minHourAgo: q.hourAgo ?? undefined,
        oldestWaitingAdded: iso(q.backlog.oldestWaitingAt),
        addedPerMin: q.backlog.addedPerMin,
        lastFinished: iso(q.backlog.lastFinishedAt),
        nextScheduledRun: iso(q.backlog.nextScheduledAt),
        schedulers: q.schedulerCount,
        workerList: q.workerList.slice(0, 20).map((w) => ({ name: w.name, addr: w.addr, idleSeconds: w.idle })),
      }
    },
  },
  {
    name: 'list_jobs',
    title: 'List jobs',
    description:
      'Jobs in one queue, newest first, by state. Filter by job name or by error (the error text from list_errors). Filters read at most the newest 5,000 jobs of the state and say how many they read.',
    role: 'viewer',
    properties: {
      ...QUEUE,
      state: { type: 'string', enum: Object.keys(JOB_TABS), description: 'Default failed' },
      name: { type: 'string', description: 'Part of the job name' },
      error: { type: 'string', description: 'An error from list_errors, exactly as given there' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 20' },
      start: { type: 'integer', minimum: 0, description: 'Skip this many, to page' },
    },
    required: ['queue'],
    async run(a, call) {
      const params = new URLSearchParams({
        tab: oneOf(a, 'state', Object.keys(JOB_TABS), 'failed'),
        pageSize: String(Math.max(1, int(a, 'limit', 20, 50))),
        start: String(int(a, 'start', 0, 1_000_000)),
      })
      const name = str(a, 'name', false)
      const error = str(a, 'error', false)
      if (name) params.set('name', name)
      if (error) params.set('err', error)
      const r = (await call(`${await qp(a, call)}/jobs?${params.toString()}`)) as JobListResponse
      return {
        total: r.total,
        ...(r.scanned !== undefined && { scanned: r.scanned }),
        start: r.start,
        jobs: r.jobs.map(jobLine),
      }
    },
  },
  {
    name: 'get_job',
    title: 'Get a job',
    description:
      "One job: its state, times, each attempt's error and stack trace, its data and options, and the return value. Long fields are cut at 4,000 characters.",
    role: 'viewer',
    properties: JOB,
    required: ['queue', 'id'],
    async run(a, call) {
      const j = (await call(`${await qp(a, call)}/jobs/${enc(str(a, 'id')!)}`)) as JobDetail
      return {
        id: j.id,
        name: j.name,
        state: j.state,
        added: iso(j.timestamp),
        started: iso(j.processedOn),
        finished: iso(j.finishedOn),
        attempts: j.maxAttempts ? `${j.attemptsMade} of ${j.maxAttempts}` : j.attemptsMade,
        backoff: j.backoff,
        ...(j.delay && { delayMs: j.delay }),
        ...(j.priority && { priority: j.priority }),
        worker: j.worker,
        parent: j.parent,
        progress: j.progress,
        attemptList: j.attempts.map((t) => ({
          n: t.n,
          outcome: t.outcome,
          started: iso(t.startedAt),
          finished: iso(t.finishedAt),
          error: text(t.reason),
          stack: text(t.trace),
        })),
        data: text(j.data),
        opts: text(j.opts),
        returnvalue: text(j.returnvalue),
        logLines: j.logCount,
      }
    },
  },
  {
    name: 'get_job_logs',
    title: "Read a job's logs",
    description: 'The lines the job logged with job.log(), oldest first.',
    role: 'viewer',
    properties: {
      ...JOB,
      start: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 50' },
    },
    required: ['queue', 'id'],
    async run(a, call) {
      const params = new URLSearchParams({
        start: String(int(a, 'start', 0, 1_000_000)),
        pageSize: String(Math.max(1, int(a, 'limit', 50, 100))),
      })
      const r = (await call(
        `${await qp(a, call)}/jobs/${enc(str(a, 'id')!)}/logs?${params.toString()}`
      )) as JobLogsResponse
      return {
        total: r.total,
        start: r.start,
        logs: r.logs.map((l) => (l.length > 1_000 ? `${l.slice(0, 1_000)}…` : l)),
      }
    },
  },
  {
    name: 'list_errors',
    title: 'List errors',
    description:
      "A queue's failed jobs grouped by error, most failures first: how many, first and last seen, the job names it hit, the latest job, and whether it is new, spiking, muted, resolved or back after being resolved. Start here to explain why a queue fails.",
    role: 'viewer',
    properties: { ...QUEUE, window: { type: 'string', enum: ERROR_WINDOWS, description: 'Default 24h' } },
    required: ['queue'],
    async run(a, call) {
      const window = oneOf(a, 'window', ERROR_WINDOWS, '24h')
      const r = (await call(`${await qp(a, call)}/error-groups?window=${window}`)) as ErrorTabResponse
      return {
        window,
        failedJobs: r.failed,
        read: r.sampled,
        groups: r.groups.slice(0, 20).map((g) => ({
          error: g.fp,
          count: g.count,
          status: g.regressed ? 'regressed' : g.status,
          ...(g.isNew && { new: true }),
          ...(g.spiking && { spiking: true }),
          firstSeen: iso(g.firstAt),
          lastSeen: iso(g.lastAt),
          jobNames: g.names.slice(0, 5).map((n) => `${n.name} (${n.count})`),
          latestJob: {
            id: g.latest.id,
            name: g.latest.name,
            attempts: `${g.latest.attemptsMade} of ${g.latest.maxAttempts}`,
          },
          messages: g.messages.slice(0, 3).map((m) => m.text),
          ...(g.distinct > 3 && { distinctMessages: g.distinct }),
        })),
        ...(r.groups.length > 20 && { moreGroups: r.groups.length - 20 }),
      }
    },
  },
  {
    name: 'list_workers',
    title: 'List workers',
    description:
      'Workers connected to a queue, what each is running, and its completed and failed runs in the last hour.',
    role: 'viewer',
    properties: QUEUE,
    required: ['queue'],
    async run(a, call) {
      const r = (await call(`${await qp(a, call)}/workers`)) as WorkerTabResponse
      return {
        ...(!r.canList && { note: 'This Redis refuses CLIENT LIST, so connected workers are unknown.' }),
        activeJobs: r.activeTotal,
        workers: r.workers.slice(0, 50).map((w) => ({
          name: w.name,
          addrs: w.addrs,
          connectedSeconds: w.age,
          idleSeconds: w.idle,
          running: w.active.slice(0, 5).map((j) => `${j.id} ${j.name}`),
          ...(w.active.length > 5 && { runningMore: w.active.length - 5 }),
          completedLastHour: w.completed,
          failedLastHour: w.failed,
        })),
        lastFinishedBy: r.last ? { worker: r.last.name, at: iso(r.last.at) } : undefined,
      }
    },
  },
  {
    name: 'list_alerts',
    title: 'List alert rules',
    description: "A connection's alert rules and which are firing now, on which queues, with the latest reading.",
    role: 'viewer',
    properties: CONN,
    async run(a, call) {
      const r = (await call(`/c/${enc(await conn(a, call))}/alerts`)) as AlertsResponse
      return r.rules.map((rule) => ({
        name: rule.name,
        status: rule.status,
        metric: rule.metric,
        rule: `${rule.op} ${rule.threshold}`,
        ...(rule.firing && { firingSince: iso(rule.firingSince), firingOn: rule.firingOn }),
        value: rule.value,
        ...(rule.problem && { problem: rule.problem }),
      }))
    },
  },
  {
    name: 'retry_job',
    title: 'Retry a job',
    description: 'Moves one failed or completed job back to waiting, so a worker runs it again.',
    role: 'operator',
    properties: JOB,
    required: ['queue', 'id'],
    run: async (a, call) => call(`${await qp(a, call)}/jobs/${enc(str(a, 'id')!)}/retry`, { method: 'POST', body: {} }),
  },
  {
    name: 'retry_failed_jobs',
    title: 'Retry failed jobs',
    description:
      "Retries a queue's failed jobs, at most 1,000 per call. Give error (from list_errors) to retry only the jobs that failed with it, which is usually what you want once the cause is fixed.",
    role: 'operator',
    properties: {
      ...QUEUE,
      error: { type: 'string', description: 'An error from list_errors, exactly as given there' },
    },
    required: ['queue'],
    async run(a, call) {
      const base = await qp(a, call)
      const error = str(a, 'error', false)
      return error
        ? call(`${base}/jobs-bulk/retry`, { method: 'POST', body: { tab: 'failed', filter: { err: error } } })
        : call(`${base}/bulk/retry?state=failed`, { method: 'POST', body: {} })
    },
  },
  {
    name: 'promote_job',
    title: 'Run a delayed job now',
    description: 'Moves one delayed job to waiting, so it runs without waiting out its delay.',
    role: 'operator',
    properties: JOB,
    required: ['queue', 'id'],
    run: async (a, call) =>
      call(`${await qp(a, call)}/jobs/${enc(str(a, 'id')!)}/promote`, { method: 'POST', body: {} }),
  },
  {
    name: 'pause_queue',
    title: 'Pause a queue',
    description: 'Workers stop taking new jobs from the queue until it is resumed. Running jobs finish.',
    role: 'operator',
    properties: QUEUE,
    required: ['queue'],
    run: async (a, call) => call(`${await qp(a, call)}/pause`, { method: 'POST', body: {} }),
  },
  {
    name: 'resume_queue',
    title: 'Resume a queue',
    description: 'Workers take jobs from a paused queue again.',
    role: 'operator',
    properties: QUEUE,
    required: ['queue'],
    run: async (a, call) => call(`${await qp(a, call)}/resume`, { method: 'POST', body: {} }),
  },
]

const visible = (role: Role) => TOOLS.filter((t) => atLeast(role, t.role))

interface RpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

const inFlight = new Map<string, number>()

/** POST /api/mcp. `call` makes /api requests as this request's caller. */
export async function mcp(c: Context<AuthEnv>, call: ApiCall): Promise<Response> {
  let message: unknown
  try {
    message = await c.req.json()
  } catch {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Expected a JSON-RPC message' } }, 400)
  }
  const user = c.get('user')
  const batch = Array.isArray(message)
  const answers = (
    await Promise.all(
      (batch ? (message as unknown[]) : [message]).map((m) => answer(m as RpcRequest, user.role, user.id, call))
    )
  ).filter((a): a is NonNullable<typeof a> => a !== undefined)
  // Notifications and responses get no answer.
  if (!answers.length) return c.body(null, 202)
  return c.json(batch ? answers : answers[0])
}

async function answer(m: RpcRequest, role: Role, caller: string, call: ApiCall) {
  if (!m || typeof m !== 'object' || Array.isArray(m))
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Not a JSON-RPC request' } }
  if (typeof m.method !== 'string')
    return 'id' in m && !('result' in m || 'error' in m)
      ? { jsonrpc: '2.0', id: m.id ?? null, error: { code: -32600, message: 'Not a JSON-RPC request' } }
      : undefined
  if (m.id === undefined) return undefined
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result })
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } })
  switch (m.method) {
    case 'initialize': {
      const asked = typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : ''
      return ok({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'bullship', title: 'Bullship', version: bullshipPkg.version },
        instructions:
          'Bullship watches BullMQ queues in Redis. To find what is wrong: list_queues with filter "attention", then get_queue and list_errors on a failing queue, then get_job on its latest job. Times are UTC. ' +
          (atLeast(role, 'operator')
            ? "Write tools act as this token and are recorded in Bullship's activity log; nothing here deletes jobs or queues."
            : 'This token is a viewer, so it can only read.'),
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({
        tools: visible(role).map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: {
            type: 'object',
            properties: t.properties,
            ...(t.required && { required: t.required }),
            additionalProperties: false,
          },
          annotations: {
            title: t.title,
            readOnlyHint: t.role === 'viewer',
            destructiveHint: false,
            idempotentHint: t.role === 'viewer' || t.name.startsWith('pause') || t.name.startsWith('resume'),
            openWorldHint: false,
          },
        })),
      })
    case 'tools/call': {
      const name = m.params?.name
      const tool = TOOLS.find((t) => t.name === name)
      if (!tool) return fail(-32602, `Unknown tool: ${String(name)}`)
      if (!atLeast(role, tool.role))
        return ok(
          result(
            `${tool.name} needs the ${tool.role} role; this token is ${role === 'viewer' ? 'a' : 'an'} ${role}.`,
            true
          )
        )
      const args = m.params?.arguments ?? {}
      if (typeof args !== 'object' || Array.isArray(args)) return fail(-32602, 'arguments must be an object')
      const running = inFlight.get(caller) ?? 0
      if (running >= MAX_IN_FLIGHT)
        return ok(
          result(`${MAX_IN_FLIGHT} tool calls are already running for this caller; wait for one to finish.`, true)
        )
      inFlight.set(caller, running + 1)
      try {
        const out = await tool.run(args as Args, call)
        return ok(result(JSON.stringify(out, null, 1)))
      } catch (e) {
        if (e instanceof ToolError) return ok(result(e.message, true))
        throw e
      } finally {
        const n = (inFlight.get(caller) ?? 1) - 1
        if (n) inFlight.set(caller, n)
        else inFlight.delete(caller)
      }
    }
    default:
      return fail(-32601, `Method not found: ${m.method}`)
  }
}

const result = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError && { isError }) })

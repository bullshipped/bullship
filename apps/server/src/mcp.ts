// The MCP server: POST /api/mcp, Streamable HTTP without sessions, answering in plain JSON. Every
// tool calls Bullship's own /api routes with the caller's token (or session), so a tool can do
// exactly what that caller could do in the app: the same role checks, body limits, bounded Redis
// scripts and activity log. Tools answer in short summaries, not raw jobs, so an agent reading a
// failing queue gets a few lines per error group instead of thousands of stack traces.
//
// Read tools are open to viewers. Operators also get a short list of write tools (retry, promote,
// change a job, pause, resume, and remove_jobs). The only delete is remove_jobs: failed jobs
// matching an exact job name or error, after a first call says how many and a second confirms that
// count. Nothing removes queues, drains them, or deletes jobs in other states.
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
  type JobTraceResponse,
  type QueueDetail,
  type QueueListResponse,
  type QueueSummary,
  type Role,
  type TextField,
  type WorkerTabResponse,
} from '@bullship/shared'
import bullshipPkg from '../package.json' with { type: 'json' }
import type { AuthEnv } from './auth.ts'
import type { RunTimesResponse } from './queues.ts'

/** Calls an /api route as the caller; throws ToolError with the API's message on a 4xx or 5xx. */
export type ApiCall = (path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>

export class ToolError extends Error {}

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
// brand/bullship-avatar.png at 128 px, inline so clients show it without reaching GitHub or this
// host's address; MCP 2025-11-25 allows data: URIs for icons.
const ICON = {
  src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAAAAADmVT4XAAAEo0lEQVR42u2aTYgcRRTH36vq2fnYndnNzkiS3dVNInhSUYMuiCjRLApKEBEREd3MGkEPHkRz0D2oIPgBXjyoOYggXpT4AUEPQkJwEokiggrREMSwioQYdzezM9PTVfWeh00kq2t31UwnDVJ1mGGGnq5f/+u9/3vV01iCbIcAD+ABPIAH8AAewAN4AA/gATyAB/ifAyBmC4BRlDCDzF1Qfdv3RL8XODsFkMUHo12RHQAFX17xVpRlDMj2sXsfWJYZBiGBeqqsMTMAKpabV93dEZkFoRpbZ+g+5KwABG8tc3vr5SFmlQVwp0ZVu1aLbADk8tTNTcnyashKAdhdJEDaApwJQK65c8eiBDRVSVkA5JamXlkWAMAFmUEWYG7pmvcLKxak6eIDBLy0fV+1IwCA5YK+yEGIgThDcx9V2hIAgOWJmGmCdGcGQETutuRdz0wtkjxbk4/GSeVw7tjBAADEZAzAxPYHb6I/grOXLZa/Q+obAI0W8Z0NAqDM5SuXXXnjDROq+feZqfjTjzFNkSUARuN7BijW9QLgIMgXhobzpv0nivMK4oFmRfcLINUj0y2ZtAYMRNRqojj/SNH5BGLQsWQnwMbGkEa7KFz9jak07shzv0Eo1ezEqR4TRu7RRdOnAhitPzRsI8C/h6kcvn2A++0JpZq9tIu9OYN5XvXdlmM4PtOUPc2vaq8frJh+AWS0czLsSQA1euC5oom/uuQYQFVrVFUvAGp4fvrXIvW7MZFRfVMvArCq/rLjRImgTwUwqh4adU8BpoGR/TPzMR5o6wNSPb5lscDsVrE4KJ589jVV1ok/SVIA9cjeSxTIfIIJw+oXcfqz946XBEHfAMC5AUIWucRafO6NAQCw2Q5KxkI2iyxgQpB2S7CqOmqyOc7C4DFA0+rBA4t2h1nUAtSV64xDGmiDQKZzjFNSAGTribllh1pIDEDFr28VaS1BZ3JmwckIEECXvggTPcASQKpHx52bAdn9FDidGMBorFF2dUIa/PY2uy2HsBLAuRmg/DthkE4W9CSAGfp+GwtORQGpdjkLwIhz7YBTWQLsTD58xrEbYl176fP4PsgewF0A1rD+jRcGtW3KxscAdjc4RQACiqHw5RdLaFs7EkJV6CcnwwAAV0o9x1dDAmbV+fDVbwbBunYlZQHfUiVkzg+sqKDWrnCKEBhJQRS1Th6HsrFfscQ0bDvfGsoDQYoAApFcTsiMTjGbaFeEppAndPCAboRpAqCqfezSFFPpoYNDlCKAbM1cv2BfCzlY+DnHKSqA4cbZJWN/RWbd/nmXJEgEkK36ZpdmAHmvY+uY4ISq2qgplwj4YZsbQNLfilF9s8u+kApvtoMUFXAVwFS+mpZpKiCjWRcBKOg+3XUECOJTYKzucGvEyOFdRyo6RQDZqk+esutsGJgr5rG3y47zx8YARhsOj64dAfjPjwJlcGR3w8kCEhUQ6v7Sb2sewKv3vawpCk/vezd01T8pC3jkPxobJsZVPKR1CMXA+fqT0lAn3wo514mhQGL3+ROs2OHpBiboaQRgcefjQg7/GI8H8AAewAN4AA/gATyAB/AAHsADeAAP4AEyB/gLBWGuhwBZWXEAAAAASUVORK5CYII=',
  mimeType: 'image/png',
  sizes: ['128x128'],
}
/** Tool calls one caller may have running at once; more wait for a free slot by being refused. */
const MAX_IN_FLIGHT = 4
/** Characters of job data, return values and traces a tool answer includes. */
const TEXT_MAX = 4_000
/** Spans get_job lists with trace on, and failed spans it gives attributes and events for. */
const TRACE_LINES = 100
const TRACE_DETAILS = 5
/** Characters of one span attribute or event value. */
const ATTR_MAX = 1_000

interface Tool {
  name: string
  title: string
  description: string
  role: Extract<Role, 'viewer' | 'operator'>
  /** Deletes, so only for callers allowed to (a token with Can delete on, or a signed-in session). */
  deletes?: true
  properties: Record<string, unknown>
  required?: string[]
  run(args: Args, call: ApiCall): Promise<unknown>
}

type Args = Record<string, unknown>
const enc = encodeURIComponent
const iso = (ms?: number | null) => (ms ? new Date(ms).toISOString() : undefined)
const took = (ms: number) =>
  ms < 1_000 ? `${ms} ms` : ms < 120_000 ? `${(ms / 1_000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`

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

/**
 * A job's trace for an agent: one line per span in tree order, indented by depth, with its start
 * after the first span and its duration; then the attributes and events of the call traceCall
 * names and of the newest other calls that failed.
 */
function traceOf(r: JobTraceResponse, culprit?: string) {
  const unsure = r.unsure
    ? `${r.unsure} traces were left out: a job with the same queue and id on another connection ran at the same moment, so their spans can't be told apart.`
    : undefined
  if (!r.spans.length)
    return unsure ?? 'No spans for this job: its app may not send traces, or they are past retention.'
  const first = Math.min(...r.spans.map((s) => s.start))
  const shown = r.spans.slice(0, TRACE_LINES)
  const cut = (v: string) => (v.length > ATTR_MAX ? `${v.slice(0, ATTR_MAX)}…` : v)
  const pairs = (attrs: Array<[string, string]>) => Object.fromEntries(attrs.map(([k, v]) => [k, cut(v)]))
  const detailed = [
    ...shown.filter((s) => s.id === culprit),
    // The job's own spans are left out: their error and stack trace are in attemptList already.
    ...shown.filter((s) => s.error && !s.job && s.id !== culprit).sort((a, b) => b.start - a.start),
  ].slice(0, TRACE_DETAILS)
  return {
    spans: shown.map(
      (s) =>
        `${'  '.repeat(s.depth)}${s.name} · ${s.service} · +${took(Math.round(s.start - first))} · ${took(Math.round(s.duration))}` +
        (s.job === 'add' ? ' · added the job' : s.job === 'process' ? ' · attempt' : '') +
        (s.error ? ` · FAILED${s.message ? `: ${s.message}` : ''}` : '')
    ),
    ...(r.spans.length > shown.length && { moreSpans: r.spans.length - shown.length }),
    ...(unsure && { unsure }),
    ...(r.dropped > 0 && {
      note: `A trace reached 2,000 spans, so ${r.dropped} later spans were not kept (BullMQ's own spans were).`,
    }),
    details: detailed.map((s) => ({
      span: `${s.name} · ${s.service} · +${took(Math.round(s.start - first))}`,
      attributes: pairs(s.attributes),
      ...(s.events.length && {
        events: s.events.map((e) => ({ name: e.name, ...pairs(e.attributes) })),
      }),
    })),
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
        oldestWaitingSince: iso(q.backlog.oldestWaitingAt),
        addedPerMin: q.backlog.addedPerMin,
        lastAdded: iso(q.backlog.lastAddedAt),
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
      'Jobs in one queue, newest first, by state. Filter by job name, by error (the error text from list_errors), or by text in the job data, such as an email address, user id or order id, to find one job without opening each. Filters read every job of the state, 5,000 jobs (or 16 MB of data) per Redis script, and say how many they read in scanned.',
    role: 'viewer',
    properties: {
      ...QUEUE,
      state: { type: 'string', enum: Object.keys(JOB_TABS), description: 'Default failed' },
      name: { type: 'string', description: 'Part of the job name' },
      error: { type: 'string', description: 'An error from list_errors, exactly as given there' },
      data: {
        type: 'string',
        description:
          'Text in the job data, matched exactly as stored (case-sensitive), such as carol@example.com. Hidden (redacted) fields are never searched.',
      },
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
      const data = str(a, 'data', false)
      if (data) params.set('data', data)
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
      "One job: its state, times, each attempt's error and stack trace, its data and options, and the return value. When Bullship receives traces, traceCall names the call in the latest attempt that failed, or else took longest, such as a database query that timed out. Set trace to true for every call in the job's trace: the request that added it and each attempt's calls, one line each with its start and duration, and the attributes and events of the calls that failed. Long fields are cut at 4,000 characters.",
    role: 'viewer',
    properties: {
      ...JOB,
      trace: { type: 'boolean', description: `Also return the job's trace, up to ${TRACE_LINES} spans` },
    },
    required: ['queue', 'id'],
    async run(a, call) {
      if (a.trace !== undefined && typeof a.trace !== 'boolean') throw new ToolError('trace must be true or false')
      const path = `${await qp(a, call)}/jobs/${enc(str(a, 'id')!)}`
      const j = (await call(path)) as JobDetail
      const trace = a.trace
        ? await call(`${path}/trace`).then(
            (r) => traceOf(r as JobTraceResponse, j.trace?.culprit?.id),
            (e: unknown) => {
              if (e instanceof ToolError) return e.message
              throw e
            }
          )
        : undefined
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
        // With traces on: the call in the latest attempt that failed, or else took longest.
        ...(j.trace?.culprit && {
          traceCall: {
            name: j.trace.culprit.name,
            service: j.trace.culprit.service,
            durationMs: Math.round(j.trace.culprit.duration),
            failed: j.trace.culprit.error,
            message: j.trace.culprit.message,
          },
        }),
        ...(trace !== undefined && { trace }),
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
        finishedLastHour: r.processed,
        ...(r.uncounted.length > 0 && {
          finishedByWorkersNotListed: r.uncounted.slice(0, 20).map((u) => ({ worker: u.name || null, runs: u.runs })),
        }),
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
    name: 'get_run_times',
    title: 'Run times by job type',
    description:
      'How long each job type takes to run, start to finish: median, 95th percentile and longest, per queue and job name, slowest first. Leave queue out to compare every queue on the connection (the newest 200 completed jobs of each, up to 100 queues); give queue for the newest 1,000 of one. Only completed jobs Redis still keeps count.',
    role: 'viewer',
    properties: {
      ...CONN,
      queue: { type: 'string', description: 'Queue name; leave out for every queue' },
    },
    async run(a, call) {
      const c = await conn(a, call)
      const queue = str(a, 'queue', false)
      const r = (await call(
        queue ? `/c/${enc(c)}/queues/${enc(queue)}/run-times` : `/c/${enc(c)}/run-times`
      )) as RunTimesResponse
      return {
        queuesRead: r.queues,
        ...(r.queuesTotal > r.queues && { note: `Read the first ${r.queues} of ${r.queuesTotal} queues.` }),
        completedJobsRead: r.jobs,
        jobTypes: r.groups.slice(0, 30).map((g) => ({
          queue: g.queue,
          name: g.name,
          jobs: g.jobs,
          median: took(g.p50),
          p95: took(g.p95),
          longest: took(g.max),
        })),
        ...(r.groups.length > 30 && { moreJobTypes: r.groups.length - 30 }),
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
      "Retries a queue's failed jobs, at most 1,000 per call; the answer says how many moved and how many remain. Give error (from list_errors) to retry only the jobs that failed with it, which is usually what you want once the cause is fixed.",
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
    name: 'change_job',
    title: "Change a job's priority or delay",
    description:
      "Sets the priority of a job that hasn't started (1 runs first; lower numbers run before higher ones), or how long a delayed job waits, counted from now. Find the job first, for example with list_jobs and data.",
    role: 'operator',
    properties: {
      ...JOB,
      priority: { type: 'integer', minimum: 1, maximum: 2_097_151, description: '1 is the highest' },
      delayMs: { type: 'integer', minimum: 0, description: 'Delayed jobs only: run this many ms from now' },
    },
    required: ['queue', 'id'],
    async run(a, call) {
      const priority = a.priority === undefined ? undefined : int(a, 'priority', 0, 2_097_151)
      const delay = a.delayMs === undefined ? undefined : int(a, 'delayMs', 0, Number.MAX_SAFE_INTEGER)
      if (priority === undefined && delay === undefined) throw new ToolError('Give priority or delayMs')
      const path = `${await qp(a, call)}/jobs/${enc(str(a, 'id')!)}`
      await call(path, { method: 'PATCH', body: { priority, delay } })
      const j = (await call(path)) as JobDetail
      return { ok: true, id: j.id, name: j.name, state: j.state, priority: j.priority, delayMs: j.delay || undefined }
    },
  },
  {
    name: 'remove_jobs',
    title: 'Remove failed jobs',
    deletes: true,
    description:
      'Deletes failed jobs for good, only those with one exact job name, one error from list_errors, or both. Call it first without confirm: it says how many match and shows a few. Then call again with the same filter and confirm set to that number. It never removes jobs in other states or with other names. At most 1,000 per call.',
    role: 'operator',
    properties: {
      ...QUEUE,
      name: { type: 'string', description: 'An exact job name, such as test-charge; part of a name matches nothing' },
      error: { type: 'string', description: 'An error from list_errors, exactly as given there' },
      confirm: { type: 'integer', minimum: 1, description: 'How many jobs the first call said match' },
    },
    required: ['queue'],
    async run(a, call) {
      const base = await qp(a, call)
      const name = str(a, 'name', false)
      const error = str(a, 'error', false)
      if (!name && !error) throw new ToolError('Give name (an exact job name) or error (from list_errors), or both')
      // The API splits names on commas and decodes each, so a name is sent encoded.
      const filter = { ...(name && { names: enc(name) }), ...(error && { err: error }) }
      const params = new URLSearchParams({ tab: 'failed', pageSize: '5', ...filter })
      const r = (await call(`${base}/jobs?${params.toString()}`)) as JobListResponse
      if (a.confirm === undefined)
        return {
          matching: r.total,
          examples: r.jobs.map(jobLine),
          next: r.total
            ? `To delete these ${r.total} failed jobs, call remove_jobs again with the same filter and confirm: ${r.total}.`
            : 'No failed job matches, so there is nothing to remove.',
        }
      const confirm = int(a, 'confirm', 0, Number.MAX_SAFE_INTEGER)
      if (confirm !== r.total)
        throw new ToolError(
          `${r.total} failed jobs match now, not ${confirm}, so nothing was removed. Check them, then confirm ${r.total}.`
        )
      if (!r.total) return { removed: 0 }
      const done = (await call(`${base}/jobs-bulk/remove`, {
        method: 'POST',
        body: { tab: 'failed', filter },
      })) as { done: number; skipped: string[] }
      return {
        removed: done.done,
        ...(done.skipped.length && { skipped: done.skipped.length }),
        ...(r.total > done.done && { left: r.total - done.done, note: 'Call again for the rest.' }),
      }
    },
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

const visible = (role: Role, canDelete: boolean) =>
  TOOLS.filter((t) => atLeast(role, t.role) && (canDelete || !t.deletes))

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
      (batch ? (message as unknown[]) : [message]).map((m) =>
        answer(m as RpcRequest, user.role, !user.token || user.token.canDelete, user.id, call)
      )
    )
  ).filter((a): a is NonNullable<typeof a> => a !== undefined)
  // Notifications and responses get no answer.
  if (!answers.length) return c.body(null, 202)
  return c.json(batch ? answers : answers[0])
}

async function answer(m: RpcRequest, role: Role, canDelete: boolean, caller: string, call: ApiCall) {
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
      // Named up front, so an agent's first call has the connection right.
      const connections = await call('/connections').then(
        (r) => (r as ConnectionsResponse).connections,
        () => []
      )
      const where =
        connections.length > 1
          ? `Connections: ${connections.map((c) => `${c.id} (${c.name})`).join(', ')}. Give connection on every call; there is no default. `
          : connections.length === 1
            ? `One connection, ${connections[0]!.id}, used when connection is left out. `
            : ''
      return ok({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'bullship', title: 'Bullship', version: bullshipPkg.version, icons: [ICON] },
        instructions:
          'Bullship watches BullMQ queues in Redis. ' +
          where +
          'To find what is wrong: list_queues with filter "attention", then get_queue and list_errors on a failing queue, then get_job on its latest job. To find one job, use list_jobs with data (an email or id in it). Times are UTC. ' +
          (atLeast(role, 'operator')
            ? "Write tools act as this token and are recorded in Bullship's activity log. " +
              (canDelete
                ? 'The only delete is remove_jobs, for failed jobs, and it needs the count confirmed.'
                : 'This token can’t delete jobs; it can retry, promote, change and pause.')
            : 'This token is a viewer, so it can only read.'),
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({
        tools: visible(role, canDelete).map((t) => ({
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
            destructiveHint: t.name === 'remove_jobs',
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
      if (tool.deletes && !canDelete)
        return ok(
          result(
            `${tool.name} needs a token with Can delete on; this one has it off, so nothing was removed. Someone signed in to Bullship can make one.`,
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

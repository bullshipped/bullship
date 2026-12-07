import { AsyncLocalStorage } from 'node:async_hooks'
import type { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import type {
  QueueFilter,
  ErrorGroup,
  JobAttempt,
  JobCounts,
  JobDetail,
  FilterProgress,
  JobListResponse,
  JobLogsResponse,
  JobSort,
  JobState,
  JobTab,
  JobSummary,
  QueueDetail,
  QueueErrorsResponse,
  ErrorStateEntry,
  ErrorTabGroup,
  ErrorTabResponse,
  ErrorWindow,
  MuteMode,
  QueueHealth,
  QueueListResponse,
  QueueSort,
  QueueSummary,
  LimitRecord,
  QueueSettings,
  SchedulerRow,
  SchedulersResponse,
  FlowChild,
  FlowDetail,
  FlowNode,
  FlowStatus,
  FlowSummary,
  FlowsResponse,
  AlertMetric,
  AlertScope,
  AlertSeries,
  SortDir,
  TextField,
  WorkerInfo,
  WorkerTabResponse,
  WorkerTabRow,
} from '@bullship/shared'
import { ALERT_POINTS, ALERT_STEP_MS, JOB_STATES, JOB_TABS, queueMatches } from '@bullship/shared'
import { BoundedCache, SharedResults } from './cache.ts'
import { signature } from './fingerprint.ts'
import type { RedisPool } from './redis-pool.ts'
import {
  DEFAULT_GROUPING,
  detectSep,
  QUEUE_FILTER_MATCH,
  stillDismissed,
  assignGroups,
  groupQueues,
  sortQueues,
  verdictOf,
  type GroupingSettings,
  type QueueDismissal,
} from '@bullship/shared'
import { CronExpression, CronExpressionParser, CronFieldCollection } from 'cron-parser'
import {
  FAILED_REASONS,
  FLOW_ROOTS,
  FLOW_TREE,
  FILTER_JOBS,
  FRESH_JOBS,
  HISTORY_READING,
  JOB_NAMES,
  JOB_DETAIL,
  JOB_LOGS,
  JOB_STATE,
  JOB_RUNS,
  JOBS_NOW,
  QUEUE_BACKLOG,
  OLDEST_WAITING,
  JOB_SUMMARIES,
  QUEUE_LIST,
  LAST_EVENTS,
  QUEUE_METRICS,
  SCHEDULER_RUNS,
  SORT_JOBS,
  STALLED_EVENTS,
  FAILED_COUNT,
  WORKER_ACTIVITY,
} from './scripts.ts'
import { luaRules, redactField, redactText, redactValue, RedactionStore } from './redaction.ts'

/** Hard limits that keep every request's memory bounded regardless of Redis size. */
export const LIMITS = {
  maxQueues: 5_000,
  maxPageSize: 100,
  /** Queues read per QUEUE_LIST script call, so one call blocks Redis for under 4 ms (measured at 1.3 ms on average). */
  listBatch: 50,
  maxFieldBytes: 256 * 1024,
  maxReasonChars: 500,
  /** Job names are cut to this many bytes (with "…") in lists and on the job page. */
  maxNameChars: 1_000,
  maxLogPage: 200,
  /** Each log line is cut to this many bytes inside Redis: workers can log lines of any size. */
  maxLogLine: 4_096,
  /** Bytes of full log lines one JOB_LOGS script reads (about 8 ms of Redis time) before the next script goes on. */
  logScriptBytes: 4 * 1024 * 1024,
  maxBulk: 1_000,
  /**
   * Retrying every failed job runs one LIMITS.maxBulk script at a time (2.7 ms of Redis time on
   * average, 5.3 ms at most, measured), pausing this long after each, for up to retryAllMs a call.
   */
  retryAllPauseMs: 10,
  retryAllMs: 1_000,
  errorSample: 500,
  /** Above this many jobs in a tab, custom sorts fall back to Redis order (sorting runs in a Lua script, which blocks Redis while it runs). */
  maxSortJobs: 10_000,
  /** Event-stream entries read, newest first, to time a job's earlier attempts (BullMQ trims the stream to about 10,000 unless streams.events.maxLen says otherwise). */
  maxEventScan: 20_000,
  /** Queues whose event streams one heavy script batch reads for the stalled-jobs and failed-jobs alert metrics. */
  stalledBatch: 8,
  /**
   * Event-stream entries the failed-jobs alert reads per queue, when removeOnFail may have dropped
   * failed jobs (about 11 ms of Redis time). Failed rules are common and read every 30 s.
   */
  failedEventScan: 5_000,
  /** Newest waiting jobs read to estimate how fast a stalled backlog grows, and the window arrivals are counted over. */
  backlogSample: 50,
  backlogWindowMs: 5 * 60_000,
  /** Jobs one job filter script reads: a filter reads every job in the tab, this many per script. */
  filterScan: 5_000,
  /** A payload text filter's script stops after reading this many bytes of payloads (about 25 ms of Redis time). */
  filterBytes: 16 * 1024 * 1024,
  /** Newest jobs per state read to count new arrivals for the "N new jobs" pill. */
  freshScan: 1_000,
  /** Newest failed jobs the Errors tab groups (it reads each job's reason, finish time and name). */
  errorTabSample: 10_000,
  /** Failed jobs whose reasons one FAILED_REASONS script reads for error grouping (3 to 12 ms of Redis time, measured), and ids per read of the failed set. */
  errorRead: 500,
  errorIds: 2_000,
  /**
   * Memory for the failed jobs read for error grouping that this process keeps, so a poll reads
   * only the jobs that failed since: in all, and per queue (one Errors tab of typical reasons, at
   * about 500 bytes a job). Counted from each job's strings, at most about 3 KB a job.
   */
  errorCacheBytes: 24 * 1024 * 1024,
  errorCacheQueueBytes: 8 * 1024 * 1024,
  /** Newest completed and failed jobs (each) the Workers tab reads for the last hour, and active jobs it reads. */
  workerScan: 20_000,
  workerActive: 1_000,
  /** Newest completed and failed jobs (each) read to find schedulers' last runs. */
  schedulerRunScan: 5_000,
  /** Run times listed per scheduler for the next 24 h. */
  schedulerUpcoming: 300,
  /** Schedulers read per queue, soonest next run first; the response says how many there are. */
  schedulerRows: 500,
  /** Flows: in-progress roots read in all, newest finished jobs read per queue and state to find
   * finished roots, jobs walked per flow in the list and when one is opened, children above which a
   * parent's children are summed per queue and job name, and children read for those sums. */
  flowRunning: 200,
  flowFinishedScan: 1_000,
  /** Jobs read at the end of each list a parent waits or runs in once its children are done. */
  flowQueued: 100,
  /** Jobs one read of the connection's flow roots reads before it leaves the queues not started for the next read. */
  flowScanBudget: 100_000,
  flowListNodes: 300,
  flowDetailNodes: 1_000,
  flowFanout: 50,
  flowGroupRead: 2_000,
  /** Event streams asked about per XREAD when checking which queues changed. */
  changeBatch: 100,
  /** Run times: newest completed jobs read for one queue, or per queue (and queues read) for a connection. */
  runTimeScan: 1_000,
  runTimeEach: 200,
  runTimeQueues: 100,
}

/** How long each job name takes to run, from the newest completed jobs Redis keeps. */
export interface RunTimesResponse {
  /** Queues read, and queues on the connection (more than read when capped). */
  queues: number
  queuesTotal: number
  /** Newest completed jobs read per queue, and jobs read in all. */
  perQueue: number
  jobs: number
  /** Slowest first, by p95; durations in ms. */
  groups: Array<{ queue: string; name: string; jobs: number; p50: number; p95: number; max: number }>
}

/**
 * History and alerts skip queues whose event stream didn't move, but still read each one in full
 * this often, for writes that add no event (a drain by another tool, say). Each queue has its own
 * moment in the cycle, so these reads spread out instead of landing on one tick.
 */
export const REFRESH_MS = 5 * 60_000

/** True when a full read of `name` last done at `last` is due again at `now`. */
export function refreshDue(name: string, last: number, now: number): boolean {
  // FNV-1a with Murmur3's finalizer, so names that differ only at the end, such as queue-0001 and
  // queue-0002, still get phases spread over the whole period instead of bunched into one burst.
  let h = 0x811c9dc5
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 0x01000193)
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  const phase = ((h ^ (h >>> 16)) >>> 0) % REFRESH_MS
  return Math.floor((now + phase) / REFRESH_MS) !== Math.floor((last + phase) / REFRESH_MS)
}

const LIST_STATES = new Set<JobState>(['waiting', 'active', 'paused'])
const STATE_KEY: Record<JobState, string> = {
  waiting: 'wait',
  active: 'active',
  delayed: 'delayed',
  prioritized: 'prioritized',
  'waiting-children': 'waiting-children',
  paused: 'paused',
  completed: 'completed',
  failed: 'failed',
}
// States newest-first for sorted sets (completed/failed are scored by finish time).
const NEWEST_FIRST = new Set<JobState>(['completed', 'failed'])

type ScriptClient = Redis & {
  bsSummaries(prefix: string, maxReason: number, maxName: number, ...ids: string[]): Promise<unknown[]>
  bsNow(prefix: string, ...ids: string[]): Promise<string[]>
  bsDetail(jobKey: string, logsKey: string, max: number, maxName: number): Promise<unknown[]>
  bsLogs(logsKey: string, from: number, count: number, maxLine: number, budget: number): Promise<Array<string | number>>
  bsFailedReasonsBuffer(prefix: string, maxName: number, ...ids: string[]): Promise<Buffer[]>
  bsBacklog(prefix: string, sample: number, since: number): Promise<number[]>
  bsOldest(prefix: string): Promise<number>
  bsList(prefix: string, ...args: Array<string | number>): Promise<string>
  bsSort(prefix: string, ...args: Array<string | number>): Promise<string[] | number[]>
  bsFresh(prefix: string, ...args: Array<string | number>): Promise<number>
  bsFilter(prefix: string, ...args: Array<string | number>): Promise<Array<string | number>>
  bsNames(prefix: string, ...args: Array<string | number>): Promise<Array<string | number>>
  bsRuns(
    eventsKey: string,
    metaKey: string,
    jobId: string,
    start: string,
    end: string,
    maxScan: number,
    want: number
  ): Promise<number[]>
  bsWorkers(prefix: string, ...args: Array<string | number>): Promise<string>
  bsSchedulerRuns(prefix: string, ...args: Array<string | number>): Promise<string>
  bsFlowRoots(prefix: string, ...args: Array<string | number>): Promise<string>
  bsFlowTree(rootKey: string, ...args: Array<string | number>): Promise<string>
  bsStalled(eventsKey: string, since: number, budget: number): Promise<number[]>
  bsFailed(
    failedKey: string,
    eventsKey: string,
    metricsKey: string,
    metricsDataKey: string,
    since: number,
    now: number,
    budget: number
  ): Promise<number>
  bsLastEvents(keys: number, ...eventsKeys: string[]): Promise<string[]>
  bsState(prefix: string, id: string, ...where: Array<string | number>): Promise<number>
}

/** One queue's raw history reading (see HISTORY_READING) and its newest event id, or null when Redis refused the script. */
export type HistoryRow = { values: number[]; eventId: string } | null

const withScripts = new WeakSet<Redis>()
function scripts(client: Redis): ScriptClient {
  if (!withScripts.has(client)) {
    client.defineCommand('bsSummaries', { numberOfKeys: 1, lua: JOB_SUMMARIES })
    client.defineCommand('bsNow', { numberOfKeys: 1, lua: JOBS_NOW })
    client.defineCommand('bsDetail', { numberOfKeys: 2, lua: JOB_DETAIL })
    client.defineCommand('bsLogs', { numberOfKeys: 1, lua: JOB_LOGS })
    client.defineCommand('bsMetrics', { numberOfKeys: 6, lua: QUEUE_METRICS })
    client.defineCommand('bsFailedReasons', { numberOfKeys: 1, lua: FAILED_REASONS })
    client.defineCommand('bsSort', { numberOfKeys: 1, lua: SORT_JOBS })
    client.defineCommand('bsFresh', { numberOfKeys: 1, lua: FRESH_JOBS })
    client.defineCommand('bsFilter', { numberOfKeys: 1, lua: FILTER_JOBS })
    client.defineCommand('bsNames', { numberOfKeys: 1, lua: JOB_NAMES })
    client.defineCommand('bsRuns', { numberOfKeys: 2, lua: JOB_RUNS })
    client.defineCommand('bsWorkers', { numberOfKeys: 1, lua: WORKER_ACTIVITY })
    client.defineCommand('bsSchedulerRuns', { numberOfKeys: 1, lua: SCHEDULER_RUNS })
    client.defineCommand('bsFlowRoots', { numberOfKeys: 1, lua: FLOW_ROOTS })
    client.defineCommand('bsFlowTree', { numberOfKeys: 1, lua: FLOW_TREE })
    client.defineCommand('bsBacklog', { numberOfKeys: 1, lua: QUEUE_BACKLOG })
    client.defineCommand('bsOldest', { numberOfKeys: 1, lua: OLDEST_WAITING })
    client.defineCommand('bsList', { numberOfKeys: 1, lua: QUEUE_LIST })
    client.defineCommand('bsStalled', { numberOfKeys: 1, lua: STALLED_EVENTS })
    client.defineCommand('bsFailed', { numberOfKeys: 4, lua: FAILED_COUNT })
    client.defineCommand('bsHistory', { numberOfKeys: 1, lua: HISTORY_READING })
    client.defineCommand('bsLastEvents', { lua: LAST_EVENTS })
    client.defineCommand('bsState', { numberOfKeys: 1, lua: JOB_STATE })
    withScripts.add(client)
  }
  return client as ScriptClient
}

export class NotFoundError extends Error {}

/** One caller has HEAVY_PER_CALLER heavy reads waiting on a connection already; they retry shortly. */
export class TooBusyError extends Error {}

/**
 * Who the current request is for (an account id, or the client's address when nobody signs in).
 * The API sets it; background work (alerts, history, scrapes) runs without one.
 */
export const caller = new AsyncLocalStorage<string>()

/** A flow root as FLOW_ROOTS finds it; queued is waiting, running or delayed after its children. */
type FlowRoot = {
  queue: string
  id: string
  state: 'waiting-children' | 'queued' | 'completed' | 'failed'
  ts: number
  fin: number
}
/** One queue's flow roots as last read: its newest event then, and the newest finish time read per set. */
interface FlowScan {
  eventId: string
  at: number
  roots: FlowRoot[]
  marks: { completed?: number; failed?: number }
}
/** How far behind another worker's clock may run: a queue read again reads the jobs finished this long before its last read too. */
const FLOW_SKEW_MS = 10_000

/** Heavy reads one caller may have queued or running on one connection; see heavy(). */
const HEAVY_PER_CALLER = 8

/** One connection's queues as /api/metrics reports them. Totals are null without BullMQ worker metrics. */
export interface ScrapedConnection {
  queues: Array<{
    name: string
    counts: JobCounts
    isPaused: boolean
    workers: number | null
    completedTotal: number | null
    failedTotal: number | null
    /** When the waiting job that has waited longest became ready to run (ms), or null when none waits. */
    oldestReadyAt: number | null
  }>
  truncated: boolean
}

/**
 * The connection dropped mid-command, as opposed to an error Redis answered with (a ReplyError
 * such as NOPERM). A dropped connection must fail the request, never read as zero or "not allowed".
 */
const lost = (error: unknown): error is Error => error instanceof Error && error.name !== 'ReplyError'

function throwIfLost(results: Array<[Error | null, unknown]>) {
  const error = results.find(([e]) => lost(e))?.[0]
  if (error) throw error
}

/** Queue names as discover() found them: when the SCAN ended and how long it took. */
interface Discovery {
  names: string[]
  truncated: boolean
  at: number
  tookMs: number
}

/** Names are rediscovered once older than this many times their SCAN took, so SCANs take about 0.5 % of the time. */
const DISCOVERY_SHARE = 200

/**
 * A job's state, in one script (JOB_STATE) that finds the id with LPOS and ZSCORE. BullMQ's
 * getState on a Redis it takes for 5.0 (see QueueService.mutate) copies the whole wait list into Lua.
 */
export async function jobState(redis: Redis, base: string, id: string): Promise<JobState | 'unknown'> {
  const where = JOB_STATES.flatMap((state) => [STATE_KEY[state], LIST_STATES.has(state) ? 1 : 0])
  const index = Number(await scripts(redis).bsState(base, id, ...where))
  return index ? JOB_STATES[index - 1] : 'unknown'
}

/**
 * Reads BullMQ data straight from Redis over the connection's single shared client.
 *
 * Nothing here holds per-queue objects: queue names, counts and worker lists live in
 * short-TTL, size-capped result caches, so memory stays flat as the number of queues grows
 * and as dashboards poll.
 */
export class QueueService {
  private readonly pool: RedisPool
  /** Per connection, the queue names discover() last found, and the SCAN that is finding them again. */
  private readonly discovered = new BoundedCache<string, Discovery>({ max: 64, ttlMs: 24 * 3_600_000 })
  private readonly scanning = new Map<string, Promise<Discovery>>()
  // Shared, short-lived results: concurrent dashboards polling the same page cost one round trip.
  // The queue list, refreshed ahead while a page polls it at least every 4 s (the home page polls
  // every 3), so polls don't wait for a read that grows with the number of queues.
  private readonly counts = new SharedResults<QueueSummary[]>({ max: 64, ttlMs: 2_000, refreshAhead: 4_000 })
  private readonly clients = new SharedResults<string | null>({ max: 64, ttlMs: 5_000 })
  private readonly scrapes = new SharedResults<ScrapedConnection>({ max: 64, ttlMs: 5_000 })
  /** Per connection, each queue's row in the last queue list and its newest event then, for liveOverview. */
  private readonly lastList = new BoundedCache<
    string,
    Map<string, { eventId: string; at: number; minute: number; quiet: boolean; row: QueueSummary }>
  >({ max: 64, ttlMs: 30 * 60_000 })
  /** Per connection, each queue's last scrape and its newest event then, for skipping quiet queues. */
  private readonly lastScrape = new BoundedCache<
    string,
    Map<
      string,
      { eventId: string; at: number; fullAt: number; quiet: boolean; queue: ScrapedConnection['queues'][number] }
    >
  >({ max: 64, ttlMs: 30 * 60_000 })
  // Failed jobs read for error grouping, by connection and queue, then id and finish time: a failed
  // job doesn't change until it is retried and fails again, at a new finish time. A queue keeps at
  // most the jobs its last read asked for, up to LIMITS.errorTabSample and errorCacheQueueBytes.
  // Past errorCacheBytes in all, queues nobody read for a minute make room (pages poll every 15 s);
  // when every kept queue is still being read, a new read is not kept, so polls of more queues
  // than fit read again each time instead of pushing each other out in turn.
  private readonly failures = new BoundedCache<
    string,
    { jobs: Map<string, Failure>; bytes: number; keys: ReadonlySet<string>; readAt: number }
  >({
    max: LIMITS.maxQueues,
    ttlMs: 10 * 60_000,
    onEvict: (_, queue) => (this.failureBytes -= queue.bytes),
  })
  private failureBytes = 0
  // Scripts that read many jobs: identical calls within 2 s share one run, and see heavy().
  private readonly heavyResults = new SharedResults<unknown>({ max: 128, ttlMs: 2_000 })
  // Each queue's schedulers, shared for a little under the 10 s the Schedulers tab and page poll at:
  // working out a day of runs for 500 schedulers takes up to a few hundred ms of the event loop.
  private readonly schedulerResults = new SharedResults<SchedulersResponse>({ max: 256, ttlMs: 9_000 })
  private readonly heavyQueue = new Map<string, Promise<unknown>>()
  private readonly heavyByCaller = new Map<string, number>()
  /** Filtered pages by view and the `now` they were read at, so polls of a page on screen don't read the whole tab again. */
  private readonly filterPages = new BoundedCache<string, FilteredPage>({ max: 256, ttlMs: 10 * 60_000 })
  // Worked out from a cached overview or list of names, so they live exactly as long as it does.
  private readonly figures = new WeakMap<QueueSummary[], FleetFigures>()
  private readonly groupings = new WeakMap<string[], Map<string, { grouping: GroupingSettings; groupCount: number }>>()
  /** Queues in a failure spike on their last read, by connection and name; see healthOf. */
  private readonly spiking = new Set<string>()
  /** Per connection, each queue's flow roots as last read; see flowRoots. */
  private readonly flowScans = new BoundedCache<string, Map<string, FlowScan>>({ max: 64, ttlMs: 30 * 60_000 })
  /** Per connection, the read of flow roots that may go on; an older one stops at its next batch. */
  private readonly flowFills = new BoundedCache<string, symbol>({ max: 64, ttlMs: 30 * 60_000 })
  // The Flows page: one read of the roots, and one answer per page size and filter, every 5 s whoever polls.
  private readonly flowRootReads = new SharedResults<{ roots: FlowRoot[]; unread: number }>({ max: 64, ttlMs: 5_000 })
  private readonly flowLists = new SharedResults<FlowsResponse>({ max: 128, ttlMs: 5_000 })
  /** When Bullship last wrote to a queue, by connection and name, for changedQueues. */
  private readonly touched = new BoundedCache<string, number>({ max: 10_000, ttlMs: 3_600_000 })

  /** Settings › Redaction, applied to every job this service reads. */
  readonly redaction: RedactionStore

  constructor(pool: RedisPool, redaction = new RedactionStore()) {
    this.pool = pool
    this.redaction = redaction
  }

  /** True when Settings › Redaction hides part of this job data, so saving the browser's copy would write the dots back. */
  hidesData(data: unknown): boolean {
    const rules = this.redaction.rules()
    return redactValue(data, rules.keys, rules.data).hidden
  }

  /** The payload search's rules for the Lua filters; undefined when nothing in job data is hidden. */
  private hideSpec(): ReturnType<typeof luaRules> {
    return luaRules(this.redaction.rules())
  }

  /** The key names error fingerprints hide (see SIG_KEYS in scripts.ts), as JSON; '' when redaction is off. */
  private sigKeys(): string {
    const keys = this.redaction.rules().textKeys
    return keys.size ? JSON.stringify(Object.fromEntries([...keys].map((k) => [k, 1]))) : ''
  }

  /**
   * The newest `max` failed jobs (only those that failed at or after `since`, when given) as
   * [id, finish time] pairs, newest first, LIMITS.errorIds per read.
   */
  private async newestFailed(redis: Redis, base: string, max: number, since?: number) {
    const out: Array<[string, number]> = []
    const seen = new Set<string>()
    for (let at = 0; at < max; at += LIMITS.errorIds) {
      const n = Math.min(LIMITS.errorIds, max - at)
      const flat =
        since === undefined
          ? await redis.zrevrange(`${base}failed`, at, at + n - 1, 'WITHSCORES')
          : await redis.zrevrangebyscore(`${base}failed`, '+inf', since, 'WITHSCORES', 'LIMIT', at, n)
      // A job that moved up a page as others left is listed once.
      for (let i = 0; i < flat.length; i += 2)
        if (!seen.has(flat[i])) {
          seen.add(flat[i])
          out.push([flat[i], Number(flat[i + 1])])
        }
      if (flat.length < 2 * n) break
    }
    return out
  }

  /**
   * Jobs with their error fingerprints (see fingerprint.ts), in the order given. Each is an id
   * and its score in the failed set (its finish time), or undefined for a job in another state.
   * A failed job kept from an earlier read is not read again; the others are read LIMITS.errorRead
   * per FAILED_REASONS script, so Redis serves other clients between them. With `keep`, this
   * read's failed jobs are kept for the next (see `failures`); an error filter, which reads the
   * whole failed set, only uses what earlier reads kept.
   */
  private async fingerprinted(
    connectionId: string,
    redis: Redis,
    base: string,
    jobs: Array<[id: string, score: number | undefined]>,
    keep = true
  ): Promise<Failure[]> {
    const keys = this.redaction.rules().textKeys
    const queueKey = `${connectionId}\u0000${base}`
    let kept = this.failures.get(queueKey)
    // Settings › Redaction changed since it was read: fingerprints are worked out again.
    if (kept && kept.keys !== keys) {
      this.failures.delete(queueKey)
      kept = undefined
    }
    const out: Failure[] = []
    const missing: number[] = []
    const key = (i: number) => `${jobs[i][0]}\u0000${jobs[i][1]}`
    for (const i of jobs.keys()) {
      const hit = jobs[i][1] === undefined ? undefined : kept?.jobs.get(key(i))
      if (!hit) missing.push(i)
      out[i] = hit!
    }
    // Fingerprints and job names repeat from job to job: one string each.
    const strings = new Map<string, string>()
    const one = (v: string) => strings.get(v) ?? (strings.set(v, v), v)
    for (let k = 0; k < missing.length; k += LIMITS.errorRead) {
      const batch = missing.slice(k, k + LIMITS.errorRead)
      const row = await scripts(redis).bsFailedReasonsBuffer(base, LIMITS.maxNameChars, ...batch.map((i) => jobs[i][0]))
      for (const [j, i] of batch.entries()) {
        const [id, score] = jobs[i]
        const [line, finishedOn, name, atm, max] = row.slice(j * 5, j * 5 + 5).map((b) => b.toString('latin1'))
        out[i] = {
          id,
          at: (finishedOn && Number(finishedOn)) || score || 0,
          line,
          name: one(Buffer.from(name, 'latin1').toString()),
          atm: Number(atm) || 0,
          // BullMQ 6 writes attempts: 0 when none were asked for, which is one attempt.
          max: Number(max) || 1,
          fp: one(signature(row[j * 5], keys)),
        }
      }
    }
    if (!keep || !missing.length) return out
    // Keep this read's failed jobs, newest first as read, as far as the queue's share goes: jobs
    // an earlier read asked for and this one didn't have left the sample.
    const next = new Map<string, Failure>()
    const counted = new Set<string>()
    let bytes = 0
    const add = (k: string, f: Failure) => {
      const size = failureBytes(f, counted)
      if (next.size >= LIMITS.errorTabSample || bytes + size > LIMITS.errorCacheQueueBytes) return false
      next.set(k, f)
      counted.add(f.fp).add(f.name)
      bytes += size
      return true
    }
    for (const i of jobs.keys()) if (jobs[i][1] !== undefined && !add(key(i), out[i])) break
    // A smaller read (the home page's newest 500) adds to what a bigger one kept.
    if (kept && kept.jobs.size > next.size) for (const [k, f] of kept.jobs) if (!next.has(k) && !add(k, f)) break
    const now = Date.now()
    if (!kept) this.failures.set(queueKey, (kept = { jobs: next, bytes: 0, keys, readAt: now }))
    this.failureBytes += bytes - kept.bytes
    Object.assign(kept, { jobs: next, bytes, readAt: now })
    // Least recently read first.
    for (const other of this.failures.keys()) {
      if (this.failureBytes <= LIMITS.errorCacheBytes) break
      const idle = other !== queueKey && now - this.failures.peek(other)!.readAt > 60_000
      if (idle) this.failures.delete(other)
    }
    if (this.failureBytes > LIMITS.errorCacheBytes) this.failures.delete(queueKey)
    return out
  }

  /**
   * Runs a script that reads many jobs. Redis runs one script at a time and answers nobody else
   * meanwhile, workers included, so a connection's heavy scripts run one after another, never
   * together: other clients get Redis between them. Identical calls (same key) within 2 s share
   * one run, so many people polling one view cost one script. Each caller may have
   * HEAVY_PER_CALLER new runs waiting per connection, so one person's flood of different filters
   * can't make everyone else's views wait behind it; joining a shared run costs nothing.
   */
  private heavy<T>(connectionId: string, key: string, run: () => Promise<T>): Promise<T> {
    return this.heavyResults.run(`${connectionId}\u0000${key}`, () => {
      const who = caller.getStore()
      const slot = who === undefined ? undefined : `${connectionId}\u0000${who}`
      if (slot) {
        const n = this.heavyByCaller.get(slot) ?? 0
        if (n >= HEAVY_PER_CALLER)
          return Promise.reject(
            new TooBusyError(`You have ${n} slow reads running on this connection already; try again in a moment`)
          )
        this.heavyByCaller.set(slot, n + 1)
      }
      const next = (this.heavyQueue.get(connectionId) ?? Promise.resolve()).then(run)
      const tail = next.catch(() => undefined)
      this.heavyQueue.set(connectionId, tail)
      void tail.then(() => {
        if (this.heavyQueue.get(connectionId) === tail) this.heavyQueue.delete(connectionId)
        if (!slot) return
        const n = (this.heavyByCaller.get(slot) ?? 1) - 1
        if (n > 0) this.heavyByCaller.set(slot, n)
        else this.heavyByCaller.delete(slot)
      })
      return next
    }) as Promise<T>
  }

  private health(connectionId: string, q: Parameters<typeof healthOf>[0]): QueueHealth {
    const key = `${connectionId}\u0000${q.name}`
    const health = healthOf(q, this.spiking.has(key))
    if (health.label.startsWith('Failure spike')) this.spiking.add(key)
    else this.spiking.delete(key)
    return health
  }

  cacheSizes(): Record<string, number> {
    return { queueNames: this.discovered.size, counts: this.counts.size, clientLists: this.clients.size }
  }

  private prefix(connectionId: string): string {
    const connection = this.pool.connection(connectionId)
    if (!connection) throw new NotFoundError(`Unknown connection: ${connectionId}`)
    return connection.prefix
  }

  private queueKey(connectionId: string, queue: string): string {
    return `${this.prefix(connectionId)}:${queue}:`
  }

  /** The queue and id of a job key on this connection ("bull:<queue>:<id>"); queue names have no colon. */
  private jobOfKey(connectionId: string, key: string | undefined): { queue: string; id: string } | undefined {
    const head = `${this.prefix(connectionId)}:`
    const rest = key?.startsWith(head) ? key.slice(head.length) : ''
    const colon = rest.indexOf(':')
    return colon > 0 ? { queue: rest.slice(0, colon), id: rest.slice(colon + 1) } : undefined
  }

  /**
   * Every queue name on the connection, as discover() last found them. background: for work that
   * runs whether anyone looks or not (history, alerts), which rediscovers queues at most once a minute.
   */
  async listNames(connectionId: string, background = false): Promise<{ names: string[]; truncated: boolean }> {
    const { names, truncated } = await this.discover(connectionId, background ? 60_000 : 10_000)
    return { names, truncated }
  }

  /** `grouping` with its separator detected from the connection's queue names when nothing is saved. */
  async grouping(connectionId: string, grouping: GroupingSettings): Promise<GroupingSettings> {
    return this.detected(grouping, (await this.discover(connectionId)).names)
  }

  private detected(grouping: GroupingSettings, names: readonly string[]): GroupingSettings {
    return grouping.auto ? { ...grouping, sep: detectSep(names, grouping.depth) } : grouping
  }

  /** Throws NotFoundError for an unknown connection. */
  assertConnection(connectionId: string) {
    this.prefix(connectionId)
  }

  /**
   * The connection's queue names. Finding them SCANs every key in Redis for "<prefix>:*:meta", so
   * its cost grows with the keyspace, not the number of queues: at 3 million keys, 3,000 SCANs, 1.8 s
   * of Redis time and 2.3 s end to end. The names are therefore found again only once they are older
   * than DISCOVERY_SHARE times the last SCAN took, and never under `minAgeMs` (10 s while a page
   * looks, a minute for background work): a Redis with a few thousand keys rediscovers as often as
   * that, while at 3 million keys a new queue takes about 8 minutes to be listed and SCANs use
   * under 0.5 % of Redis's time. Older names are served at once while one SCAN replaces them, unless
   * nobody asked for twice that long: then the caller waits for the SCAN, as the first one does. A
   * queue opened directly is listed at once (noteQueue). With `maxAgeMs` (alerts), names are never
   * older than that, however long the SCAN takes, and the caller waits for the SCAN that renews them.
   */
  private async discover(connectionId: string, minAgeMs = 10_000, maxAgeMs?: number): Promise<Discovery> {
    this.prefix(connectionId)
    const found = this.discovered.get(connectionId)
    if (!found) return this.rediscover(connectionId)
    const age = Date.now() - found.at
    const every = Math.min(maxAgeMs ?? Infinity, Math.max(minAgeMs, DISCOVERY_SHARE * found.tookMs))
    if (age < every) return found
    const scan = this.rediscover(connectionId)
    if (maxAgeMs !== undefined || age >= 2 * every) return scan
    void scan.catch(() => {})
    return found
  }

  /** One SCAN for the queue names at a time per connection, stopping at LIMITS.maxQueues. */
  private rediscover(connectionId: string): Promise<Discovery> {
    const running = this.scanning.get(connectionId)
    if (running) return running
    const prefix = this.prefix(connectionId)
    const scan = (async (): Promise<Discovery> => {
      const redis = await this.pool.get(connectionId)
      const started = Date.now()
      const names = new Set<string>()
      const match = `${prefix.replace(/[\\*?[\]]/g, '\\$&')}:*:meta`
      let cursor = '0'
      let truncated = false
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', match, 'COUNT', 1000)
        cursor = next
        for (const key of keys) {
          const name = key.slice(prefix.length + 1, -':meta'.length)
          if (name && !name.includes(':')) names.add(name)
        }
        if (names.size >= LIMITS.maxQueues) {
          truncated = cursor !== '0'
          break
        }
      } while (cursor !== '0')
      const at = Date.now()
      return { names: [...names].sort().slice(0, LIMITS.maxQueues), truncated, at, tookMs: at - started }
    })()
    this.scanning.set(connectionId, scan)
    void scan.then(
      (found) => {
        // forgetQueues dropped this SCAN meanwhile (a queue was deleted, say): a newer one owns the names.
        if (this.scanning.get(connectionId) !== scan) return
        this.scanning.delete(connectionId)
        this.discovered.set(connectionId, found)
      },
      () => {
        if (this.scanning.get(connectionId) === scan) this.scanning.delete(connectionId)
      }
    )
    return scan
  }

  /**
   * Lists a queue whose meta key was just seen to exist (the queue page checks it) when discovery
   * hasn't found it yet, so a queue opened by its link shows up without waiting for the next SCAN.
   */
  private noteQueue(connectionId: string, queue: string) {
    const found = this.discovered.get(connectionId)
    if (!found || found.truncated || queue.includes(':') || found.names.includes(queue)) return
    found.names = [...found.names, queue].sort()
  }

  private async summaries(
    connectionId: string,
    names: string[]
  ): Promise<Array<Pick<QueueSummary, 'name' | 'counts' | 'isPaused'>>> {
    const redis = await this.pool.get(connectionId)
    const prefix = this.prefix(connectionId)
    const pipeline = redis.pipeline()
    for (const name of names) {
      const base = `${prefix}:${name}:`
      for (const state of JOB_STATES) {
        const key = base + STATE_KEY[state]
        if (LIST_STATES.has(state)) pipeline.llen(key)
        else pipeline.zcard(key)
      }
      pipeline.hexists(`${base}meta`, 'paused')
    }
    const results = (await pipeline.exec()) ?? []
    throwIfLost(results)
    const per = JOB_STATES.length + 1
    return names.map((name, i) => {
      const counts = {} as JobCounts
      JOB_STATES.forEach((state, j) => {
        counts[state] = Number(results[i * per + j]?.[1] ?? 0)
      })
      return { name, counts, isPaused: Number(results[i * per + JOB_STATES.length]?.[1]) === 1 }
    })
  }

  /**
   * 30-minute completed/failed totals for many queues in one pipeline, computed inside Redis.
   * series=true adds the per-minute values (visible rows only); day=true adds 24-hour totals.
   */
  private async metrics(connectionId: string, names: string[], series: boolean, day = false) {
    const redis = scripts(await this.pool.get(connectionId))
    const prefix = this.prefix(connectionId)
    const now = Date.now()
    const pipeline = redis.pipeline() as unknown as {
      bsMetrics(...args: Array<string | number>): void
      exec(): Promise<Array<[Error | null, unknown]> | null>
    }
    for (const name of names) {
      const base = `${prefix}:${name}:`
      pipeline.bsMetrics(
        `${base}metrics:completed`,
        `${base}metrics:completed:data`,
        `${base}metrics:failed`,
        `${base}metrics:failed:data`,
        `${base}completed`,
        `${base}failed`,
        now,
        series ? '1' : '0',
        day ? '1' : '0'
      )
    }
    const results = (await pipeline.exec()) ?? []
    throwIfLost(results)
    return results.map(([error, value]) => {
      if (error) return null
      const [
        enabled,
        completed,
        failed,
        completedSeries,
        failedSeries,
        dayCompleted,
        dayFailed,
        hourCompleted,
        hourFailed,
      ] = value as number[] & [number, number, number, number[], number[], number, number, number, number]
      if (!enabled) return null
      return {
        recent: { completed: Number(completed), failed: Number(failed) },
        spark: series ? { completed: completedSeries.map(Number), failed: failedSeries.map(Number) } : undefined,
        day: day ? { completed: Number(dayCompleted), failed: Number(dayFailed) } : undefined,
        hourAgo: day ? Number(hourCompleted) + Number(hourFailed) : undefined,
      }
    })
  }

  /** Counts, paused flag, worker count, metrics and health for every queue. */
  private async overview(connectionId: string, names: string[]): Promise<QueueSummary[]> {
    const redis = scripts(await this.pool.get(connectionId))
    const prefix = this.prefix(connectionId)
    const now = Date.now()
    const states: Array<string | number> = [now, JOB_STATES.length]
    for (const state of JOB_STATES) states.push(STATE_KEY[state], LIST_STATES.has(state) ? 'l' : 'z')
    // One script per batch, all in one pipeline: Redis serves other clients between batches.
    const pipeline = redis.pipeline() as unknown as {
      bsList(...args: Array<string | number>): void
      exec(): Promise<Array<[Error | null, unknown]> | null>
    }
    for (let i = 0; i < names.length; i += LIMITS.listBatch)
      pipeline.bsList(prefix, ...states, ...names.slice(i, i + LIMITS.listBatch))
    const [results, workers] = await Promise.all([
      names.length ? pipeline.exec().then((r) => r ?? []) : [],
      this.workerCounts(connectionId),
    ])
    throwIfLost(results)
    // A Redis that refuses scripts (an ACL without EVALSHA, say) still gets its queue list.
    if (results.some(([e]) => e)) return this.overviewByCommand(connectionId, names, workers)
    const lines = results.flatMap(([, text]) => (text as string).split('\n'))
    const n = JOB_STATES.length
    const nowMin = Math.floor(now / 60_000)
    return names.map((name, i) => {
      const [head = '', completed = '', failed = ''] = (lines[i] ?? '').split(';')
      const row = head.split(',').map(Number)
      const counts = {} as JobCounts
      JOB_STATES.forEach((state, j) => {
        counts[state] = row[j] || 0
      })
      const c = minutes(completed, nowMin)
      const f = minutes(failed, nowMin)
      // Metrics that can't be read leave both kinds out, as one failed read did in the script.
      const metrics = (completed || failed) && c && f ? { completed: c, failed: f } : null
      const queue = {
        name,
        counts,
        isPaused: row[n] === 1,
        workers: workers ? (workers.get(name) ?? 0) : null,
        recent: metrics && { completed: windowSum(metrics.completed), failed: windowSum(metrics.failed) },
        // 24-hour totals read up to 1,440 points per queue, so only the single-queue view has them.
        day: null,
      }
      return {
        ...queue,
        health: this.health(connectionId, queue),
        spark: metrics ? { completed: metrics.completed.slice(0, 30), failed: metrics.failed.slice(0, 30) } : undefined,
      }
    })
  }

  /** overview without scripts: a pipeline of single commands, and no metrics when scripts are refused. */
  private async overviewByCommand(
    connectionId: string,
    names: string[],
    workers: Map<string, number> | null
  ): Promise<QueueSummary[]> {
    const [base, metrics] = await Promise.all([
      this.summaries(connectionId, names),
      this.metrics(connectionId, names, true),
    ])
    return base.map((queue, i) => {
      const withStats = {
        ...queue,
        workers: workers ? (workers.get(queue.name) ?? 0) : null,
        recent: metrics[i]?.recent ?? null,
        day: null,
      }
      return { ...withStats, health: this.health(connectionId, withStats), spark: metrics[i]?.spark }
    })
  }

  /**
   * Every queue's overview, shared for 2 s. Each computation finds the queue names itself (see
   * discover for minAgeMs), so a background refresh picks up queues added meanwhile.
   */
  private allQueues(connectionId: string, minAgeMs = 10_000): Promise<QueueSummary[]> {
    return this.counts.run(connectionId, async () =>
      this.liveOverview(connectionId, (await this.discover(connectionId, minAgeMs)).names)
    )
  }

  /** What every poll of one overview shares: totals, the stat strip, filter counts and sorted orders. */
  private fleetFigures(all: QueueSummary[]): FleetFigures {
    let figures = this.figures.get(all)
    if (!figures) {
      const totals = emptyCounts()
      for (const queue of all) for (const state of JOB_STATES) totals[state] += queue.counts[state]
      figures = { all, totals, overall: overallOf(all), filterCounts: filterCountsOf(all), sorted: new Map() }
      this.figures.set(all, figures)
    }
    return figures
  }

  private sorted(figures: FleetFigures, sort: QueueSort, dir: SortDir): QueueSummary[] {
    const key = `${sort}|${dir}`
    let sorted = figures.sorted.get(key)
    if (!sorted) figures.sorted.set(key, (sorted = sortQueues(figures.all, sort, dir)))
    return sorted
  }

  /** The grouping with its separator detected, and the groups it makes: once per discovery of the names. */
  private groupingOf(settings: GroupingSettings, names: string[]): { grouping: GroupingSettings; groupCount: number } {
    let byKey = this.groupings.get(names)
    if (!byKey) this.groupings.set(names, (byKey = new Map()))
    const key = `${settings.on}|${settings.auto}|${settings.sep}|${settings.depth}`
    let found = byKey.get(key)
    if (!found) {
      const grouping = this.detected(settings, names)
      found = { grouping, groupCount: grouping.on ? assignGroups(names, grouping).sizes.size : 0 }
      byKey.set(key, found)
    }
    return found
  }

  /**
   * overview() for the queue list, reading again only the queues that changed. A queue whose event
   * stream didn't move since it was last read keeps its counts and 30-minute figures until the
   * minute turns (when those figures shift), with its workers and health worked out again, so an
   * open page costs little more than its busy queues.
   */
  private async liveOverview(connectionId: string, names: string[]): Promise<QueueSummary[]> {
    const now = Date.now()
    const minute = Math.floor(now / 60_000)
    let last = this.lastList.get(connectionId)
    if (!last) this.lastList.set(connectionId, (last = new Map()))
    const ask = names.flatMap((name) => {
      const s = last.get(name)
      return s?.quiet && s.minute === minute ? [{ name, eventId: s.eventId, since: s.at }] : []
    })
    const changed = ask.length ? await this.changedQueues(connectionId, ask) : new Set<string>()
    const quiet = new Set(ask.filter((q) => !changed.has(q.name)).map((q) => q.name))
    const toRead = names.filter((name) => !quiet.has(name))
    // Noted before the queues are read, so an event that comes meanwhile is a change next time.
    const ids = toRead.length ? await this.lastEventIds(connectionId, toRead) : []
    const [read, workers] = await Promise.all([
      toRead.length ? this.overview(connectionId, toRead) : [],
      quiet.size ? this.workerCounts(connectionId) : null,
    ])
    toRead.forEach((name, i) => {
      const unmoved = ids[i] !== '' && last.get(name)?.eventId === ids[i]
      last.set(name, { eventId: ids[i], at: now, minute, quiet: unmoved, row: read[i] })
    })
    const live = new Set(names)
    for (const name of last.keys()) if (!live.has(name)) last.delete(name)
    return names.map((name) => {
      const s = last.get(name)!
      if (!quiet.has(name)) return s.row
      s.at = now
      const withStats = { ...s.row, workers: workers ? (workers.get(name) ?? 0) : null }
      return { ...withStats, health: this.health(connectionId, withStats) }
    })
  }

  async listQueues(
    connectionId: string,
    opts: {
      page: number
      pageSize: number
      search?: string
      sort?: QueueSort
      dir?: SortDir
      filter?: QueueFilter
      /** Only these queues, in this order (the sidebar's pins). */
      names?: string[]
      grouping?: GroupingSettings
      /** 'groups', 'flat' (the default), or 'auto'. 'groups' and 'auto' group only when grouping makes 2+ groups. */
      list?: 'groups' | 'flat' | 'auto'
      /** Groups whose default open state the user flipped. */
      flipped?: string[]
      /** Answer with the queues dismissed from the Needs attention badge, and leave them out of filter=attention. */
      dismissals?: boolean
    }
  ): Promise<QueueListResponse> {
    const { names, truncated } = await this.discover(connectionId)
    const all = await this.allQueues(connectionId)
    const dismissed = opts.dismissals ? await this.dismissals(connectionId, all) : undefined

    const figures = this.fleetFigures(all)
    const search = opts.search?.toLowerCase()
    // Names are unique, so the sort is a total order: filtering the sorted list gives what sorting the filtered one would.
    const sorted = this.sorted(figures, opts.sort ?? 'health', opts.dir ?? 'asc')
    const named = search ? sorted.filter((q) => q.name.toLowerCase().includes(search)) : sorted
    const filterCounts = search ? filterCountsOf(named) : figures.filterCounts
    let filtered = opts.filter && opts.filter !== 'all' ? named.filter(QUEUE_FILTER[opts.filter]) : named
    if (dismissed && opts.filter === 'attention') filtered = filtered.filter((q) => !Object.hasOwn(dismissed, q.name))
    if (opts.names) {
      const byName = new Map(filtered.map((q) => [q.name, q]))
      filtered = opts.names.flatMap((n) => byName.get(n) ?? [])
    }
    const { grouping, groupCount } = this.groupingOf(opts.grouping ?? DEFAULT_GROUPING, names)
    // Fewer than two groups is not worth grouping: the page hides Grouped, so a stale link opens flat.
    const view = groupCount >= 2 && (opts.list === 'groups' || opts.list === 'auto') ? 'groups' : 'flat'
    const pageSize = clamp(opts.pageSize, 1, LIMITS.maxPageSize)
    const page = Math.max(1, opts.page)
    // Grouped, only open groups carry rows, so the response stays small however many queues there are.
    const groups = view === 'groups' ? groupQueues(names, filtered, grouping, new Set(opts.flipped)) : undefined
    const rows = groups ? [] : filtered.slice((page - 1) * pageSize, page * pageSize)
    return {
      queues: rows,
      overall: figures.overall,
      filterCounts,
      grouping,
      groupCount,
      view,
      groups,
      total: filtered.length,
      totals: figures.totals,
      page,
      pageSize,
      truncated,
      generatedAt: Date.now(),
      ...(dismissed && { dismissed }),
    }
  }

  /**
   * One CLIENT LIST per connection, shared by every queue that asks for its workers.
   * Null when the server refuses CLIENT LIST (common on managed Redis).
   */
  private clientList(connectionId: string): Promise<string | null> {
    return this.clients.run(connectionId, async () => {
      const redis = await this.pool.get(connectionId)
      try {
        return (await redis.client('LIST')) as string
      } catch (error) {
        if (lost(error)) throw error
        return null
      }
    })
  }

  /** Worker count per queue name, decoded from BullMQ's "<prefix>:<base64 queue>[:w:<name>]" client names. */
  private async workerCounts(connectionId: string): Promise<Map<string, number> | null> {
    const list = await this.clientList(connectionId)
    if (list === null) return null
    const head = `${this.prefix(connectionId)}:`
    const counts = new Map<string, number>()
    for (const line of list.split('\n')) {
      const name = parseClientLine(line).name
      if (!name?.startsWith(head)) continue
      const rest = name.slice(head.length)
      const sep = rest.indexOf(':')
      const encoded = sep === -1 ? rest : rest.slice(0, sep)
      // Queue clients and QueueEvents use other suffixes; only bare names and ":w:" are workers.
      if (sep !== -1 && !rest.startsWith(':w:', sep)) continue
      const queue = Buffer.from(encoded, 'base64').toString()
      counts.set(queue, (counts.get(queue) ?? 0) + 1)
    }
    return counts
  }

  /** For the Connections page: queues found, how many need attention, and workers across them. */
  async connectionStats(
    connectionId: string
  ): Promise<{ queues: number; attention: number; workers: { total: number; queues: number } | null }> {
    const { names } = await this.discover(connectionId)
    const all = await this.allQueues(connectionId)
    const counts = await this.workerCounts(connectionId)
    let workers: { total: number; queues: number } | null = null
    if (counts) {
      workers = { total: 0, queues: 0 }
      for (const name of names) {
        const n = counts.get(name) ?? 0
        workers.total += n
        if (n) workers.queues++
      }
    }
    return { queues: names.length, attention: overallOf(all).attention, workers }
  }

  /**
   * For /api/metrics, with queue names rediscovered once a minute. Shared for 5 s, so several
   * scrapers cost one. Scrapers run around the clock, so a queue with no new events since the last
   * scrape keeps its figures (as history and alerts do), with only its workers counted again; the
   * rest are read by scrapeQueues.
   */
  scrape(connectionId: string): Promise<ScrapedConnection> {
    return this.scrapes.run(connectionId, async () => {
      const now = Date.now()
      const { names, truncated } = await this.discover(connectionId, 60_000)
      let last = this.lastScrape.get(connectionId)
      if (!last) this.lastScrape.set(connectionId, (last = new Map()))
      const ask = names.flatMap((name) => {
        const s = last.get(name)
        return s?.quiet && !refreshDue(name, s.fullAt, now) ? [{ name, eventId: s.eventId, since: s.at }] : []
      })
      const changed = ask.length ? await this.changedQueues(connectionId, ask) : new Set<string>()
      const quiet = new Set(ask.filter((q) => !changed.has(q.name)).map((q) => q.name))
      const toRead = names.filter((name) => !quiet.has(name))
      // Noted before the queues are read, so an event that comes meanwhile is a change next time.
      const ids = toRead.length ? await this.lastEventIds(connectionId, toRead) : []
      const [read, workers] = await Promise.all([
        this.scrapeQueues(connectionId, toRead, toRead.length === names.length),
        this.workerCounts(connectionId),
      ])
      toRead.forEach((name, i) => {
        const prev = last.get(name)
        const unmoved = ids[i] !== '' && prev?.eventId === ids[i]
        last.set(name, { eventId: ids[i], at: now, fullAt: now, quiet: unmoved, queue: read[i] })
      })
      for (const name of quiet) last.get(name)!.at = now
      const live = new Set(names)
      for (const name of last.keys()) if (!live.has(name)) last.delete(name)
      const queues = names.map((name) => ({
        ...last.get(name)!.queue,
        workers: workers ? (workers.get(name) ?? 0) : null,
      }))
      return { queues, truncated }
    })
  }

  /**
   * The queue list's overview of these queues (cached when it is all of them: the same reads a page
   * load makes), plus one pipeline of O(1) reads per queue: BullMQ's running completed and failed
   * totals, and when the waiting job that has waited longest became ready (OLDEST_WAITING).
   */
  private async scrapeQueues(
    connectionId: string,
    names: string[],
    everyQueue: boolean
  ): Promise<ScrapedConnection['queues']> {
    if (!names.length) return []
    const all = everyQueue ? await this.allQueues(connectionId, 60_000) : await this.overview(connectionId, names)
    const redis = scripts(await this.pool.get(connectionId))
    const prefix = this.prefix(connectionId)
    const pipeline = redis.pipeline() as ReturnType<Redis['pipeline']> & { bsOldest(prefix: string): void }
    for (const q of all) {
      const base = `${prefix}:${q.name}:`
      pipeline.hget(`${base}metrics:completed`, 'count')
      pipeline.hget(`${base}metrics:failed`, 'count')
      pipeline.bsOldest(base)
    }
    const results = (await pipeline.exec()) ?? []
    throwIfLost(results)
    const value = (i: number) => (results[i]?.[0] ? null : (results[i]?.[1] as string | null))
    const queues = all.map((q, i) => {
      const completed = value(i * 3)
      const failed = value(i * 3 + 1)
      return {
        name: q.name,
        counts: q.counts,
        isPaused: q.isPaused,
        workers: q.workers,
        completedTotal: completed === null ? null : Number(completed),
        failedTotal: failed === null ? null : Number(failed),
        oldestReadyAt: Number(value(i * 3 + 2)) || null,
      }
    })
    return queues
  }

  /**
   * Groups the newest failed jobs by error fingerprint, the 10 biggest groups first; `since` (ms)
   * limits it to jobs that failed at or after then.
   */
  async errorGroups(connectionId: string, queue: string, since?: number): Promise<QueueErrorsResponse> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    // Grouped inside the shared run, so the shared result holds the groups, not the jobs.
    return this.heavy(connectionId, `errors|${base}|${since ?? ''}|${this.sigKeys()}`, async () => {
      const jobs = await this.fingerprinted(
        connectionId,
        redis,
        base,
        await this.newestFailed(redis, base, LIMITS.errorSample, since)
      )
      const groups = new Map<string, ErrorGroup>()
      for (const f of jobs) {
        let g = groups.get(f.fp)
        if (!g) groups.set(f.fp, (g = { signature: f.fp, count: 0, latestJobId: f.id, firstAt: f.at, lastAt: f.at }))
        g.count++
        if (f.at > 0 && (!g.firstAt || f.at < g.firstAt)) g.firstAt = f.at
        if (f.at > g.lastAt!) g.lastAt = f.at
      }
      for (const g of groups.values()) {
        g.firstAt ||= undefined
        g.lastAt ||= undefined
      }
      return { groups: [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 10), sampled: jobs.length }
    })
  }

  /** Bullship's own hash of the limits it wrote for a queue, with who and when. */
  private settingsKey(connectionId: string, queue: string) {
    return `bullship:settings:${this.prefix(connectionId)}:${queue}`
  }

  /** The Settings tab: limits from BullMQ's meta hash, the rate limiter's window, and counts. */
  async queueSettings(connectionId: string, queue: string): Promise<QueueSettings> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    const [[summary], meta, used, ttl, events, mine, exists, schedulers] = await Promise.all([
      this.summaries(connectionId, [queue]),
      redis.hmget(`${base}meta`, 'concurrency', 'max', 'duration', 'opts.maxLenEvents', 'version'),
      redis.get(`${base}limiter`),
      redis.pttl(`${base}limiter`),
      redis.xlen(`${base}events`),
      redis.hgetall(this.settingsKey(connectionId, queue)),
      redis.exists(`${base}meta`),
      redis.zcard(`${base}repeat`),
    ])
    if (!exists) throw new NotFoundError(`Queue not found: ${queue}`)
    const [concurrency, max, duration, maxLen, version] = meta
    const parse = (v?: string) => {
      try {
        return v ? (JSON.parse(v) as LimitRecord) : undefined
      } catch {
        return undefined
      }
    }
    return {
      isPaused: summary.isPaused,
      counts: summary.counts,
      schedulers,
      concurrency: concurrency ? Number(concurrency) : null,
      rate: max ? { max: Number(max), duration: duration ? Number(duration) : null } : null,
      rateUsed: Number(used) || 0,
      rateTtl: Math.max(0, ttl),
      maxLenEvents: maxLen ? Number(maxLen) : null,
      events,
      version: version ? version.replace(/^bullmq:/, '') : null,
      keyPrefix: base.slice(0, -1),
      setFromBullship: { concurrency: parse(mine.concurrency), rate: parse(mine.rate) },
    }
  }

  /**
   * Sets or removes the global concurrency or rate limit with BullMQ's own calls, and records
   * the value, who and when in Bullship's hash, so the tab can tell a Bullship value from one
   * the app's code set later (last write wins).
   */
  async setLimit(
    connectionId: string,
    queue: string,
    body: { kind: 'concurrency' | 'rate'; value?: number; duration?: number; by: string }
  ): Promise<void> {
    const key = this.settingsKey(connectionId, queue)
    const remove = !body.value
    await this.mutate(connectionId, queue, async (q) => {
      if (body.kind === 'concurrency')
        await (remove ? q.removeGlobalConcurrency() : q.setGlobalConcurrency(body.value!))
      else await (remove ? q.removeGlobalRateLimit() : q.setGlobalRateLimit(body.value!, body.duration!))
    })
    const redis = await this.pool.get(connectionId)
    if (remove) await redis.hdel(key, body.kind)
    else {
      const record: LimitRecord = {
        value: body.value!,
        ...(body.kind === 'rate' && { duration: body.duration }),
        by: body.by,
        at: Date.now(),
      }
      await redis.hset(key, body.kind, JSON.stringify(record))
    }
  }

  /** Deletes the queue with BullMQ's obliterate (which pauses it first), then Bullship's own hashes for it. */
  async obliterate(connectionId: string, queue: string): Promise<void> {
    await this.mutate(connectionId, queue, (q) => q.obliterate())
    const redis = await this.pool.get(connectionId)
    await redis.del(this.settingsKey(connectionId, queue), this.errorStateKey(connectionId, queue))
    await redis.hdel(this.dismissalKey(connectionId), queue)
    this.forgetQueues(connectionId)
  }

  /** Bullship's own hash of the connection's queues dismissed from the Needs attention badge. */
  private dismissalKey(connectionId: string) {
    return `bullship:attention:${this.prefix(connectionId)}`
  }

  /** The dismissals that still hold over `all` (see stillDismissed); the ones that ended are deleted. */
  private async dismissals(connectionId: string, all: QueueSummary[]): Promise<Record<string, QueueDismissal>> {
    const redis = await this.pool.get(connectionId)
    const key = this.dismissalKey(connectionId)
    const raw = await redis.hgetall(key)
    const byName = new Map(all.map((q) => [q.name, q]))
    // No prototype, so a queue named constructor or __proto__ is one more name.
    const held: Record<string, QueueDismissal> = Object.create(null)
    const ended: string[] = []
    for (const [name, json] of Object.entries(raw)) {
      let d: QueueDismissal | undefined
      try {
        d = JSON.parse(json)
      } catch {}
      const q = byName.get(name)
      if (d && q && stillDismissed(d, verdictOf(q))) held[name] = d
      else ended.push(name)
    }
    if (ended.length) await redis.hdel(key, ...ended)
    return held
  }

  /**
   * Dismisses a queue from the Needs attention badge for everyone, while it keeps its current
   * problem; undefined when it needs no attention now. `dismissed: false` brings it back.
   */
  async setDismissed(
    connectionId: string,
    queue: string,
    dismissed: boolean,
    by?: string
  ): Promise<QueueDismissal | null | undefined> {
    const redis = await this.pool.get(connectionId)
    if (!dismissed) {
      await redis.hdel(this.dismissalKey(connectionId), queue)
      return null
    }
    const q = (await this.allQueues(connectionId)).find((s) => s.name === queue)
    const v = q && verdictOf(q)
    if (!v?.attention) return undefined
    const d: QueueDismissal = { word: v.word, at: Date.now(), by }
    await redis.hset(this.dismissalKey(connectionId), queue, JSON.stringify(d))
    return d
  }

  /** Bullship's own hash of resolve and mute state for a queue's error fingerprints. */
  private errorStateKey(connectionId: string, queue: string) {
    return `bullship:errors:${this.prefix(connectionId)}:${queue}`
  }

  /**
   * The Errors tab: failed jobs grouped by fingerprint (errorTabGroups), with per-slot counts
   * for the window, merged with the shared resolve and mute state. Timed mutes that ran out, and
   * "until it gets worse" mutes whose last hour is over 10x their usual rate, are cleared here.
   * `tzOffset` is the browser's getTimezoneOffset(), so day and 6 h slots line up with its clock.
   */
  async errorTab(connectionId: string, queue: string, window: ErrorWindow, tzOffset = 0): Promise<ErrorTabResponse> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    const stateKey = this.errorStateKey(connectionId, queue)
    const now = Date.now()
    const { slotMs, slots } = ERROR_SLOTS[window]
    const off = tzOffset * 60_000
    const slotStart = Math.floor((now - off) / slotMs) * slotMs + off - (slots - 1) * slotMs
    const [rawState, failed, top] = await Promise.all([
      redis.hgetall(stateKey),
      redis.zcard(`${base}failed`),
      redis.zrange(`${base}failed`, -1, -1, 'WITHSCORES'),
    ])
    // In the shared result's key, so a new failure is never hidden by it.
    const newest = top[1] ?? ''
    const entries = new Map<string, ErrorStateEntry>()
    for (const [fp, json] of Object.entries(rawState)) {
      try {
        entries.set(fp, JSON.parse(json))
      } catch {}
    }
    const resolvedAt = Object.fromEntries(
      [...entries].filter(([, e]) => e.state === 'resolved').map(([fp, e]) => [fp, e.at])
    )
    const {
      sampled,
      oldest,
      groups: raw,
    } = await this.heavy(
      connectionId,
      `errtab|${base}|${window}|${slotStart}|${JSON.stringify(resolvedAt)}|${failed}|${newest}|${this.sigKeys()}`,
      async () =>
        errorTabGroups(
          await this.fingerprinted(
            connectionId,
            redis,
            base,
            await this.newestFailed(redis, base, LIMITS.errorTabSample)
          ),
          { from: window === 'all' ? 0 : slotStart, start: slotStart, slotMs, slots, now, resolvedAt }
        )
    )
    // A group is new when it first failed in the last 24 h and the read reached further back than that.
    const reachedDayAgo = sampled < LIMITS.errorTabSample || oldest < now - 86_400_000
    const expired: string[] = []
    const rules = this.redaction.rules()
    const groups: ErrorTabGroup[] = []
    for (const g of raw) {
      if (!g.count) continue
      let entry = entries.get(g.fp)
      if (entry?.state === 'muted') {
        const worse = entry.mode === 'worse' && g.hour > 10 * Math.max(entry.baseline ?? 0, 1 / 24)
        if ((entry.until && entry.until <= now) || worse) {
          expired.push(g.fp)
          entry = undefined
        }
      }
      const back = entry?.state === 'resolved' && g.back > entry.at ? g.back : 0
      groups.push({
        fp: g.fp,
        count: g.count,
        firstAt: g.first,
        lastAt: g.last,
        latest: {
          id: String(g.latest),
          at: g.latestAt,
          name: g.latestName,
          attemptsMade: g.latestAtm,
          maxAttempts: g.latestMax,
        },
        buckets: g.buckets,
        names: g.names.map(([name, count]) => ({ name, count })),
        messages: g.msgs.map(([text, count]) => ({ text: redactText(text, rules).text, count })),
        distinct: g.distinct,
        day: g.day,
        status: !entry || back ? 'open' : entry.state,
        // Not new when it goes back to the oldest failure Redis still keeps: it may be older than that.
        isNew: !back && reachedDayAgo && g.first > now - 86_400_000 && g.first > oldest,
        // Spiking: the last hour is over 3x the hourly average of the last day, and at least 5.
        spiking: g.hour >= 5 && g.hour * 24 > 3 * g.day,
        regressed: back ? { resolvedAt: entry!.at, by: entry!.by, backAt: back } : undefined,
        entry,
      })
    }
    if (expired.length) await redis.hdel(stateKey, ...expired)
    return { window, now, slotStart, slotMs, slots, groups, sampled, failed }
  }

  /** Resolves, mutes, reopens or unmutes an error fingerprint; `restore` puts back an earlier entry (Undo). */
  async setErrorState(
    connectionId: string,
    queue: string,
    body: {
      fp: string
      action: 'resolve' | 'reopen' | 'mute' | 'unmute' | 'restore'
      mode?: MuteMode
      baseline?: number
      by?: string
      restore?: ErrorStateEntry | null
    }
  ): Promise<ErrorStateEntry | null> {
    const redis = await this.pool.get(connectionId)
    const key = this.errorStateKey(connectionId, queue)
    const now = Date.now()
    let entry: ErrorStateEntry | null
    switch (body.action) {
      case 'resolve':
        entry = { state: 'resolved', at: now, by: body.by }
        break
      case 'mute': {
        const mode = body.mode ?? 'forever'
        entry = {
          state: 'muted',
          at: now,
          by: body.by,
          mode,
          until: mode === '1h' ? now + 3_600_000 : mode === '24h' ? now + 86_400_000 : undefined,
          baseline: mode === 'worse' ? Math.max(0, Number(body.baseline) || 0) : undefined,
        }
        break
      }
      case 'restore': {
        // Undo puts back what the client read, after checking its shape, credited to whoever undoes it.
        const r = body.restore
        entry =
          r && (r.state === 'muted' || r.state === 'resolved') && Number.isFinite(r.at)
            ? { state: r.state, at: r.at, by: body.by, mode: r.mode, until: r.until, baseline: r.baseline }
            : null
        break
      }
      default:
        entry = null
    }
    if (entry) await redis.hset(key, body.fp, JSON.stringify(entry))
    else await redis.hdel(key, body.fp)
    this.heavyResults.invalidate(`${connectionId}\u0000`)
    return entry
  }

  async workers(connectionId: string, queue: string): Promise<WorkerInfo[]> {
    const base = `${this.prefix(connectionId)}:${Buffer.from(queue).toString('base64')}`
    const list = (await this.clientList(connectionId)) ?? ''
    const workers: WorkerInfo[] = []
    for (const line of list.split('\n')) {
      const fields = parseClientLine(line)
      const name = fields.name
      if (name && (name === base || name.startsWith(`${base}:w:`))) {
        workers.push({
          name: name === base ? '' : name.slice(base.length + 3),
          addr: fields.addr ?? '',
          age: Number(fields.age) || 0,
          idle: Number(fields.idle) || 0,
        })
      }
    }
    return workers
  }

  /**
   * The Workers tab. Connected workers come from CLIENT LIST; what each one ran comes from the
   * jobs' processedBy, which BullMQ only writes for workers with a name option. Named connections
   * that share a name are one row. Jobs without processedBy go to the only unnamed worker when
   * there is exactly one; with several, they can't be told apart and their counts stay null.
   */
  async workerTab(connectionId: string, queue: string): Promise<WorkerTabResponse> {
    const redis = await this.pool.get(connectionId)
    const base = `${this.prefix(connectionId)}:${Buffer.from(queue).toString('base64')}`
    const now = Date.now()
    const slotMs = 20_000
    const slots = 90
    const stripFrom = Math.floor(now / slotMs) * slotMs - (slots - 1) * slotMs
    const [list, json] = await Promise.all([
      this.clientList(connectionId),
      this.heavy(connectionId, `workers|${queue}|${stripFrom}`, () =>
        scripts(redis).bsWorkers(
          this.queueKey(connectionId, queue),
          now - 3_600_000,
          stripFrom,
          slotMs,
          slots,
          LIMITS.workerScan,
          LIMITS.workerActive,
          6
        )
      ),
    ])
    const act = JSON.parse(json) as {
      since: number
      workers: Array<[string, number, number, unknown]> | Record<string, never>
      active: Array<[string, string, string, number]> | Record<string, never>
      last: [string, number] | false
    }
    // cjson encodes an empty table as {}, so lists may arrive as objects.
    const runs = new Map(
      (Array.isArray(act.workers) ? act.workers : []).map(([pb, c, f, b]) => [
        pb,
        {
          c,
          f,
          blocks: (Array.isArray(b) ? b : []) as Array<
            [number, number, number, Array<[string, string, number]> | object]
          >,
        },
      ])
    )
    const active = Array.isArray(act.active) ? act.active : []

    const rows = new Map<string, WorkerTabRow & { pb: string }>()
    for (const line of (list ?? '').split('\n')) {
      const f = parseClientLine(line)
      if (!f.name || !(f.name === base || f.name.startsWith(`${base}:w:`))) continue
      const named = f.name !== base
      const name = named ? f.name.slice(base.length + 3) : `conn ${f.id}`
      const row = rows.get(name) ?? {
        name,
        named,
        pb: named ? name : '',
        addrs: [],
        age: 0,
        idle: Infinity,
        active: [],
        completed: 0,
        failed: 0,
        blocks: [],
      }
      row.addrs.push(f.addr ?? '')
      row.age = Math.max(row.age, Number(f.age) || 0)
      row.idle = Math.min(row.idle, Number(f.idle) || 0)
      rows.set(name, row)
    }
    const unnamed = [...rows.values()].filter((r) => !r.named)
    const owner = (pb: string) => (pb ? rows.get(pb) : unnamed.length === 1 ? unnamed[0] : undefined)
    for (const row of rows.values()) {
      const r = owner(row.pb) === row ? runs.get(row.pb) : undefined
      if (!row.named && unnamed.length > 1) {
        row.completed = row.failed = null
        continue
      }
      row.completed = r?.c ?? 0
      row.failed = r?.f ?? 0
      row.blocks = (r?.blocks ?? []).map(([slot, completed, failed, jobs]) => ({
        slot,
        completed,
        failed,
        jobs: (Array.isArray(jobs) ? jobs : []).map(([id, name, f]) => ({ id, name, failed: f === 1 })),
      }))
    }
    // Runs no row shows: by workers that left, by unnamed workers that can't be told apart, and by
    // named workers whose name Redis refused as a client name (BullMQ can't set one with a space).
    let processed = 0
    const uncounted: WorkerTabResponse['uncounted'] = []
    for (const [pb, r] of runs) {
      processed += r.c + r.f
      if (owner(pb)?.completed == null) uncounted.push({ name: pb, runs: r.c + r.f })
    }
    uncounted.sort((a, b) => b.runs - a.runs)
    let unmatchedActive = 0
    for (const [id, pb, name, startedAt] of active.sort((a, b) => a[3] - b[3])) {
      const row = owner(pb)
      if (row) row.active.push({ id, name, startedAt })
      else unmatchedActive++
    }
    const last = act.last ? { name: act.last[0], at: act.last[1] } : null
    return {
      now,
      canList: list !== null,
      workers: [...rows.values()].map((r) => ({
        name: r.name,
        named: r.named,
        addrs: r.addrs,
        age: r.age,
        idle: Number.isFinite(r.idle) ? r.idle : 0,
        active: r.active,
        completed: r.completed,
        failed: r.failed,
        blocks: r.blocks,
      })),
      since: act.since,
      stripFrom,
      slotMs,
      slots,
      processed,
      uncounted,
      unmatchedActive,
      activeTotal: active.length,
      last,
    }
  }

  async queueDetail(connectionId: string, queue: string): Promise<QueueDetail> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    const [[summary], [metrics], schedulerCount, workerList, canListClients, exists, backlogRow] = await Promise.all([
      this.summaries(connectionId, [queue]),
      this.metrics(connectionId, [queue], true, true),
      redis.zcard(`${base}repeat`),
      this.workers(connectionId, queue),
      this.clientList(connectionId).then((list) => list !== null),
      redis.exists(`${base}meta`),
      scripts(redis).bsBacklog(base, LIMITS.backlogSample, Date.now() - LIMITS.backlogWindowMs),
    ])
    if (!exists) throw new NotFoundError(`Queue not found: ${queue}`)
    this.noteQueue(connectionId, queue)
    const now = Date.now()
    const [oldest, sampled, recent, firstRecent, newest, lastFinished, nextRun] = backlogRow.map(Number)
    const windowMin = LIMITS.backlogWindowMs / 60_000
    const backlog = {
      oldestWaitingAt: oldest || undefined,
      // Jobs added per minute over the window, from the newest waiting jobs; only meaningful while
      // nothing consumes them. When every sampled job is that recent, they arrived faster than the
      // sample can span the window, so the rate is over the time since the earliest of them.
      addedPerMin: !sampled
        ? undefined
        : recent < sampled
          ? recent / windowMin
          : recent / Math.max(1 / 60, (now - firstRecent) / 60_000),
      lastAddedAt: newest || undefined,
      lastFinishedAt: lastFinished || undefined,
      nextScheduledAt: nextRun || undefined,
    }
    const withStats = {
      ...summary,
      workers: canListClients ? workerList.length : null,
      recent: metrics?.recent ?? null,
      day: metrics?.day ?? null,
    }
    return {
      ...withStats,
      health: this.health(connectionId, withStats),
      spark: metrics?.spark,
      hourAgo: metrics?.hourAgo ?? null,
      backlog,
      workerList,
      schedulerCount,
      generatedAt: now,
    }
  }

  private async summarize(
    redis: Redis,
    base: string,
    ids: string[],
    state: JobState | ((id: string) => JobState)
  ): Promise<JobSummary[]> {
    if (ids.length === 0) return []
    const rows = (await scripts(redis).bsSummaries(
      base,
      LIMITS.maxReasonChars,
      LIMITS.maxNameChars,
      ...ids
    )) as string[][]
    const rules = this.redaction.rules()
    const jobs: JobSummary[] = []
    const stateOf = (id: string) => (typeof state === 'function' ? state(id) : state)
    for (const row of rows) {
      // A state list or set still holds the id but its hash is gone: a ghost id BullMQ left, a key
      // evicted by Redis, or a job removed since the range read. It still counts in the total.
      if (row.length === 1) {
        jobs.push({
          id: row[0],
          name: '',
          state: stateOf(row[0]),
          timestamp: 0,
          attemptsMade: 0,
          delay: 0,
          priority: 0,
          dataBytes: 0,
          missing: true,
        })
        continue
      }
      const [
        id,
        name,
        timestamp,
        processedOn,
        finishedOn,
        atm,
        delay,
        priority,
        progress,
        reason,
        dataBytes,
        attempts,
        locked,
      ] = row
      const jobState = stateOf(id)
      jobs.push({
        id,
        name,
        state: jobState,
        timestamp: Number(timestamp),
        processedOn: processedOn ? Number(processedOn) : undefined,
        finishedOn: finishedOn ? Number(finishedOn) : undefined,
        attemptsMade: Number(atm),
        maxAttempts: attempts ? Number(attempts) : undefined,
        delay: Number(delay),
        priority: Number(priority),
        progress: progress ? redactText(progress, rules).text : undefined,
        failedReason: reason ? redactText(reason, rules).text : undefined,
        dataBytes: Number(dataBytes),
        lockExpired: (jobState === 'active' && locked === '0') || undefined,
      })
    }
    return jobs
  }

  private async rangeIds(redis: Redis, base: string, state: JobState, start: number, end: number) {
    const key = base + STATE_KEY[state]
    if (LIST_STATES.has(state)) {
      const [ids, total] = await Promise.all([redis.lrange(key, start, end), redis.llen(key)])
      return { ids: ids.filter((id) => !id.startsWith('0:')), total }
    }
    const [ids, total] = await Promise.all([
      NEWEST_FIRST.has(state) ? redis.zrevrange(key, start, end) : redis.zrange(key, start, end),
      redis.zcard(key),
    ])
    return { ids, total }
  }

  async listJobs(
    connectionId: string,
    queue: string,
    state: JobState,
    start: number,
    pageSize: number
  ): Promise<JobListResponse> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    const size = clamp(pageSize, 1, LIMITS.maxPageSize)
    const from = Math.max(0, start)
    const { ids, total } = await this.rangeIds(redis, base, state, from, from + size - 1)
    return {
      jobs: await this.summarize(redis, base, ids, state),
      total,
      start: from,
      pageSize: size,
      sort: null,
      now: Date.now(),
    }
  }

  private async stateTotals(redis: Redis, base: string, states: readonly JobState[]): Promise<number[]> {
    const pipeline = redis.pipeline()
    for (const state of states) {
      if (LIST_STATES.has(state)) pipeline.llen(base + STATE_KEY[state])
      else pipeline.zcard(base + STATE_KEY[state])
    }
    const results = (await pipeline.exec()) ?? []
    throwIfLost(results)
    return results.map(([, n]) => Number(n) || 0)
  }

  /** One page of the states laid end to end, each in Redis order. Reads only the page. */
  private async concatenatedPage(redis: Redis, base: string, states: readonly JobState[], from: number, size: number) {
    const totals = await this.stateTotals(redis, base, states)
    const rows: Array<{ id: string; state: JobState }> = []
    let acc = 0
    let pos = from
    for (let i = 0; i < states.length && rows.length < size; i++) {
      if (pos < acc + totals[i]) {
        const local = pos - acc
        const take = Math.min(size - rows.length, totals[i] - local)
        const { ids } = await this.rangeIds(redis, base, states[i], local, local + take - 1)
        for (const id of ids) rows.push({ id, state: states[i] })
        pos += take
      }
      acc += totals[i]
    }
    return { rows, total: totals.reduce((a, b) => a + b, 0) }
  }

  /**
   * The queue page's jobs: one tab (a set of states), optionally filtered and sorted.
   * - Sorts run inside Redis (SORT_JOBS) and send back one page of ids, for tabs of up to
   *   LIMITS.maxSortJobs jobs. The default is Finished newest first. Larger tabs read only the
   *   requested range in Redis order, and say so in sortNote when the user picked the sort.
   * - Filters read every job in the tab (BullMQ can't index job fields; see filterTab) and report
   *   how many they read in `scanned`, calling `progress` after each batch. A poll of a filtered
   *   page on screen (`since` is the `now` it was read at) refreshes its rows without reading the
   *   tab again, as an unfiltered page's rows stay put while new arrivals wait in `fresh`.
   * - With `since`, `fresh` counts jobs that arrived in the tab after it and match the filter.
   */
  async jobs(
    connectionId: string,
    queue: string,
    opts: {
      tab: JobTab
      sort?: JobSort
      dir: SortDir
      start: number
      pageSize: number
      filter?: JobFilter
      since?: number
      progress?: (p: FilterProgress) => void
      /** Stops a filter between batches, when nobody waits for its answer any more. */
      signal?: AbortSignal
    }
  ): Promise<JobListResponse> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    const states = JOB_TABS[opts.tab]
    const size = clamp(opts.pageSize, 1, LIMITS.maxPageSize)
    const from = Math.max(0, Math.floor(opts.start) || 0)
    const filter = opts.filter ?? {}
    const filtering = Object.keys(filter).length > 0
    const spec = filterSpec(filter, this.hideSpec(), this.sigKeys())
    const fresh = opts.since ? this.freshCount(connectionId, redis, base, opts.tab, opts.since, spec) : undefined
    // Awaited only after the page reads; if one of those throws first (Redis dropped), this one's
    // rejection must not go unhandled and take the server down.
    fresh?.catch(() => undefined)
    const now = Date.now()
    let sortNote: string | undefined

    // With no sort chosen, jobs read Finished newest first, unfinished ones after by Added.
    const sort = opts.sort ?? 'finished'
    const dir = opts.sort ? opts.dir : 'desc'
    if (filtering) {
      const view = [connectionId, base, opts.tab, sort, dir, from, size, spec].join('\u0000')
      const kept = opts.since !== undefined && this.filterPages.get(`${view}\u0000${opts.since}`)
      const page =
        kept || (await this.filterTab(connectionId, redis, base, states, SORT_FIELD[sort], dir, from, size, spec, opts))
      this.filterPages.set(`${view}\u0000${opts.since ?? now}`, page)
      const ids = page.rows.map((r) => r.id)
      const stateOf = new Map(page.rows.map((r) => [r.id, r.state]))
      return {
        // A kept page's jobs may have moved on since it was read: they come with where they are now.
        jobs: kept
          ? await this.jobsNow(redis, base, ids)
          : await this.summarize(redis, base, ids, (id) => stateOf.get(id)!),
        total: page.total,
        start: from,
        pageSize: size,
        sort: page.sorted ? { by: sort, dir } : null,
        sortNote:
          page.sorted || !opts.sort
            ? undefined
            : `Sorting works on the first ${LIMITS.maxSortJobs.toLocaleString('en-US')} matching jobs; this page is past them, so it is shown in queue order.`,
        scanned: page.scanned,
        fresh: await fresh,
        now,
      }
    }

    const args: Array<string | number> = [SORT_FIELD[sort], dir, from, size, LIMITS.maxSortJobs]
    for (const state of states) args.push(state, STATE_KEY[state], LIST_STATES.has(state) ? 'l' : 'z')
    const row = await this.heavy(
      connectionId,
      `sort|${base}|${args.join('|')}`,
      () => scripts(redis).bsSort(base, ...args) as Promise<Array<string | number>>
    )
    if (Number(row[0]) !== -1) {
      const stateOf = new Map<string, JobState>()
      const ids: string[] = []
      for (let i = 2; i < row.length; i += 2) {
        ids.push(String(row[i]))
        stateOf.set(String(row[i]), row[i + 1] as JobState)
      }
      return {
        jobs: await this.summarize(redis, base, ids, (id) => stateOf.get(id)!),
        total: Number(row[0]),
        start: from,
        pageSize: size,
        sort: { by: sort, dir },
        fresh: await fresh,
        now,
      }
    }
    if (opts.sort)
      sortNote = `Sorting works on up to ${LIMITS.maxSortJobs.toLocaleString('en-US')} jobs; this tab has ${Number(row[1]).toLocaleString('en-US')}, so it is shown in queue order.`

    const { rows, total } = await this.concatenatedPage(redis, base, states, from, size)
    const stateOf = new Map(rows.map((r) => [r.id, r.state]))
    return {
      jobs: await this.summarize(
        redis,
        base,
        rows.map((r) => r.id),
        (id) => stateOf.get(id)!
      ),
      total,
      start: from,
      pageSize: size,
      sort: null,
      sortNote,
      fresh: await fresh,
      now,
    }
  }

  /**
   * Summaries of these jobs with the state each is in now, wherever that is; jobs that are gone
   * (or in no state's list) are left out. The Jobs tab asks for the rows it shows that a poll of
   * its page no longer returns, to tell a job that left the tab from one that moved to another page.
   */
  async jobsById(connectionId: string, queue: string, ids: string[]): Promise<JobSummary[]> {
    const redis = await this.pool.get(connectionId)
    return this.jobsNow(redis, this.queueKey(connectionId, queue), ids.slice(0, LIMITS.maxPageSize))
  }

  private async jobsNow(redis: Redis, base: string, ids: string[]): Promise<JobSummary[]> {
    if (ids.length === 0) return []
    const states = await scripts(redis).bsNow(base, ...ids)
    const stateOf = new Map(ids.map((id, i) => [id, states[i] as JobState | 'unknown' | '']))
    const known = ids.filter((id) => stateOf.get(id) !== '' && stateOf.get(id) !== 'unknown')
    const jobs = await this.summarize(redis, base, known, (id) => stateOf.get(id) as JobState)
    return jobs.filter((j) => !j.missing) // removed since bsNow
  }

  /** Jobs in the tab that arrived after `since` and match the filter; see FRESH_JOBS. */
  private async freshCount(
    connectionId: string,
    redis: Redis,
    base: string,
    tab: JobTab,
    since: number,
    spec: string
  ): Promise<number | undefined> {
    const field = FRESH_FIELD[tab]
    if (!field) return undefined
    const args: Array<string | number> = [field, since, LIMITS.freshScan, spec]
    for (const state of JOB_TABS[tab])
      args.push(STATE_KEY[state], LIST_STATES.has(state) ? 'l' : 'z', ORDERED_STATES.has(state) ? '1' : '0')
    return Number(
      await this.heavy(connectionId, `fresh|${base}|${args.join('|')}`, () => scripts(redis).bsFresh(base, ...args))
    )
  }

  /** Job names among the tab's newest jobs with their counts, most common first (at most 50). */
  async jobNames(connectionId: string, queue: string, tab: JobTab): Promise<Array<{ name: string; count: number }>> {
    const redis = await this.pool.get(connectionId)
    const args: Array<string | number> = [LIMITS.filterScan]
    for (const state of JOB_TABS[tab]) args.push(STATE_KEY[state], LIST_STATES.has(state) ? 'l' : 'z')
    const key = this.queueKey(connectionId, queue)
    const row = await this.heavy(connectionId, `names|${key}|${args.join('|')}`, () =>
      scripts(redis).bsNames(key, ...args)
    )
    const out: Array<{ name: string; count: number }> = []
    for (let i = 0; i < row.length; i += 2) out.push({ name: String(row[i]), count: Number(row[i + 1]) })
    return out.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 50)
  }

  /**
   * Run times (processedOn to finishedOn) per queue and job name, from the newest completed jobs:
   * LIMITS.runTimeScan of one queue, or LIMITS.runTimeEach of each of the first LIMITS.runTimeQueues
   * queues. A heavy read: two pipelines of single commands, so Redis serves others between them.
   */
  async runTimes(connectionId: string, queue?: string): Promise<RunTimesResponse> {
    const redis = await this.pool.get(connectionId)
    const all = queue === undefined ? (await this.listNames(connectionId)).names : [queue]
    const queues = all.slice(0, LIMITS.runTimeQueues)
    const each = queue === undefined ? LIMITS.runTimeEach : LIMITS.runTimeScan
    return this.heavy(connectionId, `runtimes|${each}|${queues.join('\u0000')}`, async () => {
      const lists = redis.pipeline()
      for (const q of queues) lists.zrevrange(`${this.queueKey(connectionId, q)}completed`, 0, each - 1)
      const listed = (await lists.exec()) ?? []
      throwIfLost(listed)
      const fields = redis.pipeline()
      const of: string[] = []
      queues.forEach((q, i) => {
        for (const id of (listed[i]?.[1] as string[] | null) ?? []) {
          fields.hmget(this.queueKey(connectionId, q) + id, 'name', 'processedOn', 'finishedOn')
          of.push(q)
        }
      })
      const rows = of.length ? ((await fields.exec()) ?? []) : []
      throwIfLost(rows)
      const groups = new Map<string, { queue: string; name: string; runs: number[] }>()
      rows.forEach(([, value], i) => {
        const [name, started, finished] = (value as Array<string | null>) ?? []
        const run = Number(finished) - Number(started)
        if (!name || !started || !finished || !(run >= 0)) return
        const key = `${of[i]}\u0000${name}`
        const g = groups.get(key) ?? { queue: of[i]!, name, runs: [] }
        g.runs.push(run)
        groups.set(key, g)
      })
      const at = (runs: number[], p: number) => runs[Math.min(runs.length - 1, Math.floor(p * runs.length))]!
      return {
        queues: queues.length,
        queuesTotal: all.length,
        perQueue: each,
        jobs: of.length,
        groups: [...groups.values()]
          .map(({ queue, name, runs }) => {
            runs.sort((a, b) => a - b)
            return { queue, name, jobs: runs.length, p50: at(runs, 0.5), p95: at(runs, 0.95), max: runs.at(-1)! }
          })
          .sort((a, b) => b.p95 - a.p95),
      }
    })
  }

  /** Ids of up to LIMITS.maxBulk jobs in a tab that match a filter, for bulk actions on a filtered view. */
  async matchingIds(
    connectionId: string,
    queue: string,
    tab: JobTab,
    filter: JobFilter
  ): Promise<Array<{ id: string; state: JobState }>> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    const spec = filterSpec(filter, this.hideSpec(), this.sigKeys())
    const page = await this.filterTab(
      connectionId,
      redis,
      base,
      JOB_TABS[tab],
      'timestamp',
      'desc',
      0,
      LIMITS.maxBulk,
      spec
    )
    return page.rows
  }

  /**
   * Filters every job in the states, LIMITS.filterScan per FILTER_JOBS script (fewer when a
   * payload filter reaches its byte budget), each script one heavy() run: other clients get Redis
   * between batches, and a caller holds one slot at a time, so the per-caller cap still applies.
   * Only the page is kept: the best from+size matches so far, merged after each batch, or in read
   * order (sorted false) once from+size passes LIMITS.maxSortJobs. Ids that moved between batches
   * (offsets shift as jobs arrive or leave) can be read twice or missed; the page lists each once.
   */
  private async filterTab(
    connectionId: string,
    redis: Redis,
    base: string,
    states: readonly JobState[],
    field: string,
    dir: SortDir,
    from: number,
    size: number,
    spec: string,
    opts: { progress?: (p: FilterProgress) => void; signal?: AbortSignal } = {}
  ): Promise<FilteredPage> {
    const sorted = from + size <= LIMITS.maxSortJobs
    const triples: string[] = []
    for (const state of states) triples.push(state, STATE_KEY[state], LIST_STATES.has(state) ? 'l' : 'z')
    // An error filter's fingerprints are worked out here, a batch ahead of each script.
    const { err } = JSON.parse(spec) as JobFilter
    let rows: FilterRow[] = []
    const ids = new Set<string>()
    let at = 0
    let total = 1
    let matched = 0
    while (at < total) {
      opts.signal?.throwIfAborted()
      const skip = sorted ? 0 : Math.max(0, from - matched)
      const keep = sorted ? from + size : size - rows.length
      const args = [sorted ? field : '', dir, at, LIMITS.filterScan, skip, keep, spec, ...triples]
      const batchAt = at
      const row = await this.heavy(connectionId, `filter|${base}|${args.join('|')}`, async () => {
        if (!err) return scripts(redis).bsFilter(base, ...args)
        const eh = await this.errorHints(connectionId, redis, base, states, batchAt, err)
        const hinted = [...args]
        hinted[6] = JSON.stringify({ ...(JSON.parse(spec) as object), eh })
        return scripts(redis).bsFilter(base, ...hinted)
      })
      total = Number(row[0])
      const read = Number(row[1])
      matched += Number(row[2])
      for (let i = 3; i < row.length; i += 4) {
        const id = String(row[i])
        if (ids.has(id)) continue
        const v = String(row[i + 2])
        rows.push({
          id,
          state: row[i + 1] as JobState,
          v: v === '' ? undefined : v[0] === 'n' ? Number(v.slice(1)) : v.slice(1),
          added: Number(row[i + 3]),
        })
        ids.add(id)
      }
      if (sorted && rows.length > from + size) {
        rows.sort((a, b) => sortRows(a, b, dir === 'desc'))
        for (const r of rows.splice(from + size)) ids.delete(r.id)
      }
      at += read
      opts.progress?.({ scanned: Math.min(at, total), total, matched })
      if (read === 0) break
    }
    if (sorted) rows = rows.sort((a, b) => sortRows(a, b, dir === 'desc')).slice(from, from + size)
    return { rows, total: matched, scanned: at, sorted }
  }

  /**
   * For an error filter: whether each job the FILTER_JOBS batch from `at` reads (the states laid
   * end to end, LIMITS.filterScan jobs) has fingerprint `err`, by id, so the script needn't work
   * fingerprints out itself. A job that moves into the batch meanwhile is left to the script.
   */
  private async errorHints(
    connectionId: string,
    redis: Redis,
    base: string,
    states: readonly JobState[],
    at: number,
    err: string
  ): Promise<Record<string, boolean>> {
    const sizes = redis.pipeline()
    for (const state of states)
      if (LIST_STATES.has(state)) sizes.llen(base + STATE_KEY[state])
      else sizes.zcard(base + STATE_KEY[state])
    const counted = (await sizes.exec()) ?? []
    throwIfLost(counted)
    const ranges = redis.pipeline()
    const read: JobState[] = []
    let total = 0
    let n = 0
    for (const [i, state] of states.entries()) {
      const size = Number(counted[i][1]) || 0
      const from = Math.max(0, at - total)
      if (from < size && n < LIMITS.filterScan) {
        const to = Math.min(size, from + LIMITS.filterScan - n) - 1
        const key = base + STATE_KEY[state]
        if (LIST_STATES.has(state)) ranges.lrange(key, from, to)
        // Failed jobs come with their finish time, so ones read before aren't read again.
        else if (state === 'failed') ranges.zrevrange(key, from, to, 'WITHSCORES')
        else ranges.zrevrange(key, from, to)
        read.push(state)
        n += to - from + 1
      }
      total += size
    }
    const listed = (await ranges.exec()) ?? []
    throwIfLost(listed)
    const jobs: Array<[string, number | undefined]> = []
    for (const [i, state] of read.entries()) {
      const flat = (listed[i][1] ?? []) as string[]
      const step = state === 'failed' ? 2 : 1
      for (let k = 0; k < flat.length; k += step)
        // `0:…` entries are BullMQ's markers, not jobs.
        if (!flat[k].startsWith('0:')) jobs.push([flat[k], step === 2 ? Number(flat[k + 1]) : undefined])
    }
    const out: Record<string, boolean> = {}
    for (const f of await this.fingerprinted(connectionId, redis, base, jobs, false)) out[f.id] = f.fp === err
    return out
  }

  async jobDetail(connectionId: string, queue: string, id: string): Promise<JobDetail> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    const [row, state, kids] = await Promise.all([
      scripts(redis).bsDetail(
        `${base}${id}`,
        `${base}${id}:logs`,
        LIMITS.maxFieldBytes,
        LIMITS.maxNameChars
      ) as Promise<Array<string | number>>,
      jobState(redis, base, id),
      // A parent's children, in any queue: still to run, finished, and failed.
      redis
        .pipeline()
        .scard(`${base}${id}:dependencies`)
        .hlen(`${base}${id}:processed`)
        .hlen(`${base}${id}:failed`)
        .zcard(`${base}${id}:unsuccessful`)
        .exec(),
    ])
    if (Number(row[0]) !== 1) throw new NotFoundError(`Job not found: ${id}`)
    const field = (value: unknown, bytes: unknown): TextField => {
      const v = String(value)
      const b = Number(bytes)
      return { value: v, bytes: b, truncated: b > Buffer.byteLength(v) }
    }
    const at = (i: number) => field(row[1 + i * 2], row[2 + i * 2])
    const optional = (i: number) => (Number(row[2 + i * 2]) > 0 ? at(i) : undefined)
    const [name, timestamp, processedOn, finishedOn, atm, , delay, priority, parentKey, processedBy, locked, defa] = row
      .slice(11, 23)
      .map(String)
    const rules = this.redaction.rules()
    // Errors and traces are free text: the value after a hidden name is replaced.
    const scrub = (f: TextField): TextField => {
      const { text, hidden } = redactText(f.value, rules)
      return hidden ? { ...f, value: text } : f
    }
    const traces: TextField[] = []
    for (let i = 25; i < row.length; i += 2) traces.push(scrub(field(row[i], row[i + 1])))
    const opts = at(1)
    const reasonField = optional(3)
    const progress = optional(4)
    let maxAttempts: number | undefined
    let backoff: string | undefined
    let kept: JobDetail['kept']
    if (!opts.truncated) {
      try {
        const o = JSON.parse(opts.value)
        if (typeof o.attempts === 'number') maxAttempts = o.attempts
        backoff = describeBackoff(o.backoff)
        kept = { completed: keptOf(o.removeOnComplete), failed: keptOf(o.removeOnFail) }
      } catch {}
    }
    const attempts = attemptsOf(
      state,
      Number(atm) || 0,
      traces,
      reasonField && scrub(reasonField),
      Number(processedOn) || undefined,
      Number(finishedOn) || undefined
    )
    let eventStream: JobDetail['eventStream']
    const ran = attempts.filter((a) => a.outcome !== 'pending')
    if (ran.some((a) => !a.startedAt)) {
      const runs = await scripts(redis).bsRuns(
        `${base}events`,
        `${base}meta`,
        id,
        String(Number(timestamp) || 0),
        finishedOn ? String(Number(finishedOn) + 1) : '+',
        LIMITS.maxEventScan,
        ran.length
      )
      eventStream = addRunTimes(ran, runs)
    }
    // The delayed set's score is the run time times 0x1000; changeDelay moves it without touching timestamp.
    const score = state === 'delayed' ? await redis.zscore(`${base}delayed`, id) : null
    const data = redactField(at(0), rules)
    const returnvalue = optional(2)
    const parentParts = parentKey ? parentKey.split(':') : []
    const parentId = parentParts.pop()
    const parentQueue = parentParts.pop()
    return {
      id,
      name,
      state,
      timestamp: Number(timestamp),
      processedOn: processedOn ? Number(processedOn) : undefined,
      finishedOn: finishedOn ? Number(finishedOn) : undefined,
      attemptsMade: Number(atm) || 0,
      maxAttempts,
      backoff,
      delay: Number(delay) || 0,
      runsAt: score ? Math.floor(Number(score) / 0x1000) : undefined,
      priority: Number(priority) || 0,
      progress: progress && redactField(progress, rules, []).field.value,
      progressBytes: progress?.truncated ? progress.bytes : undefined,
      data: data.field,
      opts,
      returnvalue: returnvalue && redactField(returnvalue, rules, rules.returnvalue).field,
      attempts,
      parent: parentId && parentQueue ? { queue: parentQueue, id: parentId } : undefined,
      children: (kids ?? []).reduce((n, [, count]) => n + (Number(count) || 0), 0),

      deferredFailure: defa
        ? { text: defa, child: this.jobOfKey(connectionId, /^child (.+) failed$/.exec(defa)?.[1]) }
        : undefined,
      logCount: Number(row[23]),
      worker: processedBy || undefined,
      lockExpired: (state === 'active' && locked === '0') || undefined,
      redacted: data.hidden || undefined,
      kept,
      eventStream,
    }
  }

  async jobLogs(
    connectionId: string,
    queue: string,
    id: string,
    start: number,
    size: number
  ): Promise<JobLogsResponse> {
    const redis = await this.pool.get(connectionId)
    const key = `${this.queueKey(connectionId, queue)}${id}:logs`
    const count = clamp(size, 1, LIMITS.maxLogPage)
    const from = Math.max(0, start)
    const rules = this.redaction.rules()
    const logs: string[] = []
    let total = 0
    do {
      const at = from + logs.length
      const [length, ...lines] = await scripts(redis).bsLogs(
        key,
        at,
        count - logs.length,
        LIMITS.maxLogLine,
        LIMITS.logScriptBytes
      )
      total = Number(length)
      for (let i = 0; i < lines.length; i += 2) {
        const line = redactText(String(lines[i]), rules).text
        logs.push(Number(lines[i + 1]) > LIMITS.maxLogLine ? `${line}…` : line)
      }
      if (lines.length === 0) break
    } while (logs.length < count && from + logs.length < total)
    return { logs, total, start: from }
  }

  /**
   * The Schedulers tab, read straight from BullMQ's keys: each scheduler's hash in
   * "<queue>:repeat:<id>" (the same fields getJobScheduler returns) and its next run from the
   * "repeat" set. Upcoming runs come from cron-parser, which BullMQ itself uses; last runs from
   * the newest finished jobs (SCHEDULER_RUNS), so a rarely-run scheduler in a busy queue may
   * show none. BullMQ keeps a scheduler that reached its limit or end date in the set, with the
   * time of its last job: when that job has started or is gone, nothing adds another, so the
   * scheduler is shown as ended with no next run.
   */
  schedulers(connectionId: string, queue: string): Promise<SchedulersResponse> {
    return this.schedulerResults.run(`${connectionId}\u0000${queue}\u0000`, () =>
      this.readSchedulers(connectionId, queue)
    )
  }

  private async readSchedulers(connectionId: string, queue: string): Promise<SchedulersResponse> {
    const redis = await this.pool.get(connectionId)
    const base = this.queueKey(connectionId, queue)
    const now = Date.now()
    const [entries, total, runsJson] = await Promise.all([
      redis.zrange(`${base}repeat`, 0, LIMITS.schedulerRows - 1, 'WITHSCORES'),
      redis.zcard(`${base}repeat`),
      scripts(redis).bsSchedulerRuns(base, LIMITS.schedulerRunScan, 10, 120),
    ])
    const pipeline = redis.pipeline()
    for (let i = 0; i < entries.length; i += 2) {
      pipeline.hmget(
        `${base}repeat:${entries[i]}`,
        'name',
        'pattern',
        'every',
        'tz',
        'ic',
        'limit',
        'startDate',
        'endDate',
        'offset',
        'data',
        'opts'
      )
      // The job for the next run, "repeat:<id>:<next>".
      pipeline.hmget(`${base}repeat:${entries[i]}:${entries[i + 1]}`, 'timestamp', 'processedOn')
    }
    const replies = (await pipeline.exec()) ?? []
    throwIfLost(replies)
    const rows = replies.filter((_, i) => i % 2 === 0)
    const nextJobs = replies.filter((_, i) => i % 2 === 1).map(([, v]) => v as Array<string | null>)
    const runs = JSON.parse(runsJson) as Record<string, Array<[string, number, number, number, string]>>
    const num = (v: string | null | undefined) => (v ? Number(v) : undefined)
    const json = (v: string | null | undefined, fallback: unknown) => {
      if (!v) return fallback
      if (v.length > LIMITS.maxFieldBytes) return null
      try {
        return JSON.parse(v) as unknown
      } catch {
        return fallback
      }
    }
    const rules = this.redaction.rules()
    const schedulers = rows.map(([, value], i): SchedulerRow => {
      const [name, pattern, every, tz, ic, limit, startDate, endDate, offset, data, opts] =
        (value as Array<string | null>) ?? []
      const id = entries[i * 2]
      const next = Number(entries[i * 2 + 1]) || undefined
      // Its job is gone, or started a while ago (a worker adds the next job as it starts one).
      const [added, started] = nextJobs[i] ?? []
      const ended = next !== undefined && next < now && (!added || Number(started || Infinity) < now - 5_000)
      const row = {
        id,
        name: name ?? id,
        pattern: pattern ?? undefined,
        every: num(every),
        offset: num(offset),
        tz: tz ?? undefined,
        next: ended ? undefined : next,
        iterationCount: num(ic),
        limit: num(limit),
        startDate: num(startDate),
        endDate: num(endDate),
        data: redactValue(json(data, {}), rules.keys, rules.data).value,
        opts: (json(opts, {}) ?? {}) as Record<string, unknown>,
      }
      const { times, count } = ended
        ? { times: [], count: 0 }
        : upcomingRuns(row, now, now + 86_400_000, LIMITS.schedulerUpcoming)
      return {
        ...row,
        ...(ended && { ended }),
        upcoming: times,
        upcomingCount: count,
        runs: (runs[id] ?? [])
          .map(([jobId, failed, at, started, reason]) => ({
            id: jobId,
            failed: failed === 1,
            at,
            duration: at && started ? at - started : undefined,
            reason: failed === 1 ? reason : undefined,
          }))
          .sort((a, b) => b.at - a.at)
          .slice(0, 10),
      }
    })
    return { now, schedulers, total, scanned: LIMITS.schedulerRunScan }
  }

  /**
   * The Schedulers page: every queue's schedulers on one connection. One pipelined ZCARD per queue
   * finds the queues that have any, then each is read like the queue tab, a few at a time.
   */
  async allSchedulers(connectionId: string): Promise<SchedulersResponse> {
    const redis = await this.pool.get(connectionId)
    const { names } = await this.discover(connectionId)
    const pipeline = redis.pipeline()
    for (const name of names) pipeline.zcard(`${this.queueKey(connectionId, name)}repeat`)
    const counts = (await pipeline.exec()) ?? []
    throwIfLost(counts)
    const withAny = names.filter((_, i) => Number(counts[i]?.[1]) > 0)
    const schedulers: SchedulersResponse['schedulers'] = []
    let total = 0
    for (let i = 0; i < withAny.length; i += 8) {
      const batch = withAny.slice(i, i + 8)
      const results = await Promise.all(batch.map((name) => this.schedulers(connectionId, name)))
      results.forEach((r, j) => {
        schedulers.push(...r.schedulers.map((s) => ({ ...s, queue: batch[j] })))
        total += r.total
      })
    }
    return { now: Date.now(), schedulers, total, scanned: LIMITS.schedulerRunScan }
  }

  /**
   * The queues an alert rule's scope covers now; [""] for the connection itself. A rule over all
   * queues or a pattern sees a new queue at its next check (every 30 s) where finding queues is
   * cheap, and within a minute however many keys Redis holds.
   */
  async alertTargets(connectionId: string, scope: AlertScope): Promise<string[]> {
    if (scope.kind === 'connection') return ['']
    // A queue without meta is not one (a typo, or obliterated): no target, so the rule says so.
    if (scope.kind === 'queue')
      return (await (await this.pool.get(connectionId)).exists(`${this.queueKey(connectionId, scope.queue)}meta`))
        ? [scope.queue]
        : []
    const { names } = await this.discover(connectionId, 10_000, 60_000)
    return scope.kind === 'all' ? names : names.filter((n) => queueMatches(scope.pattern, n))
  }

  /**
   * One reading of an alert metric for each target, in a few pipelined round trips whatever the
   * number of queues. A metric that can't be read (no maxmemory, CLIENT LIST refused) gives a problem.
   */
  async alertReadings(
    connectionId: string,
    metric: AlertMetric,
    targets: string[],
    windowMs: number
  ): Promise<{ values: Map<string, number>; problem?: string }> {
    if (metric === 'down') {
      // 1 when the connection can't be opened or doesn't answer a PING within 5 s.
      const up = await this.pool
        .get(connectionId)
        .then((r) => Promise.race([r.ping(), new Promise((_, no) => setTimeout(no, 5_000))]))
        .then(
          () => 0,
          () => 1
        )
      return { values: new Map([['', up]]) }
    }
    const redis = await this.pool.get(connectionId)
    const values = new Map<string, number>()
    const now = Date.now()
    const keyOf = (q: string) => this.queueKey(connectionId, q)
    const run = async (add: (p: ReturnType<Redis['pipeline']>, q: string, i: number) => void) => {
      const p = redis.pipeline()
      targets.forEach((q, i) => add(p, q, i))
      // While ioredis reconnects, each command fails on its own instead of the pipeline: that is
      // no reading, not a 0 that would resolve every alert at the start of an outage.
      const res = (await p.exec()) ?? []
      throwIfLost(res)
      return res
    }
    switch (metric) {
      case 'memory': {
        const info = await redis.info('memory')
        const field = (k: string) => Number(new RegExp(`^${k}:(\\d+)`, 'm').exec(info)?.[1] ?? 0)
        const max = field('maxmemory')
        if (!max) return { values, problem: 'maxmemory is not set on this Redis, so there is no limit to compare with' }
        values.set('', Math.round((field('used_memory') / max) * 1000) / 10)
        return { values }
      }
      case 'failed': {
        // The failed set alone undercounts once removeOnFail drops jobs (with removeOnFail: true it
        // is always empty), so FAILED_COUNT also reads the event stream and BullMQ's metrics. It
        // reads up to failedEventScan entries per queue, so queues go a few at a time, like stalled.
        const s = scripts(redis)
        const since = now - windowMs
        for (let i = 0; i < targets.length; i += LIMITS.stalledBatch) {
          const batch = targets.slice(i, i + LIMITS.stalledBatch)
          const res = await this.heavy(connectionId, `failed|${since}|${batch.join('\u0000')}`, () =>
            Promise.all(
              batch.map((q) =>
                s.bsFailed(
                  `${keyOf(q)}failed`,
                  `${keyOf(q)}events`,
                  `${keyOf(q)}metrics:failed`,
                  `${keyOf(q)}metrics:failed:data`,
                  since,
                  now,
                  LIMITS.failedEventScan
                )
              )
            )
          )
          batch.forEach((q, j) => values.set(q, Number(res[j])))
        }
        return { values }
      }
      case 'waiting': {
        const res = await run((p, q) =>
          p
            .llen(`${keyOf(q)}wait`)
            .llen(`${keyOf(q)}paused`)
            .zcard(`${keyOf(q)}prioritized`)
        )
        targets.forEach((q, i) =>
          values.set(
            q,
            [0, 1, 2].reduce((sum, j) => sum + Number(res[i * 3 + j]?.[1] ?? 0), 0)
          )
        )
        return { values }
      }
      case 'oldest': {
        const p = scripts(redis).pipeline() as ReturnType<Redis['pipeline']> & { bsOldest(prefix: string): void }
        for (const q of targets) p.bsOldest(keyOf(q))
        const res = (await p.exec()) ?? []
        throwIfLost(res)
        targets.forEach((q, i) => {
          const ready = Number(res[i]?.[1])
          values.set(q, ready ? Math.max(0, Math.round((now - ready) / 1000)) : 0)
        })
        return { values }
      }
      case 'workers': {
        const counts = await this.workerCounts(connectionId)
        if (!counts) return { values, problem: 'This Redis refuses CLIENT LIST, so workers cannot be counted' }
        for (const q of targets) values.set(q, counts.get(q) ?? 0)
        return { values }
      }
      case 'stalled': {
        // Each queue's read scans up to maxEventScan stream entries. Sent all at once they would
        // queue up in Redis as one long block, so they go a few queues at a time, as heavy
        // scripts: other clients, and other heavy reads, get Redis between batches.
        const s = scripts(redis)
        const since = now - windowMs
        for (let i = 0; i < targets.length; i += LIMITS.stalledBatch) {
          const batch = targets.slice(i, i + LIMITS.stalledBatch)
          const res = await this.heavy(connectionId, `stalled|${since}|${batch.join('\u0000')}`, () =>
            Promise.all(batch.map((q) => s.bsStalled(`${keyOf(q)}events`, since, LIMITS.maxEventScan)))
          )
          batch.forEach((q, j) => values.set(q, res[j].length))
        }
        return { values }
      }
      case 'scheduler': {
        const counts = await run((p, q) => p.zcard(`${keyOf(q)}repeat`))
        const withAny = targets.filter((_, i) => Number(counts[i]?.[1]) > 0)
        for (const q of targets) values.set(q, 0)
        for (let i = 0; i < withAny.length; i += 8) {
          const batch = withAny.slice(i, i + 8)
          const res = await Promise.all(batch.map((q) => this.schedulers(connectionId, q)))
          batch.forEach((q, j) => values.set(q, res[j].schedulers.filter((sc) => sc.runs[0]?.failed).length))
        }
        return { values }
      }
    }
  }

  /**
   * The last 24 h of a count metric read back from BullMQ, for the rule editor's preview before
   * Bullship has recorded any: failed jobs from the failed set (by finishedOn), stalled jobs from the
   * event stream. Only what BullMQ still keeps counts, so stream trimming lowers it. Undefined for
   * other metrics, more than 50 queues, or a failed set removeOnFail may have dropped jobs from.
   */
  async alertHistory(
    connectionId: string,
    metric: AlertMetric,
    targets: string[],
    windowMs: number
  ): Promise<AlertSeries | undefined> {
    if ((metric !== 'failed' && metric !== 'stalled') || !targets.length || targets.length > 50 || !windowMs)
      return undefined
    const redis = await this.pool.get(connectionId)
    const now = Date.now()
    const start = Math.floor(now / ALERT_STEP_MS) * ALERT_STEP_MS - (ALERT_POINTS - 1) * ALERT_STEP_MS
    // Readings at each step's end and every window inside it, as the evaluator would have taken.
    const sub = Math.max(windowMs, ALERT_STEP_MS / 15)
    const times: number[][] = []
    for (let i = 0; i < ALERT_POINTS; i++) {
      const end = Math.min(now, start + (i + 1) * ALERT_STEP_MS)
      const at: number[] = []
      for (let t = end; t > start + i * ALERT_STEP_MS; t -= sub) at.push(t)
      times.push(at)
    }
    const perTarget: number[][][] = []
    if (metric === 'failed') {
      const p = redis.pipeline()
      // Only a failed set that still holds a job from before the range holds every failure in it
      // (removeOnFail drops the oldest first); otherwise the readings Bullship recorded are used.
      for (const q of targets) p.zcount(`${this.queueKey(connectionId, q)}failed`, '-inf', `(${start - windowMs}`)
      for (const q of targets)
        for (const at of times) for (const t of at) p.zcount(`${this.queueKey(connectionId, q)}failed`, t - windowMs, t)
      const res = (await p.exec()) ?? []
      throwIfLost(res)
      if (res.slice(0, targets.length).some(([, older]) => !Number(older))) return undefined
      let k = targets.length
      for (const _ of targets) perTarget.push(times.map((at) => at.map(() => Number(res[k++]?.[1] ?? 0))))
    } else {
      const s = scripts(redis)
      for (const q of targets) {
        const stamps = await s.bsStalled(
          `${this.queueKey(connectionId, q)}events`,
          start - windowMs,
          LIMITS.maxEventScan
        )
        perTarget.push(times.map((at) => at.map((t) => stamps.filter((x) => x > t - windowMs && x <= t).length)))
      }
    }
    const hi = times.map((at, i) => (at.length ? Math.max(...perTarget.flatMap((pt) => pt[i])) : null))
    const lo = times.map((at, i) => (at.length ? Math.min(...perTarget.flatMap((pt) => pt[i])) : null))
    return { start, hi, lo }
  }

  /**
   * The Flows page. Roots are parents with no parent: in waiting-children (up to flowRunning, newest
   * first), waiting, running or delayed once their children are done, and finished among each
   * queue's newest completed and failed jobs (see flowRoots). Each unfinished root and each
   * finished one sent is walked in Redis (FLOW_TREE) to sum its children and find a failed child it
   * waits for. Finished flows come newest first, `limit` at a time. Everyone polling the same page
   * size and filter within 5 s shares one answer.
   */
  flows(connectionId: string, limit: number, only?: FlowStatus): Promise<FlowsResponse> {
    return this.flowLists.run(`${connectionId}\u0000${limit}\u0000${only ?? ''}`, () =>
      this.readFlows(connectionId, limit, only)
    )
  }

  private async readFlows(connectionId: string, limit: number, only?: FlowStatus): Promise<FlowsResponse> {
    const redis = await this.pool.get(connectionId)
    const prefix = this.prefix(connectionId)
    const { roots, unread } = await this.flowRoots(connectionId)
    const now = Date.now()
    const running = roots
      .filter((r) => r.state === 'waiting-children' || r.state === 'queued')
      .sort((a, b) => b.ts - a.ts)
      .slice(0, LIMITS.flowRunning)
    const finished = roots.filter((r) => r.state === 'completed' || r.state === 'failed').sort((a, b) => b.fin - a.fin)
    const day = finished.filter((r) => r.fin >= now - 86_400_000)
    const done = day
      .filter((r) => r.state === 'completed')
      .map((r) => r.fin - r.ts)
      .sort((a, b) => a - b)
    const wanted = only === 'completed' || only === 'failed' ? finished.filter((r) => r.state === only) : finished
    const page = only === 'running' || only === 'blocked' ? [] : wanted.slice(0, limit)
    const summarize = async (list: FlowRoot[]) => {
      const out: FlowSummary[] = []
      for (let i = 0; i < list.length; i += 16) {
        const trees = await Promise.all(
          list
            .slice(i, i + 16)
            .map((r) => this.flowTree(redis, prefix, `${prefix}:${r.queue}:${r.id}`, LIMITS.flowListNodes))
        )
        for (const t of trees) if (t.nodes.length && t.nodes[0].state !== 'missing') out.push(summarizeFlow(t.nodes))
      }
      return out
    }
    const live = await summarize(running)
    const pageFlows = await summarize(page)
    const counts: Record<FlowStatus, number> = { running: 0, blocked: 0, failed: 0, completed: 0 }
    // A root with a deferred failure is failed already, though BullMQ fails it only when a worker takes it.
    const doomed = live.filter((f) => f.status === 'failed' && f.rootState !== 'failed').length
    for (const f of live) if (f.status === 'running' || f.status === 'blocked') counts[f.status]++
    counts.failed += doomed
    for (const r of finished) counts[r.state === 'failed' ? 'failed' : 'completed']++
    const inProgress = live.filter((f) => f.status === 'running' || f.status === 'blocked')
    const blockedNewest = inProgress
      .filter((f) => f.status === 'blocked')
      .sort((a, b) => (b.culprit?.finishedOn ?? 0) - (a.culprit?.finishedOn ?? 0))[0]
    const flows = [...live, ...pageFlows]
    return {
      now,
      flows: only ? flows.filter((f) => f.status === only) : flows,
      more: page.length < (only === 'running' || only === 'blocked' ? 0 : wanted.length),
      counts,
      liveChildren: inProgress.reduce((n, f) => n + f.children.total, 0),
      latestBlocked: blockedNewest && { name: blockedNewest.name, failedAt: blockedNewest.culprit?.finishedOn },
      failed24h: day.length - done.length + doomed,
      completed24h: done.length,
      medianMs: done.length ? done[Math.floor(done.length / 2)] : undefined,
      scanned: LIMITS.flowFinishedScan,
      unread,
    }
  }

  /**
   * Every flow root on the connection, read again only where something changed. A queue whose event
   * stream didn't move since it was read keeps the roots found then. A queue read again reads only
   * the completed and failed jobs that finished since (from FLOW_SKEW_MS earlier, for workers whose
   * clocks run behind), the ends of the lists a parent waits or runs in, and the roots it had, wherever
   * they are now. A read stops starting queues once it has read LIMITS.flowScanBudget jobs; the
   * queues it left, and those read longest ago, come first next time, and until a queue is read
   * once its flows are missing (`unread`). Forgetting the queues (which a viewer can ask for) starts
   * a new read; the one it replaces stops at its next batch, so repeated forgets never run reads side by side.
   */
  private flowRoots(connectionId: string): Promise<{ roots: FlowRoot[]; unread: number }> {
    return this.flowRootReads.run(connectionId, async () => {
      const fill = Symbol(connectionId)
      this.flowFills.set(connectionId, fill)
      const redis = await this.pool.get(connectionId)
      const { names } = await this.discover(connectionId)
      let scans = this.flowScans.get(connectionId)
      if (!scans) this.flowScans.set(connectionId, (scans = new Map()))
      const known = scans
      const live = new Set(names)
      for (const name of known.keys()) if (!live.has(name)) known.delete(name)
      const ask = names.flatMap((name) => {
        const s = known.get(name)
        return s?.eventId ? [{ name, eventId: s.eventId, since: s.at }] : []
      })
      const changed = ask.length ? await this.changedQueues(connectionId, ask) : new Set<string>()
      const due = names
        .filter((name) => !known.get(name)?.eventId || changed.has(name))
        .sort((a, b) => (known.get(a)?.at ?? 0) - (known.get(b)?.at ?? 0))
      const after = (mark?: number) => (mark === undefined ? '' : String(mark - FLOW_SKEW_MS))
      let budget = LIMITS.flowScanBudget
      for (let i = 0; i < due.length && budget > 0 && this.flowFills.get(connectionId) === fill; i += 16) {
        const batch = due.slice(i, i + 16)
        // Noted before the queues are read, so an event that comes meanwhile is a change next time.
        const ids = await this.lastEventIds(connectionId, batch)
        const at = Date.now()
        const found = await Promise.all(
          batch.map((q) => {
            const last = known.get(q)
            return scripts(redis).bsFlowRoots(
              this.queueKey(connectionId, q),
              LIMITS.flowRunning,
              LIMITS.flowQueued,
              LIMITS.flowFinishedScan,
              after(last?.marks.completed),
              after(last?.marks.failed),
              JSON.stringify(last?.roots.map((r) => r.id) ?? [])
            )
          })
        )
        found.forEach((json, j) => {
          const res = JSON.parse(json) as {
            r: Array<[string, FlowRoot['state'], number, number]> | Record<string, never>
            n: number
            c: string
            f: string
          }
          const queue = batch[j]
          const marks = known.get(queue)?.marks
          budget -= res.n
          known.set(queue, {
            eventId: ids[j],
            at,
            roots: (Array.isArray(res.r) ? res.r : []).map(([id, state, ts, fin]) => ({ queue, id, state, ts, fin })),
            marks: {
              completed: res.c ? Number(res.c) : marks?.completed,
              failed: res.f ? Number(res.f) : marks?.failed,
            },
          })
        })
      }
      return {
        roots: names.flatMap((name) => known.get(name)?.roots ?? []),
        unread: names.filter((name) => !known.has(name)).length,
      }
    })
  }

  /** One flow with every job in it, for an opened row. */
  async flow(connectionId: string, queue: string, id: string): Promise<FlowDetail> {
    const redis = await this.pool.get(connectionId)
    const prefix = this.prefix(connectionId)
    const { nodes, truncated } = await this.flowTree(redis, prefix, `${prefix}:${queue}:${id}`, LIMITS.flowDetailNodes)
    if (!nodes.length || nodes[0].state === 'missing') throw new NotFoundError(`Job not found: ${id}`)
    const now = Date.now()
    return { now, flow: summarizeFlow(nodes), nodes, truncated }
  }

  private async flowTree(redis: Redis, prefix: string, rootKey: string, max: number) {
    const raw = JSON.parse(
      await scripts(redis).bsFlowTree(rootKey, prefix, max, LIMITS.flowFanout, LIMITS.flowGroupRead)
    ) as { nodes: Array<Record<string, unknown>> | Record<string, never>; truncated: boolean }
    const list = Array.isArray(raw.nodes) ? raw.nodes : []
    const num = (v: unknown) => (typeof v === 'number' && v > 0 ? v : undefined)
    const rules = this.redaction.rules()
    const child = (n: Record<string, unknown>): FlowChild => {
      const flags = typeof n.fl === 'string' ? n.fl : ''
      return {
        queue: String(n.q),
        id: String(n.id),
        name: typeof n.n === 'string' ? n.n : '',
        state: n.s as FlowNode['state'],
        timestamp: Number(n.ts) || 0,
        processedOn: num(n.p),
        finishedOn: num(n.f),
        attemptsMade: Number(n.a) || 0,
        maxAttempts: num(n.at),
        delay: Number(n.dl) || 0,
        reason: typeof n.r === 'string' ? redactText(n.r, rules).text : undefined,
        failParent: flags.includes('fpof'),
        letsParentGoOn: /idof|rdof|cpof/.test(flags),
        deferredFailure: typeof n.df === 'string' ? n.df : undefined,
      }
    }
    const nodes: FlowNode[] = list.map((n) => {
      const groups = Array.isArray(n.g)
        ? (n.g as Array<Record<string, unknown>>).map((g) => {
            const x = (g.x ?? {}) as Record<string, Record<string, unknown> | undefined>
            return {
              queue: String(g.q),
              name: String(g.n),
              count: Number(g.c),
              done: Number(g.done),
              running: Number(g.run),
              failed: Number(g.fail),
              start: num(g.s),
              end: num(g.e),
              started: num(g.ps),
              id: typeof g.id === 'string' ? g.id : undefined,
              waitsOn: x.u && child(x.u),
              failedBy: x.f && child(x.f),
            }
          })
        : undefined
      return { ...child(n), depth: Number(n.d), parent: Number(n.pi) - 1, groups }
    })
    return { nodes: byStart(nodes), truncated: !!raw.truncated }
  }

  /** Run now: adds one job from the scheduler's template, leaving the schedule as it is. */
  async runScheduler(connectionId: string, queue: string, id: string): Promise<string | undefined> {
    return this.mutate(connectionId, queue, async (q) => {
      const s = await q.getJobScheduler(id)
      if (!s) throw new NotFoundError(`Scheduler not found: ${id}`)
      // The template's options minus what made it a scheduled run, so this is a plain one-off job.
      const opts = { ...s.template?.opts } as Record<string, unknown>
      for (const key of ['repeat', 'jobId', 'prevMillis', 'repeatJobKey', 'delay', 'timestamp']) delete opts[key]
      const job = await q.add(s.name, s.template?.data ?? {}, opts)
      return job.id
    })
  }

  async removeScheduler(connectionId: string, queue: string, id: string): Promise<boolean> {
    return this.mutate(connectionId, queue, (q) => q.removeJobScheduler(id))
  }

  /**
   * Writes go through BullMQ's own scripts for correctness. The Queue object borrows the
   * shared client (BullMQ does not close a client it was handed) and is dropped afterwards,
   * so writes never leave a cached Queue, socket, or listener behind. BullMQ is imported on
   * the first write, so a dashboard that only reads never loads it.
   *
   * The Queue leaves the queue's meta alone (skipMetasUpdate): BullMQ would otherwise write its own
   * defaults over the app's, such as opts.maxLenEvents = 10,000, and the app's next event would trim
   * its stream to that. A queue without meta is not one, so a write to it is a 404 that creates
   * nothing. skipVersionCheck saves an INFO per write, but makes BullMQ take Redis for 5.0, where its
   * getState and isJobInState copy whole lists into Lua: writes find states with jobState instead.
   */
  async mutate<T>(connectionId: string, queue: string, action: (q: Queue, redis: Redis) => Promise<T>): Promise<T> {
    const redis = await this.pool.get(connectionId)
    if (!(await redis.exists(`${this.queueKey(connectionId, queue)}meta`)))
      throw new NotFoundError(`Queue not found: ${queue}`)
    const { Queue } = await import('bullmq')
    const q = new Queue(queue, {
      connection: redis,
      prefix: this.prefix(connectionId),
      skipVersionCheck: true,
      skipMetasUpdate: true,
    })
    q.on('error', () => {})
    try {
      return await action(q, redis)
    } finally {
      await q.close().catch(() => {})
      // Some writes (drain, changePriority) add no event, so changedQueues hears of them from here.
      this.touched.set(`${connectionId}\u0000${queue}`, Date.now())
      this.counts.invalidate(connectionId)
      this.heavyResults.invalidate(`${connectionId}\u0000`)
      this.schedulerResults.invalidate(`${connectionId}\u0000${queue}\u0000`)
      this.flowLists.invalidate(`${connectionId}\u0000`)
    }
  }

  /**
   * One history reading for each queue, pipelined. Each script reads a bounded number of jobs
   * (`sample` per state), so a batch blocks Redis for about a millisecond however busy the queues are.
   */
  async historyReadings(
    connectionId: string,
    queues: Array<{ name: string; from: number; edge: number; lateFrom: number }>,
    to: number,
    sample: number,
    tailFrom: number
  ): Promise<HistoryRow[]> {
    const redis = scripts(await this.pool.get(connectionId))
    const pipeline = redis.pipeline() as unknown as {
      bsHistory(...args: Array<string | number>): void
      exec(): Promise<Array<[Error | null, unknown]> | null>
    }
    for (const q of queues)
      pipeline.bsHistory(this.queueKey(connectionId, q.name), q.from, to, sample, q.edge, q.lateFrom, tailFrom)
    const results = (await pipeline.exec()) ?? []
    throwIfLost(results)
    return results.map(([error, value]) => {
      if (error) return null
      // Numbers, except the newest event's id after the first 18.
      const raw = value as Array<number | string>
      return { values: [...raw.slice(0, 18), ...raw.slice(19)].map(Number), eventId: String(raw[18]) }
    })
  }

  /**
   * Which queues have events newer than the id given for each (its newest event when it was last
   * read at `since`), or were written to by Bullship since then: one XREAD per LIMITS.changeBatch
   * queues, so a quiet fleet costs a command or two whatever its size. Each changed stream answers
   * with one entry. A batch Redis refuses (no XREAD in its ACL, say) counts as changed.
   */
  async changedQueues(
    connectionId: string,
    seen: Array<{ name: string; eventId: string; since: number }>
  ): Promise<Set<string>> {
    const changed = new Set<string>()
    for (const { name, since } of seen)
      if ((this.touched.get(`${connectionId}\u0000${name}`) ?? 0) >= since) changed.add(name)
    const ask = seen.filter((q) => !changed.has(q.name))
    if (!ask.length) return changed
    const redis = await this.pool.get(connectionId)
    const pipeline = redis.pipeline()
    for (let i = 0; i < ask.length; i += LIMITS.changeBatch) {
      const batch = ask.slice(i, i + LIMITS.changeBatch)
      pipeline.xread(
        'COUNT',
        1,
        'STREAMS',
        ...batch.map((q) => `${this.queueKey(connectionId, q.name)}events`),
        ...batch.map((q) => q.eventId)
      )
    }
    const results = (await pipeline.exec()) ?? []
    throwIfLost(results)
    const head = this.prefix(connectionId).length + 1
    results.forEach(([error, value], b) => {
      const batch = ask.slice(b * LIMITS.changeBatch, (b + 1) * LIMITS.changeBatch)
      if (error) for (const q of batch) changed.add(q.name)
      else
        for (const [key] of (value as Array<[string, unknown]> | null) ?? [])
          changed.add(key.slice(head, -':events'.length))
    })
    return changed
  }

  /** Each queue's newest event id, '' when its stream is empty or missing, read before the queue is, for changedQueues. */
  async lastEventIds(connectionId: string, names: string[]): Promise<string[]> {
    const redis = scripts(await this.pool.get(connectionId))
    const pipeline = redis.pipeline() as unknown as {
      bsLastEvents(keys: number, ...eventsKeys: string[]): void
      exec(): Promise<Array<[Error | null, unknown]> | null>
    }
    for (let i = 0; i < names.length; i += LIMITS.changeBatch) {
      const keys = names.slice(i, i + LIMITS.changeBatch).map((n) => `${this.queueKey(connectionId, n)}events`)
      pipeline.bsLastEvents(keys.length, ...keys)
    }
    const results = (await pipeline.exec()) ?? []
    throwIfLost(results)
    return results.flatMap(([error, value], b) =>
      error
        ? names.slice(b * LIMITS.changeBatch, (b + 1) * LIMITS.changeBatch).map(() => '')
        : (value as string[]).map(String)
    )
  }

  forgetQueues(connectionId: string) {
    this.discovered.delete(connectionId)
    this.scanning.delete(connectionId)
    this.scrapes.invalidate(connectionId)
    this.lastScrape.delete(connectionId)
    this.lastList.delete(connectionId)
    this.counts.invalidate(connectionId)
    this.heavyResults.invalidate(`${connectionId}\u0000`)
    this.schedulerResults.invalidate(`${connectionId}\u0000`)
    this.flowScans.delete(connectionId)
    this.flowFills.delete(connectionId)
    this.flowRootReads.invalidate(connectionId)
    this.flowLists.invalidate(`${connectionId}\u0000`)
  }
}

/**
 * Fills in start and finish times of the attempts that ran (oldest first) that the job hash has
 * none for, from the job's newest runs in the event stream (see JOB_RUNS). Runs line up with
 * the newest attempts, since BullMQ trims the oldest events first. When attempts are still
 * left without times, returns what the stream keeps, so the page can say why.
 */
function addRunTimes(ran: JobAttempt[], result: number[]): JobDetail['eventStream'] {
  const [since, maxLen, cutShort, ...flat] = result.map(Number)
  const runs: Array<[number, number]> = []
  for (let i = 0; i + 1 < flat.length; i += 2) runs.push([flat[i], flat[i + 1]])
  for (let i = 1; i <= Math.min(runs.length, ran.length); i++) {
    const attempt = ran[ran.length - i]
    const [start, end] = runs[runs.length - i]
    attempt.startedAt ??= start
    if (end) attempt.finishedAt ??= end
  }
  if (!ran.some((a) => !a.startedAt)) return undefined
  return { since: since || undefined, maxLen: maxLen || undefined, cutShort: cutShort === 1 || undefined }
}

/**
 * Rebuilds a job's attempts from what BullMQ stores: attemptsMade (which also counts the
 * successful run), one stack trace per failed attempt (oldest dropped past stackTraceLimit, so
 * traces align with the newest failures), and timestamps for the latest attempt only.
 */
function attemptsOf(
  state: JobState | 'unknown',
  attemptsMade: number,
  traces: TextField[],
  reason: TextField | undefined,
  processedOn: number | undefined,
  finishedOn: number | undefined
): JobAttempt[] {
  // A failed job always has a failed attempt to carry its failedReason, even with attemptsMade 0:
  // BullMQ fails a parent whose child failed (failParentOnFailure) without running it.
  const failed =
    state === 'completed'
      ? Math.max(0, attemptsMade - 1)
      : state === 'failed'
        ? Math.max(1, attemptsMade)
        : attemptsMade
  const attempts: JobAttempt[] = []
  for (let n = 1; n <= failed; n++) {
    const latest = n === failed && state === 'failed'
    attempts.push({
      n,
      outcome: 'failed',
      trace: traces[traces.length - (failed - n) - 1],
      reason: latest ? reason : undefined,
      startedAt: latest ? processedOn : undefined,
      finishedAt: latest ? finishedOn : undefined,
    })
  }
  const next = failed + 1
  if (state === 'completed')
    attempts.push({ n: next, outcome: 'completed', startedAt: processedOn, finishedAt: finishedOn })
  else if (state === 'active') attempts.push({ n: next, outcome: 'active', startedAt: processedOn })
  else if (state !== 'failed' && state !== 'unknown') attempts.push({ n: next, outcome: 'pending' })
  return attempts
}

/** For example "exponential · 2 s" (the base delay) or "fixed · 500 ms". */
function describeBackoff(b: unknown): string | undefined {
  const secs = (ms: number) => (ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`)
  if (typeof b === 'number' && b > 0) return `fixed · ${secs(b)}`
  if (b && typeof b === 'object') {
    const { type, delay } = b as { type?: string; delay?: number }
    if (!type) return undefined
    return typeof delay === 'number' ? `${type} · ${secs(delay)}` : type
  }
  return undefined
}

/** How long BullMQ keeps a finished job, from removeOnComplete/removeOnFail. */
function keptOf(v: unknown): string {
  const age = (s: number) => (s % 86_400 === 0 ? `${s / 86_400} d` : s % 3600 === 0 ? `${s / 3600} h` : `${s} s`)
  if (v === true) return 'none'
  if (typeof v === 'number') return v.toLocaleString('en-US')
  if (v && typeof v === 'object') {
    const { count, age: a } = v as { count?: number; age?: number }
    const parts = [
      typeof count === 'number' ? count.toLocaleString('en-US') : '',
      typeof a === 'number' ? `up to ${age(a)}` : '',
    ].filter(Boolean)
    if (parts.length) return parts.join(', ')
  }
  return 'all'
}

interface FleetFigures {
  all: QueueSummary[]
  totals: JobCounts
  overall: QueueListResponse['overall']
  filterCounts: QueueListResponse['filterCounts']
  /** Every queue in each sort order asked for, by "sort|dir". */
  sorted: Map<string, QueueSummary[]>
}

function filterCountsOf(queues: QueueSummary[]): QueueListResponse['filterCounts'] {
  const counts = { all: queues.length, attention: 0, failed: 0, paused: 0 }
  for (const q of queues)
    for (const f of ['attention', 'failed', 'paused'] as const) if (QUEUE_FILTER[f](q)) counts[f]++
  return counts
}

/** Connection-wide figures for the stat strip, summed over every queue. */
function overallOf(all: QueueSummary[]): QueueListResponse['overall'] {
  let workers: number | null = 0
  let queuesWithoutWorkers = 0
  let attention = 0
  let throughput: { completed: number[]; failed: number[] } | null = null
  for (const q of all) {
    if (q.workers === null) workers = null
    else if (workers !== null) workers += q.workers
    if (q.health.label.startsWith('No workers')) queuesWithoutWorkers++
    if (verdictOf(q).attention) attention++
    if (q.spark) {
      throughput ??= {
        completed: Array(q.spark.completed.length).fill(0),
        failed: Array(q.spark.failed.length).fill(0),
      }
      q.spark.completed.forEach((n, i) => (throughput!.completed[i] += n))
      q.spark.failed.forEach((n, i) => (throughput!.failed[i] += n))
    }
  }
  return { workers, queuesWithoutWorkers, throughput, attention }
}

const SORT_FIELD: Record<JobSort, string> = {
  id: 'id',
  name: 'name',
  state: 'state',
  added: 'timestamp',
  started: 'processedOn',
  finished: 'finishedOn',
  error: 'failedReason',
  duration: 'duration',
  attempts: 'atm',
  priority: 'priority',
}

const QUEUE_FILTER = QUEUE_FILTER_MATCH

/** Bar chart slots per Errors tab window; the newest slot runs to now. */
const ERROR_SLOTS: Record<ErrorWindow, { slotMs: number; slots: number }> = {
  '1h': { slotMs: 2 * 60_000, slots: 30 },
  '24h': { slotMs: 3_600_000, slots: 24 },
  '7d': { slotMs: 6 * 3_600_000, slots: 28 },
  all: { slotMs: 86_400_000, slots: 30 },
}

/** The time a job enters each tab, for the "N new jobs" pill; Delayed and Completed have no pill. */
const FRESH_FIELD: Partial<Record<JobTab, 'timestamp' | 'processedOn' | 'finishedOn'>> = {
  all: 'timestamp',
  waiting: 'timestamp',
  active: 'processedOn',
  failed: 'finishedOn',
}
/** States whose list or set is newest first by a time no earlier than the job's add time. */
const ORDERED_STATES = new Set<JobState>(['waiting', 'paused', 'active', 'completed', 'failed'])

/**
 * Bytes a kept Failure takes, about: its strings (line one byte a character, the others counted
 * at two; its fingerprint and name only when `counted`, the queue's strings so far, lacks them),
 * the key it is kept under, and the object and map slot (measured at about 200 bytes).
 */
const failureBytes = (f: Failure, counted: ReadonlySet<string>) =>
  f.line.length +
  4 * f.id.length +
  (counted.has(f.fp) ? 0 : 2 * f.fp.length) +
  (counted.has(f.name) ? 0 : 2 * f.name.length) +
  240

/** A failed job as error grouping reads it (FAILED_REASONS), with its fingerprint. */
interface Failure {
  id: string
  /** When it failed (ms): finishedOn, else its score in the failed set. */
  at: number
  /** Its reason's first line, cut to 300 bytes, one latin1 character per byte. */
  line: string
  name: string
  atm: number
  /** opts.attempts, 1 when not set. */
  max: number
  fp: string
}

/**
 * The Errors tab's groups of failed jobs, newest first, by fingerprint. Each group carries its
 * first failure and its counts for the last hour and day over all the jobs, when it failed again
 * after being resolved (back), plus, for the window (jobs from `from` on), its count, per-slot
 * counts, job names, and up to 200 distinct messages (the 100 most common kept). At most 200 groups.
 */
function errorTabGroups(
  jobs: Failure[],
  w: { from: number; start: number; slotMs: number; slots: number; now: number; resolvedAt: Record<string, number> }
) {
  const groups = new Map<
    string,
    {
      fp: string
      count: number
      first: number
      last: number
      latest: string
      latestAt: number
      latestName: string
      latestAtm: number
      latestMax: number
      buckets: number[]
      names: Map<string, number>
      lines: Map<string, number>
      distinct: number
      hour: number
      day: number
      back: number
    }
  >()
  let oldest = 0
  for (const f of jobs) {
    const at = f.at
    oldest = at
    let g = groups.get(f.fp)
    if (!g && groups.size < 200) {
      g = {
        fp: f.fp,
        count: 0,
        first: at,
        last: at,
        latest: f.id,
        latestAt: at,
        latestName: f.name,
        latestAtm: f.atm,
        latestMax: f.max,
        buckets: Array<number>(w.slots).fill(0),
        names: new Map(),
        lines: new Map(),
        distinct: 0,
        hour: 0,
        day: 0,
        back: 0,
      }
      groups.set(f.fp, g)
    }
    if (!g) continue
    if (at < g.first) g.first = at
    if (at > w.now - 3_600_000) g.hour++
    if (at > w.now - 86_400_000) g.day++
    const resolved = Object.hasOwn(w.resolvedAt, f.fp) ? w.resolvedAt[f.fp] : undefined
    if (resolved !== undefined && at > resolved && (g.back === 0 || at < g.back)) g.back = at
    if (at < w.from) continue
    g.count++
    g.buckets[Math.min(w.slots - 1, Math.max(0, Math.floor((at - w.start) / w.slotMs)))]++
    g.names.set(f.name, (g.names.get(f.name) ?? 0) + 1)
    const seen = g.lines.get(f.line)
    if (seen !== undefined) g.lines.set(f.line, seen + 1)
    else if (g.distinct < 200) {
      g.distinct++
      g.lines.set(f.line, 1)
    }
  }
  const byCount = <K>(m: Map<K, number>) => [...m].sort((a, b) => b[1] - a[1])
  return {
    sampled: jobs.length,
    oldest,
    groups: [...groups.values()].map(({ names, lines, ...g }) => ({
      ...g,
      names: byCount(names),
      msgs: byCount(lines)
        .slice(0, 100)
        .map(([line, n]): [string, number] => [Buffer.from(line, 'latin1').toString(), n]),
    })),
  }
}

/** A filtered page: its jobs, the matches in all, the jobs read, and whether the sort applied. */
interface FilteredPage {
  rows: Array<{ id: string; state: JobState }>
  total: number
  scanned: number
  sorted: boolean
}

/** A match as FILTER_JOBS returns it: v is the value it sorts by, added its add time when v is missing. */
interface FilterRow {
  id: string
  state: JobState
  v: number | string | undefined
  added: number
}

/** The order of FILTER_JOBS (SORT_LUA's `before`): jobs without a value last, newest added first; ties by id. */
function sortRows(a: FilterRow, b: FilterRow, desc: boolean): number {
  const byId = a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  if (a.v === undefined || b.v === undefined) {
    if (a.v === undefined && b.v === undefined) return b.added - a.added || byId
    return a.v === undefined ? 1 : -1
  }
  if (a.v === b.v) return byId
  if (typeof a.v !== typeof b.v) return typeof a.v === 'number' ? -1 : 1
  const c = a.v < b.v ? -1 : 1
  return desc ? -c : c
}

/**
 * Job filter fields BullMQ can't index, matched inside Redis (see MATCH_LUA in scripts.ts).
 * Times and durations are ms; q is the lowercase search box text, matching the id or name.
 */
export interface JobFilter {
  q?: string
  names?: string[]
  tf?: 'timestamp' | 'processedOn' | 'finishedOn'
  from?: number
  to?: number
  pmin?: number
  pmax?: number
  att?: 'retried' | 'exhausted'
  dmin?: number
  err?: string
  data?: string
}

/**
 * Health rules, worst first:
 * - no workers while jobs wait (only when CLIENT LIST works, so we know);
 * - a failure spike: 50+ failures in 30 minutes, or 10+ that are over 20% of finished jobs;
 * - any failures in 30 minutes (or, with worker metrics off, any failed jobs kept in Redis).
 * A paused queue is reported as paused instead of warnings, since it is not processing by choice.
 */
/**
 * A queue's health. `wasSpiking` says it was in a failure spike on the last read: it then stays
 * there until failures fall clearly below the line (15%, not 20%), so a queue near the line
 * doesn't flip between Failing and Degraded on every poll.
 */
export function healthOf(q: Omit<QueueSummary, 'health' | 'spark' | 'day'>, wasSpiking = false): QueueHealth {
  const backlog = q.counts.waiting + q.counts.prioritized
  if (q.workers === 0 && backlog > 0 && !q.isPaused) {
    return { tone: 'danger', label: `No workers, ${thousands(backlog)} waiting` }
  }
  if (q.recent) {
    const { failed, completed } = q.recent
    const [atLeast, rate] = wasSpiking ? [40, 0.15] : [50, 0.2]
    if (failed >= atLeast || (failed >= 10 && failed / (failed + completed) > rate)) {
      return { tone: 'danger', label: `Failure spike, ${thousands(failed)} failed in 30 min` }
    }
    if (q.isPaused) return { tone: 'paused', label: 'Paused' }
    if (failed > 0) return { tone: 'warning', label: `${thousands(failed)} failed in 30 min` }
    return { tone: 'success', label: 'Healthy' }
  }
  if (q.isPaused) return { tone: 'paused', label: 'Paused' }
  if (q.counts.failed > 0) return { tone: 'warning', label: `${thousands(q.counts.failed)} failed jobs kept` }
  return { tone: 'success', label: 'Healthy' }
}

// toLocaleString builds a formatter on every call, which costs milliseconds across a long queue list.
// Made on first use: its locale data is about 6 MB, which an idle server shouldn't hold.
let enUS: Intl.NumberFormat | undefined
const thousands = (n: number) => (enUS ??= new Intl.NumberFormat('en-US')).format(n)

/** One QUEUE_LIST metrics field: 31 per-minute values, now-30 to now; zeros when BullMQ has none, null when they cannot be read. */
function minutes(text: string, nowMin: number): number[] | null {
  const values = Array<number>(31).fill(0)
  if (!text) return values
  const [count = '', prevTS = '', prevCount = '', ...data] = text.split(',')
  // As Lua's tonumber reads them: blank is not a number.
  const num = (v: string) => (v.trim() === '' ? NaN : Number(v))
  const current = num(count) - num(prevCount)
  // BullMQ's data list starts at the minute before prevTS, newest first; prevTS's own minute is count - prevCount.
  const prevMin = Math.floor(num(prevTS) / 60_000)
  if (!Number.isFinite(current) || !Number.isFinite(prevMin)) return null
  const first = nowMin - 30
  for (let m = first; m <= nowMin; m++) {
    if (m === prevMin) values[m - first] = current
    else if (m < prevMin) values[m - first] = Number(data[prevMin - m - 1]) || 0
  }
  return values
}

/** The 30-minute window: minutes now-29 to now, so the oldest of the 31 values is left out (it is drawn only). */
function windowSum(values: number[]): number {
  let total = 0
  for (let m = 1; m < values.length; m++) total += values[m]
  return total
}

function emptyCounts(): JobCounts {
  return Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as JobCounts
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Number.isFinite(n) ? Math.floor(n) : min))
}

function parseClientLine(line: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const part of line.split(' ')) {
    const eq = part.indexOf('=')
    if (eq > 0) fields[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return fields
}

/**
 * A scheduler's run times in [from, to), as BullMQ adds them: every N ms on the grid through
 * `next`, or the cron pattern in its timezone. Lists at most `max` times; `count` is all of them.
 *
 * BullMQ adds the next job when a worker takes the current one, so: an overdue job (`next` before
 * `from`) runs when a worker takes it, and the next run is the first slot after that; `ic` already
 * counts the job waiting for `next`; and an every-N scheduler adds a job while the clock is still
 * before its end date, so it runs once more after the end date.
 */
export function upcomingRuns(
  s: {
    pattern?: string
    every?: number
    offset?: number
    tz?: string
    next?: number
    limit?: number
    iterationCount?: number
    startDate?: number
    endDate?: number
  },
  from: number,
  to: number,
  max: number
): { times: number[]; count: number } {
  const ahead = s.next !== undefined && s.next >= from
  const left = s.limit ? Math.max(0, s.limit - (s.iterationCount ?? 0) + (ahead ? 1 : 0)) : Infinity
  const times: number[] = []
  if (s.every) {
    const every = s.every
    const end = Math.min(to, s.endDate !== undefined ? s.endDate + every + 1 : Infinity)
    const anchor = s.next ?? s.offset ?? 0
    const first = ahead ? s.next! : anchor + (Math.floor((from - anchor) / every) + 1) * every
    const count = first < end ? Math.min(left, Math.floor((end - 1 - first) / every) + 1) : 0
    for (let i = 0; i < Math.min(count, max); i++) times.push(first + i * every)
    return { times, count }
  }
  if (!s.pattern) return { times, count: 0 }
  let count = 0
  try {
    const start = Math.max(from, s.startDate ?? 0)
    const end = Math.min(to, s.endDate !== undefined ? s.endDate + 1 : Infinity)
    const take = Math.min(max, left)
    const { fields } = CronExpressionParser.parse(s.pattern, { tz: s.tz })
    const [hours, minutes, seconds] = [fields.hour, fields.minute, fields.second].map((f) => f.values.map(Number))
    // The runs inside an hour, as ms past the hour, in order (cron-parser sorts each field).
    const inHour = minutes.flatMap((m) => seconds.map((sec) => m * 60_000 + sec * 1000))
    // Runs in the hour starting at h; a whole hour after the listed times is only counted.
    const hour = (h: number) => {
      if (h >= start && h + 3_600_000 <= end && times.length >= take) count += inHour.length
      else
        for (const o of inHour) {
          const t = h + o
          if (t < start) continue
          if (t >= end) break
          count++
          if (times.length < take) times.push(t)
        }
    }
    // Stepping through each run with cron-parser takes about 40 µs a run, 1.5 s for a pattern that
    // runs each second. When the clocks don't change within a day of the window, it finds only the
    // days the pattern matches and works out their hours; otherwise it steps through each hour. An
    // hour's runs are its minutes × seconds, the hour start plus each.
    const after = (f: Partial<Record<'hour' | 'minute' | 'second', number[]>>, at: number) =>
      new CronExpression(CronFieldCollection.from(fields, f as Parameters<typeof CronFieldCollection.from>[1]), {
        currentDate: new Date(at),
        tz: s.tz,
      })
    const offset = utcOffset(s.tz)
    const fixed = offset(start - 26 * 3_600_000)
    if (fixed === offset(end + 26 * 3_600_000)) {
      const days = after({ hour: [hours[0]], minute: [minutes[0]], second: [seconds[0]] }, start - 25 * 3_600_000)
      for (let f = days.next().getTime(); f < end && count < left; f = days.next().getTime()) {
        const midnight = f - ((((f + fixed) % 86_400_000) + 86_400_000) % 86_400_000)
        for (const h of hours) hour(midnight + h * 3_600_000)
      }
    } else if ((offset(end + 26 * 3_600_000) - fixed) % 3_600_000 === 0) {
      const byHour = after({ minute: [0], second: [0] }, start - 3_600_000)
      for (let h = byHour.next().getTime(); h < end && count < left; h = byHour.next().getTime()) hour(h)
    } else {
      // Clocks that move by half an hour (Lord Howe Island): each run, up to 5,000.
      const each = after({}, start - 1)
      for (let t = each.next().getTime(); t < end && count < Math.min(left, 5_000); t = each.next().getTime()) {
        count++
        if (times.length < take) times.push(t)
      }
    }
  } catch {
    // An unparseable pattern or no more runs: keep what was found.
  }
  return { times, count: Math.min(count, left) }
}

const offsetFormats = new Map<string, Intl.DateTimeFormat>()

/** A function giving a timezone's offset from UTC in ms at a moment; the server's own without one. */
function utcOffset(tz: string | undefined) {
  let format = offsetFormats.get(tz ?? '')
  if (!format) {
    if (offsetFormats.size > 100) offsetFormats.clear()
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    offsetFormats.set(tz ?? '', format)
  }
  return (t: number) => {
    const p = Object.fromEntries(format!.formatToParts(t).map((x) => [x.type, Number(x.value)]))
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000
  }
}

/**
 * Puts each parent's children in the order they started, from the times already read: Redis keeps
 * them in sets and hashes, so it hands back the unfinished ones first and the finished ones in the
 * order they finished. A sub-flow starts when its first job does. Children that have not started
 * follow by when they were added, then by name and ID (FlowProducer adds a whole flow in one
 * millisecond), so a refresh moves a row only when a job starts.
 */
function byStart(nodes: FlowNode[]): FlowNode[] {
  const kids = nodes.map((): number[] => [])
  nodes.forEach((n, i) => n.parent >= 0 && kids[n.parent].push(i))
  // Depth-first order lists a parent before its children, so walking back sees the children first.
  const start = nodes.map(() => Infinity)
  for (let i = nodes.length - 1; i >= 0; i--)
    start[i] = Math.min(
      nodes[i].processedOn ?? Infinity,
      ...(nodes[i].groups ?? []).map((g) => g.started ?? Infinity),
      ...kids[i].map((k) => start[k])
    )
  const out: FlowNode[] = []
  const walk = (i: number, parent: number) => {
    const n = nodes[i]
    const groups = n.groups && [...n.groups].sort((a, b) => (a.started ?? Infinity) - (b.started ?? Infinity) || 0)
    out.push({ ...n, parent, ...(groups && { groups }) })
    const me = out.length - 1
    const order = kids[i].sort(
      (a, b) =>
        start[a] - start[b] ||
        nodes[a].timestamp - nodes[b].timestamp ||
        nodes[a].name.localeCompare(nodes[b].name, 'en', { numeric: true }) ||
        nodes[a].id.localeCompare(nodes[b].id, 'en', { numeric: true })
    )
    for (const k of order) walk(k, me)
  }
  if (nodes.length) walk(0, -1)
  return out
}

/**
 * A flow's row: its children by state, its queues and depth, and why it is stuck. A parent is
 * blocked when it waits for children and one of them failed for good without an option that lets
 * the parent go on: BullMQ never moves such a parent by itself. That child may be one read for a
 * fan-out group. A root with a deferred failure (a child with failParentOnFailure failed) counts as
 * failed: BullMQ fails it as soon as a worker takes it.
 */
export function summarizeFlow(nodes: FlowNode[]): FlowSummary {
  const root = nodes[0]
  const children = { total: 0, done: 0, running: 0, failed: 0, waiting: 0 }
  for (const n of nodes.slice(1)) {
    children.total++
    if (n.state === 'completed') children.done++
    else if (n.state === 'active') children.running++
    else if (n.state === 'failed') children.failed++
    else children.waiting++
  }
  for (const n of nodes)
    for (const g of n.groups ?? []) {
      children.total += g.count
      children.done += g.done
      children.running += g.running
      children.failed += g.failed
      children.waiting += g.count - g.done - g.running - g.failed
    }
  // The listed jobs, then the failed children read for groups, each under the parent of its group.
  const candidates: FlowNode[] = [
    ...nodes,
    ...nodes.flatMap((n, i) =>
      (n.groups ?? []).flatMap((g) =>
        [g.waitsOn, g.failedBy].flatMap((c) => (c ? [{ ...c, depth: n.depth + 1, parent: i }] : []))
      )
    ),
  ]
  const outOfAttempts = (n: FlowNode) => n.state === 'failed' && n.attemptsMade >= (n.maxAttempts ?? 1)
  const blocker = candidates.find(
    (n) =>
      n.parent >= 0 &&
      nodes[n.parent].state === 'waiting-children' &&
      outOfAttempts(n) &&
      !n.failParent &&
      !n.letsParentGoOn
  )
  const finished = root.state === 'failed' || root.state === 'completed'
  const doomed = !finished && !!root.deferredFailure
  const failers = candidates.filter((n) => n.parent >= 0 && n.failParent && n.state === 'failed')
  const failer =
    root.state === 'failed' || doomed
      ? (failers.find((n) => root.deferredFailure?.endsWith(`:${n.queue}:${n.id} failed`)) ?? failers[0])
      : undefined
  const culprit = blocker ?? failer
  const status: FlowStatus =
    root.state === 'failed' || doomed
      ? 'failed'
      : root.state === 'completed'
        ? 'completed'
        : blocker
          ? 'blocked'
          : 'running'
  return {
    queue: root.queue,
    id: root.id,
    name: root.name,
    status,
    rootState: root.state,
    deferredFailure: doomed ? root.deferredFailure : undefined,
    timestamp: root.timestamp,
    finishedOn: finished ? root.finishedOn : undefined,
    children,
    queues: [
      ...new Set([...nodes.map((n) => n.queue), ...nodes.flatMap((n) => (n.groups ?? []).map((g) => g.queue))]),
    ].filter(Boolean),
    levels: Math.max(...nodes.map((n) => n.depth + (n.groups?.length ? 1 : 0))) + 1,
    pending:
      nodes.filter((n) => n.parent === 0 && n.state !== 'completed').length +
      (root.groups ?? []).reduce((a, g) => a + g.count - g.done, 0),
    culprit: culprit && {
      queue: culprit.queue,
      id: culprit.id,
      name: culprit.name,
      attemptsMade: culprit.attemptsMade,
      maxAttempts: culprit.maxAttempts,
      finishedOn: culprit.finishedOn,
      reason: culprit.reason,
      parent: { queue: nodes[culprit.parent].queue, id: nodes[culprit.parent].id, name: nodes[culprit.parent].name },
    },
  }
}

/** The filter as the Lua scripts take it; a payload search carries its byte budget and the fields it skips, an error filter the names fingerprints hide. */
function filterSpec(filter: JobFilter, hide: ReturnType<typeof luaRules>, sigKeys: string): string {
  return JSON.stringify({
    ...filter,
    ...(filter.data && { maxBytes: LIMITS.filterBytes, ...(hide && { hide }) }),
    // An error filter compares fingerprints, which hide the same values the Errors tab hides.
    ...(filter.err && sigKeys && { sk: JSON.parse(sigKeys) as unknown }),
  })
}

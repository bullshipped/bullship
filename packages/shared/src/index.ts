// Response shapes shared by the API and the web UI.

export const JOB_STATES = [
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
  'paused',
  'completed',
  'failed',
] as const
export type JobState = (typeof JOB_STATES)[number]

export type JobCounts = Record<JobState, number>

/** Tabs on the queue page; each covers one or more BullMQ states. */
export const JOB_TABS = {
  all: ['waiting', 'prioritized', 'paused', 'waiting-children', 'active', 'delayed', 'completed', 'failed'],
  waiting: ['waiting', 'prioritized', 'paused', 'waiting-children'],
  active: ['active'],
  delayed: ['delayed'],
  completed: ['completed'],
  failed: ['failed'],
} as const satisfies Record<string, readonly JobState[]>
export type JobTab = keyof typeof JOB_TABS

export const JOB_SORTS = [
  'id',
  'name',
  'state',
  'added',
  'started',
  'finished',
  'duration',
  'attempts',
  'priority',
  'error',
] as const
export type JobSort = (typeof JOB_SORTS)[number]
export type SortDir = 'asc' | 'desc'

export const QUEUE_SORTS = [
  'name',
  'health',
  'waiting',
  'active',
  'completed',
  'failed',
  'workers',
  'throughput',
] as const
export type QueueSort = (typeof QUEUE_SORTS)[number]
export const QUEUE_FILTERS = ['all', 'attention', 'failed', 'paused'] as const
export type QueueFilter = (typeof QUEUE_FILTERS)[number]

export interface ConnectionInfo {
  id: string
  name: string
  prefix: string
  /** host:port of the Redis server, without credentials. */
  host: string
  /** scheme://host:port, without credentials. */
  address: string
  /** The URL with its username and password replaced by dots, for the edit form. */
  masked: string
  /** "env" connections come from environment variables and cannot be removed in the app. */
  source: 'env' | 'saved'
  /** The environment variable an env connection comes from. */
  envVar?: string
  addedBy?: string
  addedAt?: number
  /** How the Queues page groups this connection's queues. Env connections set it with BULLSHIP_…_GROUP_SEP/_GROUP_DEPTH. */
  grouping: GroupingSettings
  state: string
  lastError?: string
}

export interface ConnectionsResponse {
  connections: ConnectionInfo[]
  /** False when BULLSHIP_CONNECTIONS_EDITABLE=false locks connections to the environment. */
  editable: boolean
  /** True when BULLSHIP_SECRET_KEY is set, so saved URLs are encrypted. */
  encrypted: boolean
}

export interface NewConnection {
  name: string
  /** Optional when editing: unchanged keeps the saved URL. */
  url: string
  prefix?: string
  grouping?: GroupingSettings
}

export type HealthTone = 'danger' | 'warning' | 'paused' | 'success'

export interface QueueHealth {
  tone: HealthTone
  label: string
}

export interface QueueSummary {
  name: string
  isPaused: boolean
  counts: JobCounts
  /** Connected workers, or null when the server cannot run CLIENT LIST. */
  workers: number | null
  /** Completed and failed jobs in the last 30 minutes, from BullMQ worker metrics. */
  recent: { completed: number; failed: number } | null
  /** Completed and failed jobs in the last 24 hours, from BullMQ worker metrics. Single-queue view only; null in the queue list. */
  day: { completed: number; failed: number } | null
  health: QueueHealth
  /** Per-minute completed and failed counts for the last 30 minutes, oldest first. Page rows only. */
  spark?: { completed: number[]; failed: number[] }
}

export interface QueueListResponse {
  queues: QueueSummary[]
  total: number
  totals: JobCounts
  page: number
  pageSize: number
  /** True when discovery stopped at the queue cap; the list is partial. */
  truncated: boolean
  generatedAt: number
  /** Connection-wide figures over every queue (not only this page), for the stat strip. */
  /** Queues matching the name search under each filter, for the filter labels. */
  filterCounts: Record<QueueFilter, number>
  /** This connection's grouping rule, and how many named groups it makes over every queue. */
  grouping: GroupingSettings
  groupCount: number
  /** 'groups' when the response holds `groups` instead of a page of `queues`. */
  view: 'groups' | 'flat'
  groups?: QueueGroup[]
  overall: {
    /** Workers summed over queues, or null when CLIENT LIST is refused. */
    workers: number | null
    /** Queues with waiting jobs and no workers. */
    queuesWithoutWorkers: number
    /** Per-minute completed and failed jobs over all queues, last 30 minutes, oldest first; null without metrics. */
    throughput: { completed: number[]; failed: number[] } | null
    attention: number
  }
  /** With ?dismissals=1: the queues dismissed from the Needs attention badge that still hold, by name. */
  dismissed?: Record<string, QueueDismissal>
}

export interface ErrorGroup {
  /** First line of the failed reason with ids, emails and long numbers replaced. */
  signature: string
  count: number
  latestJobId: string
  /** Earliest and latest finish time among the sampled jobs in the group. */
  firstAt?: number
  lastAt?: number
}

/** The Errors tab's time windows. "all" is every failed job still in Redis. */
export const ERROR_WINDOWS = ['1h', '24h', '7d', 'all'] as const
export type ErrorWindow = (typeof ERROR_WINDOWS)[number]
export type MuteMode = '1h' | '24h' | 'worse' | 'forever'

/** Resolve or mute state for one error fingerprint, shared by everyone using the connection. */
export interface ErrorStateEntry {
  state: 'muted' | 'resolved'
  at: number
  by?: string
  mode?: MuteMode
  /** When a timed mute ends. */
  until?: number
  /** Failures per hour over the 24 h before muting, for "until it gets worse". */
  baseline?: number
}

export interface ErrorTabGroup {
  /** The fingerprint: the first line with emails, ids, numbers and "reading '<key>'" swapped out. */
  fp: string
  /** Failures in the window. */
  count: number
  /** First and last failure among the failed jobs read (not only the window). */
  firstAt: number
  lastAt: number
  latest: { id: string; at: number; name: string; attemptsMade: number; maxAttempts: number }
  /** Failures per slot, oldest first (see ErrorTabResponse.slotStart). */
  buckets: number[]
  names: Array<{ name: string; count: number }>
  /** Distinct raw first lines in the window, most common first (at most 100). */
  messages: Array<{ text: string; count: number }>
  /** How many distinct raw messages (counted up to 200). */
  distinct: number
  /** Failures in the last 24 h, for "until it gets worse" mutes. */
  day: number
  status: 'open' | 'muted' | 'resolved'
  isNew: boolean
  spiking: boolean
  regressed?: { resolvedAt: number; by?: string; backAt: number }
  entry?: ErrorStateEntry
}

export interface ErrorTabResponse {
  window: ErrorWindow
  now: number
  slotStart: number
  slotMs: number
  slots: number
  groups: ErrorTabGroup[]
  /** Failed jobs read, newest first; less than the failed count when capped. */
  sampled: number
  failed: number
}

export interface QueueErrorsResponse {
  groups: ErrorGroup[]
  /** How many of the newest failed jobs were read to build the groups. */
  sampled: number
}

export interface WorkerInfo {
  name: string
  addr: string
  age: number
  idle: number
}

/** One worker on the Workers tab: a named worker (every connection with that name), or one unnamed connection. */
export interface WorkerTabRow {
  /** The worker's name option, or "conn <client id>" for an unnamed worker. */
  name: string
  named: boolean
  /** Connection addresses (host:port), one per connection. */
  addrs: string[]
  /** Longest connection age and shortest idle time, in seconds. */
  age: number
  idle: number
  /** Jobs it is running now, oldest first. */
  active: Array<{ id: string; name: string; startedAt: number }>
  /** Runs it finished since `since`, or null when its jobs can't be told apart (several unnamed workers). */
  completed: number | null
  failed: number | null
  /** Strip blocks for the last 30 minutes: slot index, completed, failed, and a few of the jobs. */
  blocks: Array<{
    slot: number
    completed: number
    failed: number
    jobs: Array<{ id: string; name: string; failed: boolean }>
  }>
}

export interface WorkerTabResponse {
  now: number
  /** False when the server refuses CLIENT LIST, so connected workers are unknown. */
  canList: boolean
  workers: WorkerTabRow[]
  /** Start of the hour the counts cover; later than an hour ago when Redis no longer holds older finished jobs. */
  since: number
  stripFrom: number
  slotMs: number
  slots: number
  /** Every run finished since `since`, by any worker, connected or not. */
  processed: number
  /** Runs since `since` that no row counts, by worker name ("" for unnamed workers), most first. */
  uncounted: Array<{ name: string; runs: number }>
  /** Jobs running now that no connected worker can be matched to (several unnamed workers). */
  unmatchedActive: number
  /** Active jobs in the queue (read up to a cap). */
  activeTotal: number
  /** The newest finished job's worker and finish time, for the empty state. */
  last: { name: string; at: number } | null
}

export interface QueueDetail extends QueueSummary {
  workerList: WorkerInfo[]
  schedulerCount: number
  /** Jobs finished in minutes 61 to 65 ago (the spark's last 5 full minutes, an hour earlier), from worker metrics. */
  hourAgo: number | null
  backlog: {
    /** When the job that has waited longest (wait, paused or prioritized) became ready to run: added plus its delay. */
    oldestWaitingAt?: number
    /** Estimated jobs added per minute over the last 5 minutes, from the newest waiting jobs; 0 when none arrived. */
    addedPerMin?: number
    /** When the newest job in the wait list became ready to run. */
    lastAddedAt?: number
    /** When the newest completed or failed job finished. */
    lastFinishedAt?: number
    /** The next job scheduler run. */
    nextScheduledAt?: number
  }
  /** Server time of the read; the spark's last value is the full minute before this one. */
  generatedAt: number
}

export interface JobSummary {
  id: string
  name: string
  state: JobState
  timestamp: number
  processedOn?: number
  finishedOn?: number
  attemptsMade: number
  maxAttempts?: number
  delay: number
  priority: number
  progress?: string
  failedReason?: string
  /** Size of the job's data in bytes; the data itself is only loaded on the detail page. */
  dataBytes: number
  /** The id is in the state's list or set but the job's hash is gone; the other fields are empty. */
  missing?: true
  /** Active, but no worker holds the job's lock: its worker died, and the job stays active until a live worker of the queue checks for stalled jobs. */
  lockExpired?: true
}

/** How far a job filter has got, sent with ?stream=1 after each batch: jobs read, jobs in the tab, matches so far. */
export interface FilterProgress {
  scanned: number
  total: number
  matched: number
}

export interface JobListResponse {
  jobs: JobSummary[]
  /** Jobs matching the tab and filter. */
  total: number
  start: number
  pageSize: number
  /** The order actually applied. */
  sort: { by: JobSort; dir: SortDir } | null
  /** Set when the requested sort could not be applied, saying why. */
  sortNote?: string
  /** With a filter: how many jobs were read, every job in the tab (5,000 per Redis script). */
  scanned?: number
  /** Jobs that arrived in the tab after ?since= and match the filter; absent on tabs without the pill. */
  fresh?: number
  /** Server time of this response, the next ?since=. */
  now: number
}

export interface TextField {
  value: string
  /** Full size in bytes; larger than value.length when the field was truncated. */
  bytes: number
  truncated: boolean
}

export interface JobAttempt {
  n: number
  outcome: 'failed' | 'completed' | 'active' | 'pending'
  /** failedReason; BullMQ keeps it only for the latest failure. */
  reason?: TextField
  /** The stack trace BullMQ stored for this attempt, if it kept one (see stackTraceLimit). */
  trace?: TextField
  /** From the job for the latest attempt; earlier ones from the event stream while it still has them. */
  startedAt?: number
  finishedAt?: number
}

export interface JobDetail {
  id: string
  name: string
  state: JobState | 'unknown'
  timestamp: number
  processedOn?: number
  finishedOn?: number
  attemptsMade: number
  maxAttempts?: number
  /** For example "exponential · 2 s" (the base delay). */
  backoff?: string
  delay: number
  /** When a delayed job runs, from the delayed set; changing the delay moves it, not timestamp + delay. */
  runsAt?: number
  priority: number
  progress?: string
  /** The full size of progress when it was cut. */
  progressBytes?: number
  data: TextField
  opts: TextField
  returnvalue?: TextField
  attempts: JobAttempt[]
  parent?: { queue: string; id: string }
  /** How many child jobs this job has in flows, in any queue, whether or not they have run. */
  children: number
  /**
   * BullMQ's deferred failure (defa): a child with failParentOnFailure failed, so this job fails as
   * soon as a worker takes it. The child, when the text names one.
   */
  deferredFailure?: { text: string; child?: { queue: string; id: string } }
  logCount: number
  /** processedBy: the worker's name option, or its connection name. */
  worker?: string
  /** Active, but no worker holds the job's lock (see JobSummary.lockExpired). */
  lockExpired?: true
  /** Some of the job's data is hidden by Settings › Redaction, so it can't be edited or duplicated here. */
  redacted?: boolean
  /** How many finished jobs the job's removeOnComplete/removeOnFail keep: "1,000", "all", "none". */
  kept?: { completed: string; failed: string }
  /**
   * Set when earlier attempts have no times because the queue's event stream no longer has
   * them: the time of its oldest event, BullMQ's trim length for it (streams.events.maxLen),
   * and whether Bullship stopped reading before it reached the job's start (LIMITS.maxEventScan).
   */
  eventStream?: { since?: number; maxLen?: number; cutShort?: boolean }
  /** The job's trace, only when this server receives spans (BULLSHIP_TRACES_TOKEN). */
  trace?: TraceSummary
}

/** What the job page shows of a job's trace before its Trace tab is opened. */
export interface TraceSummary {
  /** The trace the job was added in, from the context BullMQ saved in its options. */
  traceId?: string
  /** Spans the Trace tab shows: the job's own, the ones above them and the calls made inside them. */
  spans: number
  services: number
  /**
   * Traces left out because a job with the same queue name and id, on another connection, started
   * an attempt at the same moment, so whose spans they are can't be told.
   */
  unsure?: number
  /** The call that failed in the latest attempt, or else its slowest call. */
  culprit?: { id: string; name: string; service: string; duration: number; error: boolean; message?: string }
}

/** One span as the Trace tab shows it. Times are milliseconds since the epoch, with fractions. */
export interface TraceSpan {
  id: string
  /** Missing for a root, or when the parent span never arrived. */
  parent?: string
  /** Depth in the tree as shown, 0 for roots. */
  depth: number
  name: string
  service: string
  /** OpenTelemetry's span kind: 0 unspecified, 1 internal, 2 server, 3 client, 4 producer, 5 consumer. */
  kind: number
  start: number
  duration: number
  error: boolean
  /** The status message, or the recorded exception's message. */
  message?: string
  /** This job's own spans: the one that added it, and one per attempt. */
  job?: 'add' | 'process'
  /** Attribute values as text; hidden ones are REDACTED. */
  attributes: Array<[string, string]>
  events: Array<{ at: number; name: string; attributes: Array<[string, string]> }>
}

export interface JobTraceResponse {
  traceIds: string[]
  /** In tree order: each span follows its parent, siblings by start time. */
  spans: TraceSpan[]
  /** Spans of the same traces left out: other jobs', and any past the 500 shown. */
  hidden: number
  /** Spans these traces refused once they held 2,000, so the job's own spans stayed in. */
  dropped: number
  /** See TraceSummary.unsure. */
  unsure?: number
}

export interface JobLogsResponse {
  logs: string[]
  total: number
  start: number
}

/** One run a scheduler added, from its finished jobs (ids "repeat:<scheduler>:<millis>"). */
export interface SchedulerRun {
  id: string
  failed: boolean
  /** When it finished. */
  at: number
  /** finishedOn - processedOn, when both are known. */
  duration?: number
  /** First line of failedReason, for failed runs. */
  reason?: string
}

export interface SchedulerRow {
  /** The scheduler id given to upsertJobScheduler. */
  id: string
  /** The queue it belongs to; set on the connection-wide Schedulers page. */
  queue?: string
  /** The job name it adds. */
  name: string
  pattern?: string
  every?: number
  offset?: number
  tz?: string
  /** When it runs next (the score in the repeat set); unset once it has ended. */
  next?: number
  /** BullMQ will add no more jobs: it reached its limit or end date, or its next job was removed. */
  ended?: boolean
  /** Jobs added so far. */
  iterationCount?: number
  limit?: number
  startDate?: number
  endDate?: number
  /** The template: the data and options each added job gets. Null when larger than the field cap. */
  data: unknown
  opts: Record<string, unknown>
  /** Run times in the next 24 h, at most 300; `upcomingCount` is the full count. */
  upcoming: number[]
  upcomingCount: number
  /** Newest first, at most 10. */
  runs: SchedulerRun[]
}

export interface SchedulersResponse {
  now: number
  /** Soonest next run first, at most 500 per queue. */
  schedulers: SchedulerRow[]
  /** Schedulers there are, which can be more than `schedulers` lists. */
  total: number
  /** Newest finished jobs read, per state, to find runs. */
  scanned: number
}

/** Who last wrote a limit from Bullship, kept in Bullship's own hash (not BullMQ's meta). */
export interface LimitRecord {
  value: number
  /** Rate limit window in ms, for the rate limit. */
  duration?: number
  by: string
  at: number
}

/** The queue's Settings tab: only what BullMQ keeps in Redis for the queue. */
export interface QueueSettings {
  isPaused: boolean
  counts: Record<JobState, number>
  /** Job schedulers; each keeps its next run as a job that drain leaves alone. */
  schedulers: number
  /** Global concurrency from the meta hash, or null for none. */
  concurrency: number | null
  /** Global rate limit from the meta hash: max jobs per duration ms, or null for none. */
  rate: { max: number; duration: number | null } | null
  /** Jobs started in the current rate limit window, and ms until it resets. */
  rateUsed: number
  rateTtl: number
  /** opts.maxLenEvents from the meta hash, and how many events the stream holds now. */
  maxLenEvents: number | null
  events: number
  /** The BullMQ version that last wrote the meta hash, such as "6.7.10". */
  version: string | null
  /** Redis key prefix of the queue, such as "bull:email.send". */
  keyPrefix: string
  /** What Bullship last wrote; compare with the current values to tell who set them. */
  setFromBullship: { concurrency?: LimitRecord; rate?: LimitRecord }
}

/** Anyone gets `ok`; the rest only someone signed in (or everyone, with sign-in off). */
export interface HealthResponse {
  ok: true
  process?: { rssBytes: number; heapUsedBytes: number; uptimeSeconds: number }
  redisClients?: number
  caches?: Record<string, number>
  /** Metrics history on disk, and each connection's last sampling round. */
  history?: { rows: number; bytes: number; rounds: Record<string, { ms: number; queues: number; at: number }> }
  /** Traces on disk, when this server receives spans. */
  traces?: { traces: number; spans: number; bytes: number; lastReceivedAt?: number }
}

/**
 * Roles, each allowed everything the one before it is: viewers read, operators also act on
 * jobs and queues (retry, promote, remove, pause), admins also manage connections, settings
 * and users.
 */
export const ROLES = ['viewer', 'operator', 'admin'] as const
export type Role = (typeof ROLES)[number]
export const atLeast = (role: Role | undefined, min: Role) => !!role && ROLES.indexOf(role) >= ROLES.indexOf(min)

export interface MeResponse {
  /** False when BULLSHIP_AUTH=false (no sign-in, everyone is admin) or viewer (everyone is a viewer). */
  auth: boolean
  /** True until the first account exists; that account becomes admin. */
  setup: boolean
  /** True when people can reset a forgotten password by email (BULLSHIP_SMTP_URL and BULLSHIP_URL set). */
  reset?: boolean
  /** Sign-in with Google or GitHub, when the instance set up that provider. */
  providers?: Provider[]
  user: { id: string; name: string; email: string; role: Role } | null
}

/** Where people can sign in besides a password. */
export type Provider = 'google' | 'github'

export * from './verdict.ts'
export * from './grouping.ts'
export * from './alerts.ts'
export * from './history.ts'
export * from './json.ts'
import type { GroupingSettings, QueueGroup } from './grouping.ts'
import type { QueueDismissal } from './verdict.ts'

/** One job in a flow, in depth-first order, each parent's children in the order they started. */
export interface FlowNode {
  queue: string
  id: string
  name: string
  state: JobState | 'missing'
  timestamp: number
  processedOn?: number
  finishedOn?: number
  attemptsMade: number
  maxAttempts?: number
  delay: number
  /** First line of failedReason. */
  reason?: string
  depth: number
  /** Index of the parent in the node list; -1 for the root. */
  parent: number
  /** failParentOnFailure and the other failure options the job was added with. */
  failParent: boolean
  /** ignoreDependencyOnFailure, removeDependencyOnFailure or continueParentOnFailure. */
  letsParentGoOn: boolean
  /** BullMQ's deferred failure (defa), such as "child bull:q:7 failed": the job fails when a worker takes it. */
  deferredFailure?: string
  /** Children summed per queue and job name, for a parent with too many to list. */
  groups?: FlowGroup[]
}

/** A failed child read for a fan-out group, without its place in the tree. */
export type FlowChild = Omit<FlowNode, 'depth' | 'parent' | 'groups'>

export interface FlowGroup {
  /** '' for the children not read (LIMITS.flowGroupRead), whose queue isn't known. */
  queue: string
  /** '' when the children have different names, '…' for the children not read. */
  name: string
  count: number
  done: number
  running: number
  failed: number
  start?: number
  end?: number
  /** When the first of the children read started. */
  started?: number
  /** The job's id when the group is one job. */
  id?: string
  /** The first failed child read that its parent still waits for, and the first that failed its parent. */
  waitsOn?: FlowChild
  failedBy?: FlowChild
}

export type FlowStatus = 'running' | 'blocked' | 'failed' | 'completed'

export interface FlowSummary {
  queue: string
  id: string
  name: string
  status: FlowStatus
  timestamp: number
  finishedOn?: number
  children: { total: number; done: number; running: number; failed: number; waiting: number }
  /** The root's own state: a parent whose children are done waits, runs or is delayed before it finishes. */
  rootState: FlowNode['state']
  /** The root's deferred failure (see FlowNode): it fails when a worker takes it, so the flow counts as failed. */
  deferredFailure?: string
  /** Every queue in the flow, the root's first. */
  queues: string[]
  levels: number
  /** Children of the root that have not finished. */
  pending: number
  /** The failed child a blocked parent waits for, or the child whose failParentOnFailure failed the root (or will: a root with a deferred failure counts as failed). */
  culprit?: {
    queue: string
    id: string
    name: string
    attemptsMade: number
    maxAttempts?: number
    finishedOn?: number
    reason?: string
    parent: { queue: string; id: string; name: string }
  }
}

export interface FlowsResponse {
  now: number
  flows: FlowSummary[]
  /** More finished flows than were sent. */
  more: boolean
  counts: Record<FlowStatus, number>
  /** Child jobs of every in-progress flow, whatever the filter. */
  liveChildren: number
  /** The blocked flow whose child failed most recently. */
  latestBlocked?: { name: string; failedAt?: number }
  /** Finished roots in the last 24 h among the newest finished jobs read. */
  failed24h: number
  completed24h: number
  /** Median time from add to done of the completed24h flows. */
  medianMs?: number
  /** Newest finished jobs read per queue and state to find finished flows. */
  scanned: number
  /** Queues not read for flows yet: each read is capped, and the next one goes on where it stopped. */
  unread: number
}

export interface FlowDetail {
  now: number
  flow: FlowSummary
  nodes: FlowNode[]
  truncated: boolean
}

/** What INFO says about a Redis server. Managed hosts can block parts of INFO, so every field is optional. */
export interface RedisFacts {
  version?: string
  mode?: string
  uptimeSeconds?: number
  usedMemory?: number
  /** 0: no maxmemory. */
  maxMemory?: number
  policy?: string
  clients?: number
  opsPerSec?: number
}

export type ConnectionStatus = 'connected' | 'attention' | 'unreachable' | 'checking'
export type ConnectionProblem = 'eviction' | 'version' | 'cluster'

/**
 * What BullMQ itself warns about (redis-connection.js): an eviction policy other than noeviction, and
 * Redis before 6.2. Also Redis Cluster, which Bullship doesn't support yet: it scans and reads only
 * the node in the URL and doesn't follow MOVED, so queues on other nodes are missing.
 */
export function connectionProblems(f: RedisFacts): ConnectionProblem[] {
  const out: ConnectionProblem[] = []
  if (f.mode === 'cluster') out.push('cluster')
  if (f.policy && f.policy !== 'noeviction') out.push('eviction')
  if (f.version) {
    const [major, minor] = f.version.split('.').map(Number)
    if (major < 6 || (major === 6 && minor < 2)) out.push('version')
  }
  return out
}

/** One connection's health: a PING every 10 s and INFO, plus what Bullship found under its prefix. */
export interface ConnectionHealth {
  id: string
  status: ConnectionStatus
  problems: ConnectionProblem[]
  rttMs?: number
  lastError?: string
  /** When a PING last answered. */
  lastSeen?: number
  checkedAt?: number
  facts: RedisFacts
  /** Queues found now, or when it was last reachable. */
  queues?: number
  attention?: number
  /** Null when the server refuses CLIENT LIST. */
  workers?: { total: number; queues: number } | null
}

/** A connection tested before it is saved. */
export interface ConnectionTest {
  ok: boolean
  error?: string
  rttMs?: number
  facts: RedisFacts
  problems: ConnectionProblem[]
  queues: number
  names: string[]
  truncated: boolean
  prefix: string
  testedAt: number
}

/** Settings › General: how this Bullship server is set up, from its environment. */
export interface GeneralSettings {
  version: string
  bullmqVersion: string
  /** The base URL alert links use: BULLSHIP_URL, else the origin of the last signed-in visit. */
  url?: string
  source?: 'env' | 'visit'
  encrypted: boolean
  connectionsEditable: boolean
  dataDir: string
  /** True when BULLSHIP_SMTP_URL is set, so email destinations can send. */
  email: boolean
}

/** What a hidden value reads as, everywhere Bullship sends job data, logs or errors. */
export const REDACTED = '••• hidden'

/**
 * Settings › Redaction: job fields nobody sees in Bullship, admins included. A name without dots
 * (`password`) is that key at any depth; a dotted path (`data.customer.ssn`, `returnvalue.token`,
 * `data.cards.*.number`) is one place, with `*` for any one key or array index. Names match
 * ignoring case and punctuation, so `api_key` also hides `apiKey`.
 */
export interface RedactionSettings {
  /** Hide DEFAULT_REDACTED_FIELDS as well as `fields`. */
  defaults: boolean
  fields: string[]
}

export interface RedactionResponse extends RedactionSettings {
  defaultFields: string[]
}

/** Common secret names, hidden unless an admin turns them off. */
export const DEFAULT_REDACTED_FIELDS = [
  'password',
  'passwd',
  'secret',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'xApiKey',
  'clientSecret',
  'privateKey',
  'authorization',
  'proxyAuthorization',
  'cookie',
  'setCookie',
  'session',
  'sessionId',
  'creditCard',
  'cardNumber',
  'cvv',
  'ssn',
]

/** Settings › Members: when each person was last active, and who created this Bullship. */
export interface MembersActivity {
  lastActive: Record<string, number>
  firstUser?: string
}

/** One write someone made, for Settings › Activity (admins). */
export interface ActivityEntry {
  id: number
  at: number
  /** The person's name or email; "Admin (sign-in off)" with BULLSHIP_AUTH=false. */
  who: string
  /** Their account id and email at the time: a name is self-chosen, these tell people apart. */
  userId?: string
  email?: string
  /** What they did, such as "obliterate queue" or "retry jobs". */
  action: string
  conn?: string
  queue?: string
  /** More about it: job ids, how many jobs, a limit's value. */
  detail?: string
}

export interface ActivityResponse {
  entries: ActivityEntry[]
  /** More, older entries: ask again with ?before=<last id>. */
  more: boolean
}

/**
 * Roles an API token can have. Admin work (connections, destinations, people, settings) stays with
 * a person signed in, so a leaked token can never change who has access or where alerts go.
 */
export const TOKEN_ROLES = ['viewer', 'operator'] as const
export type TokenRole = (typeof TOKEN_ROLES)[number]
/** How long a new token works, in days; null never expires. */
export const TOKEN_EXPIRY_DAYS = [30, 90, 365, null] as const

/** An API token, without its secret, which is shown once when it is made. */
export interface ApiTokenInfo {
  id: string
  name: string
  role: TokenRole
  /** The person it acts for; null for a service token, which belongs to this Bullship. */
  owner: { id: string; name: string } | null
  createdBy: string
  createdAt: number
  expiresAt: number | null
  lastUsedAt: number | null
  /** The first characters of the token, such as "bsk_4fQm", to tell tokens apart. */
  start: string
  /** May delete: remove jobs, clean, drain or obliterate queues, remove schedulers and alerts, over the API and MCP. */
  canDelete: boolean
}

export interface ApiTokensResponse {
  /** False with BULLSHIP_AUTH=false: no tokens, and the API and MCP need none. */
  enabled: boolean
  /** Yours; an admin gets everyone's. */
  tokens: ApiTokenInfo[]
}

export interface NewApiToken {
  name: string
  role: TokenRole
  /** One of TOKEN_EXPIRY_DAYS. */
  days: number | null
  /** Admins only: a token that belongs to this Bullship instead of to you. */
  service?: boolean
  /** Operator tokens only: may delete (see ApiTokenInfo.canDelete). Off when left out. */
  canDelete?: boolean
}

export interface CreatedApiToken {
  /** The secret, `bsk_…`. Bullship keeps only its hash. */
  token: string
  info: ApiTokenInfo
}

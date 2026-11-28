// Metrics history: what Bullship's server samples from each queue every 15 seconds and keeps in its
// own SQLite file (history.db in the data directory), so charts reach back further than BullMQ's own
// per-minute buffer without writing anything to the Redis being watched.

/** The ranges a history chart can show, each read at its own step. */
export const HISTORY_RANGES = {
  '1h': { ms: 3_600_000, stepMs: 60_000, label: '1 h' },
  '24h': { ms: 24 * 3_600_000, stepMs: 15 * 60_000, label: '24 h' },
  '7d': { ms: 7 * 24 * 3_600_000, stepMs: 3_600_000, label: '7 d' },
  '30d': { ms: 30 * 24 * 3_600_000, stepMs: 6 * 3_600_000, label: '30 d' },
  '90d': { ms: 90 * 24 * 3_600_000, stepMs: 24 * 3_600_000, label: '90 d' },
} as const
export type HistoryRange = keyof typeof HISTORY_RANGES
export const HISTORY_RANGE_IDS = Object.keys(HISTORY_RANGES) as HistoryRange[]

/** Percentiles of a duration in ms, from the jobs sampled in a step or range. */
export interface Percentiles {
  p50: number
  p95: number
  p99: number
  /** The longest one sampled. */
  max: number
  /** Jobs sampled. */
  n: number
}

/**
 * One queue's history over a range, oldest step first. Series are arrays of one value per step,
 * null where Bullship has no reading (it wasn't running, or nothing happened).
 */
export interface QueueHistory {
  range: HistoryRange
  /** The ranges this server keeps (BULLSHIP_HISTORY_DAYS). */
  ranges: HistoryRange[]
  /** Start of the first step and the step length, in ms. The last step ends at the last full minute. */
  start: number
  stepMs: number
  end: number
  /** Jobs finished per minute, averaged over each step. */
  completedPerMin: Array<number | null>
  failedPerMin: Array<number | null>
  /** Time from ready (added, or the end of its delay) to a worker starting it, first attempts only. */
  wait: Array<Percentiles | null>
  /** Time a worker spent on the job's last attempt, from start to finish. */
  run: Array<Percentiles | null>
  /** The most jobs waiting at any reading in each step, and the age in ms of the oldest one. */
  waiting: Array<number | null>
  oldestMs: Array<number | null>
  /** The whole range at once. */
  summary: {
    completed: number
    failed: number
    wait: Percentiles | null
    run: Percentiles | null
    waitingMax: number | null
    oldestMaxMs: number | null
  }
  /** The same range just before this one, for "p95 up 40% on the previous 24 h". */
  previous: { wait: Percentiles | null; run: Percentiles | null; completed: number; failed: number }
  /** The first reading Bullship has for this queue, or undefined when it has none yet. */
  since?: number
  /**
   * False when a step counted only the jobs Redis still kept: with removeOnComplete or
   * removeOnFail lower than a minute's throughput, and BullMQ metrics off, counts read low.
   */
  exactCounts: boolean
}

/** Columns the Metrics page sorts by. failed sorts by failure rate, change by the run p95 change. */
export const HISTORY_SORTS = ['queue', 'completed', 'failed', 'wait', 'run', 'change', 'oldest'] as const
export type HistorySort = (typeof HISTORY_SORTS)[number]

/** One queue's line on the Metrics page. */
export interface HistoryQueueRow {
  queue: string
  completed: number
  failed: number
  wait: Percentiles | null
  run: Percentiles | null
  /** Run p95 against the range before, as a fraction (0.4 is 40% slower); null with too few jobs to say. */
  runChange: number | null
  oldestMaxMs: number | null
  /** Run p95 per step, for the row's trend. */
  runP95: Array<number | null>
}

/** Every queue on a connection over a range: the Metrics page. */
export interface ConnectionHistory {
  range: HistoryRange
  ranges: HistoryRange[]
  start: number
  stepMs: number
  end: number
  /** Every queue together, per minute averaged over each step; null where Bullship wasn't reading. */
  completedPerMin: Array<number | null>
  failedPerMin: Array<number | null>
  completed: number
  failed: number
  /** This page of queues, sorted; total counts every queue that matches. */
  queues: HistoryQueueRow[]
  total: number
  page: number
  pageSize: number
  since?: number
}

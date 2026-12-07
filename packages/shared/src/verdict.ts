// One word for a queue's state, shared by the server (attention counts, health sort, filters)
// and the UI (the home Status column, the attention bar and the queue page), so they agree.
import type { QueueFilter, QueueSort, QueueSummary, SortDir } from './index.ts'

export type VerdictWord = 'Paused' | 'Stalled' | 'Failing' | 'Degraded' | 'Idle' | 'Healthy'

export interface QueueVerdict {
  word: VerdictWord
  tone?: 'danger' | 'warning' | 'success' | 'paused'
  /** Sort rank, worst first: failing or stalled, degraded, healthy, idle, paused. */
  rank: number
  /** Failing, stalled or degraded; paused queues never count. */
  attention: boolean
}

const V: Record<VerdictWord, Omit<QueueVerdict, 'word'>> = {
  Stalled: { tone: 'danger', rank: 0, attention: true },
  Failing: { tone: 'danger', rank: 0, attention: true },
  Degraded: { tone: 'warning', rank: 1, attention: true },
  Healthy: { tone: 'success', rank: 2, attention: false },
  Idle: { rank: 3, attention: false },
  Paused: { tone: 'paused', rank: 4, attention: false },
}
// One frozen verdict per word: verdictOf runs for every queue on every sort and count.
const VERDICTS = Object.fromEntries(
  Object.entries(V).map(([word, v]) => [word, Object.freeze({ word: word as VerdictWord, ...v })])
) as Record<VerdictWord, QueueVerdict>
const of = (word: VerdictWord): QueueVerdict => VERDICTS[word]

/**
 * Checked in order: paused; stalled (jobs waiting and no workers, when CLIENT LIST works);
 * failing (the failure-spike rule from healthOf); degraded (any failures in 30 min); idle
 * (nothing finished, waiting or active); healthy. Without worker metrics, failed jobs kept in
 * Redis count as degraded, as healthOf does.
 */
export function verdictOf(
  q: Pick<QueueSummary, 'isPaused' | 'counts' | 'workers' | 'recent' | 'health'>
): QueueVerdict {
  const waiting = q.counts.waiting + q.counts.prioritized
  if (q.isPaused) return of('Paused')
  if (q.workers === 0 && waiting > 0) return of('Stalled')
  const failed = q.recent?.failed ?? 0
  if (q.recent && q.health.tone === 'danger' && failed > 0) return of('Failing')
  if (failed > 0) return of('Degraded')
  const finished = q.recent ? q.recent.completed + failed : 0
  if (finished === 0 && waiting === 0 && q.counts.active === 0) return of('Idle')
  if (!q.recent && q.health.tone === 'warning') return of('Degraded')
  return of('Healthy')
}

/** What each queue filter keeps. The server filters with it, and so does the home page when it holds every queue. */
export const QUEUE_FILTER_MATCH: Record<Exclude<QueueFilter, 'all'>, (q: QueueSummary) => boolean> = {
  attention: (q) => verdictOf(q).attention,
  failed: (q) => q.counts.failed > 0,
  paused: (q) => q.isPaused,
}

/**
 * A queue taken out of the Needs attention badge, shared by everyone using the connection. The
 * queue's status column and the table's Needs attention filter still show it.
 */
export interface QueueDismissal {
  /** The queue's status when it was dismissed. */
  word: VerdictWord
  at: number
  by?: string
}

/**
 * A dismissal holds while the queue keeps the problem it had, or a milder one (Failing easing to
 * Degraded). It ends when the queue recovers, gets worse (Degraded to Failing), or has a
 * different problem (Failing to Stalled), so the next problem shows again.
 */
export function stillDismissed(d: QueueDismissal, v: QueueVerdict): boolean {
  return v.attention && (v.word === d.word || v.rank > of(d.word).rank)
}

const QUEUE_SORT_VALUE: Record<QueueSort, (q: QueueSummary) => number | string | null> = {
  name: (q) => q.name,
  health: (q) => verdictOf(q).rank,
  waiting: (q) => q.counts.waiting + q.counts.prioritized,
  active: (q) => q.counts.active,
  completed: (q) => q.counts.completed,
  failed: (q) => q.counts.failed,
  workers: (q) => q.workers,
  throughput: (q) => throughputOf(q),
}

/** Minutes the Throughput column averages over: the last full ones, as the queue page's Throughput. */
export const THROUGHPUT_MINUTES = 5

/**
 * Jobs finished (completed and failed) per minute over the last THROUGHPUT_MINUTES full minutes,
 * from the per-minute series every queue list row already carries; null without worker metrics.
 */
export function throughputOf(q: Pick<QueueSummary, 'spark'>): number | null {
  if (!q.spark) return null
  const { completed, failed } = q.spark
  let total = 0
  for (let i = Math.max(0, completed.length - THROUGHPUT_MINUTES); i < completed.length; i++)
    total += completed[i] + failed[i]
  return total / THROUGHPUT_MINUTES
}

/**
 * Sorts queues by one column. Unknown values (no worker metrics, CLIENT LIST refused) go last
 * in both directions. Ties under health fall back to most failures, then most waiting; all
 * other ties to the name.
 */
export function sortQueues(queues: QueueSummary[], sort: QueueSort, dir: SortDir): QueueSummary[] {
  const value = QUEUE_SORT_VALUE[sort]
  const sign = dir === 'desc' ? -1 : 1
  // Each queue's value once, not once per comparison: a health sort of 3,000 queues would
  // otherwise work out about 70,000 verdicts.
  const rows = queues.map((q) => ({ q, v: value(q) }))
  rows.sort(({ q: a, v: x }, { q: b, v: y }) => {
    if (x === null || y === null) {
      if (x !== y) return x === null ? 1 : -1
    } else if (x !== y) {
      return sign * (typeof x === 'string' ? collator.compare(x, String(y)) : x - (y as number))
    }
    if (sort === 'health') {
      const tie =
        (b.recent?.failed ?? b.counts.failed) - (a.recent?.failed ?? a.counts.failed) ||
        b.counts.waiting - a.counts.waiting
      if (tie) return tie
    }
    return collator.compare(a.name, b.name)
  })
  return rows.map((r) => r.q)
}

// What localeCompare uses, made once (localeCompare looks it up on every call) and on first use,
// so loading the module doesn't load locale data.
let shared: Intl.Collator | undefined
const collator = { compare: (a: string, b: string) => (shared ??= new Intl.Collator()).compare(a, b) }

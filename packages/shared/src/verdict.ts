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
const of = (word: VerdictWord): QueueVerdict => ({ word, ...V[word] })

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

const QUEUE_SORT_VALUE: Record<QueueSort, (q: QueueSummary) => number | string | null> = {
  name: (q) => q.name,
  health: (q) => verdictOf(q).rank,
  waiting: (q) => q.counts.waiting + q.counts.prioritized,
  active: (q) => q.counts.active,
  completed: (q) => q.counts.completed,
  failed: (q) => q.counts.failed,
  workers: (q) => q.workers,
  throughput: (q) => (q.recent ? q.recent.completed + q.recent.failed : null),
}

/**
 * Sorts queues by one column. Unknown values (no worker metrics, CLIENT LIST refused) go last
 * in both directions. Ties under health fall back to most failures, then most waiting; all
 * other ties to the name.
 */
export function sortQueues(queues: QueueSummary[], sort: QueueSort, dir: SortDir): QueueSummary[] {
  const value = QUEUE_SORT_VALUE[sort]
  const sign = dir === 'desc' ? -1 : 1
  return [...queues].sort((a, b) => {
    const x = value(a)
    const y = value(b)
    if (x === null || y === null) {
      if (x !== y) return x === null ? 1 : -1
    } else if (x !== y) {
      return sign * (typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number))
    }
    if (sort === 'health') {
      const tie =
        (b.recent?.failed ?? b.counts.failed) - (a.recent?.failed ?? a.counts.failed) ||
        b.counts.waiting - a.counts.waiting
      if (tie) return tie
    }
    return a.name.localeCompare(b.name)
  })
}

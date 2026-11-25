// One word for a queue's state, shared by the server (attention counts, health sort, filters)
// and the UI (the home Status column, the attention bar and the queue page), so they agree.
import type { QueueFilter, QueueSummary } from './index.ts'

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

// Recommendations: findings Bullship works out from what it already reads (history.db, queue
// settings, failed jobs, schedulers and Redis INFO), each with its evidence, a suggested change and
// where to make it. Bullship applies none of them.

/** The checks, in the order the empty state lists them. */
export const RECOMMENDATION_RULES = {
  concurrency: 'Worker concurrency',
  'global-limit': 'Global limits',
  throttled: 'Rate-limit and timeout errors',
  'retry-futile': 'Errors retries never fix',
  retention: 'Memory held by finished jobs',
  stalls: 'Stalled jobs',
  'scheduler-bunching': 'Schedulers on the same minute',
  eviction: 'Redis eviction policy',
} as const
export type RecommendationRule = keyof typeof RECOMMENDATION_RULES

/** Where a number on a recommendation comes from: a tab of the queue's page, the Connections page, or a jobs list. */
export interface EvidenceLink {
  view: 'history' | 'errors' | 'workers' | 'schedulers' | 'settings' | 'jobs' | 'connections'
  /** The queue page's search params for that view, such as { tab: 'failed', err: '…' }. */
  params?: Record<string, string>
}

export interface Evidence {
  /** The number as shown, such as "41 s" or "70%". */
  value: string
  /** A smaller unit or comparison after it, such as "of 60 min". */
  unit?: string
  /** What it measures, such as "wait p95, last 30 min". */
  label: string
  link?: EvidenceLink
}

export interface Recommendation {
  /** Stable for the same finding on the same queue, so dismissing it sticks. */
  id: string
  rule: RecommendationRule
  /** Null for a finding about the whole connection, such as its eviction policy. */
  queue: string | null
  /** The finding, one line. */
  title: string
  /** The numbers behind it, at most three. */
  evidence: Evidence[]
  /** The suggested change in words, and where to make it. */
  change: string
  where: 'code' | 'settings' | 'redis'
  /** A snippet naming the option; empty lines are fine. Settings stored in Redis link to the Settings tab instead. */
  snippet?: string
  effect: string
  /** What the finding rests on, what Bullship can't see, and the risk of the change. */
  basis: string
  /** When Bullship first found it (since this server started, or since it was last absent). */
  since: number
  /** Set when someone dismissed or snoozed it. */
  state?: RecommendationState
}

export interface RecommendationState {
  state: 'dismissed' | 'snoozed'
  /** When a snooze ends. */
  until?: number
  by: string
  at: number
}

export const SNOOZE_DAYS = [1, 7, 30] as const

export interface RecommendationsResponse {
  /** When the checks last ran; they run again when 5 minutes old and someone asks. */
  checkedAt: number
  /** Queues the checks looked at. */
  queues: number
  /** Open findings first, then snoozed, then dismissed; ?queue= narrows to one queue and the connection's own. */
  recommendations: Recommendation[]
  /** Each check: ran, or waiting for history (with when it can run), or off (history is off). */
  rules: Array<{ rule: RecommendationRule; status: 'ran' | 'waiting' | 'off'; readyAt?: number }>
  /** The first minute of history Bullship has for this connection, if any. */
  historySince?: number
}

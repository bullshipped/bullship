// Queue grouping: the Queues page groups queues by the start of their name. The same code runs
// on the server (the grouped table) and in the browser (the Settings preview and small fleets),
// so the preview always matches the table. In BullMQ "prefix" means the Redis key prefix, so
// none of this is called a prefix.
import type { JobCounts, QueueSummary } from './index.ts'
import { throughputOf, verdictOf, type VerdictWord } from './verdict.ts'

export const GROUP_SEPS = ['.', ':', '-', '_', '/'] as const
export type GroupSep = (typeof GROUP_SEPS)[number]
/** Each separator's name, for labels where the character alone reads as punctuation. */
export const GROUP_SEP_NAME: Record<GroupSep, string> = {
  '.': 'Dot',
  ':': 'Colon',
  '-': 'Hyphen',
  _: 'Underscore',
  '/': 'Slash',
}

export interface GroupingSettings {
  on: boolean
  sep: GroupSep
  depth: 1 | 2
  /** Set when nothing is saved for the connection, so `sep` was detected from its queue names. */
  auto?: boolean
}

export const DEFAULT_GROUPING: GroupingSettings = { on: true, sep: '.', depth: 1 }

/** Validates grouping settings from a request body or saved file; throws an Error saying what is wrong. */
export function parseGrouping(input: unknown): GroupingSettings {
  const o = (input ?? {}) as Record<string, unknown>
  if (typeof o.on !== 'boolean') throw new Error('grouping.on must be true or false')
  if (!(GROUP_SEPS as readonly unknown[]).includes(o.sep))
    throw new Error(`grouping.sep must be one of ${GROUP_SEPS.join(' ')}`)
  if (o.depth !== 1 && o.depth !== 2) throw new Error('grouping.depth must be 1 or 2')
  return { on: o.on, sep: o.sep as GroupSep, depth: o.depth }
}

/** The URL and sessionStorage token for the Other group, which has no key of its own. */
export const OTHER_GROUP = '~other'

/** The group a name belongs to, before groups of one move to Other: its first `depth` parts, or null. */
export function groupKey(name: string, g: Pick<GroupingSettings, 'sep' | 'depth'>): string | null {
  const parts = name.split(g.sep)
  return parts.length > g.depth ? parts.slice(0, g.depth).join(g.sep) : null
}

/**
 * The separator the queue names use: the one that puts the most queues into groups of two or
 * more, with at least two such groups. Ties and fleets with no convention fall back to the
 * order of GROUP_SEPS, so "." wins.
 */
export function detectSep(names: readonly string[], depth: 1 | 2 = 1): GroupSep {
  let best: GroupSep = GROUP_SEPS[0]
  let bestGrouped = 0
  for (const sep of GROUP_SEPS) {
    const { sizes } = assignGroups(names, { on: true, sep, depth })
    const grouped = [...sizes.values()].reduce((n, c) => n + c, 0)
    if (sizes.size >= 2 && grouped > bestGrouped) [best, bestGrouped] = [sep, grouped]
  }
  return best
}

/**
 * Assigns every name to a group. Names with no key, and groups that would hold only one queue,
 * go to Other (key null). Returns the group of each name and the named groups' sizes.
 */
export function assignGroups(
  names: readonly string[],
  g: GroupingSettings
): { of: Map<string, string | null>; sizes: Map<string, number> } {
  const counted = new Map<string, number>()
  const keys = names.map((n) => groupKey(n, g))
  for (const k of keys) if (k !== null) counted.set(k, (counted.get(k) ?? 0) + 1)
  const of = new Map<string, string | null>()
  const sizes = new Map<string, number>()
  names.forEach((n, i) => {
    const k = keys[i]
    const named = k !== null && counted.get(k)! > 1 ? k : null
    of.set(n, named)
    if (named !== null) sizes.set(named, (sizes.get(named) ?? 0) + 1)
  })
  return { of, sizes }
}

export interface QueueGroup {
  /** The group's name, or null for Other. */
  key: string | null
  /** Queues in the group that match the current filter and search. */
  count: number
  /** Throughput sums the queues' throughputOf; null when none of them has worker metrics. */
  sums: {
    waiting: number
    active: number
    completed: number
    failed: number
    workers: number | null
    throughput: number | null
  }
  /** The worst verdict in the group, for its dot and the attention text color. */
  worst: VerdictWord
  /** Queues in the group that are failing, stalled or degraded. */
  attention: number
  /** Paused queues in the group, so a closed group still shows them. */
  paused: number
  open: boolean
  /** The rows to show: every queue when open, none when closed. */
  rows: QueueSummary[]
}

const waitingOf = (c: JobCounts) => c.waiting + c.prioritized

/**
 * Groups `rows` (already filtered and sorted) using groups assigned over every name in the
 * fleet, so filtering never moves a queue into a different group. Groups sort worst first, then
 * by name, with Other last. A group with problem queues starts open; `flipped` holds the groups
 * whose open state the user toggled.
 */
export function groupQueues(
  fleet: readonly string[],
  rows: readonly QueueSummary[],
  g: GroupingSettings,
  flipped: ReadonlySet<string> = new Set()
): QueueGroup[] {
  const { of } = assignGroups(fleet, g)
  const members = new Map<string | null, QueueSummary[]>()
  for (const q of rows) {
    const k = of.has(q.name) ? of.get(q.name)! : null
    if (!members.has(k)) members.set(k, [])
    members.get(k)!.push(q)
  }
  const groups: Array<QueueGroup & { rank: number }> = []
  for (const [key, qs] of members) {
    const token = key ?? OTHER_GROUP
    const verdicts = qs.map((q) => verdictOf(q))
    const worstIndex = verdicts.reduce((w, v, i) => (v.rank < verdicts[w].rank ? i : w), 0)
    const problems = qs.filter((_, i) => verdicts[i].attention)
    const open = problems.length > 0 !== flipped.has(token)
    const sums = {
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      workers: 0 as number | null,
      throughput: null as number | null,
    }
    for (const q of qs) {
      sums.waiting += waitingOf(q.counts)
      sums.active += q.counts.active
      sums.completed += q.counts.completed
      sums.failed += q.counts.failed
      sums.workers = q.workers === null || sums.workers === null ? null : sums.workers + q.workers
      const tp = throughputOf(q)
      if (tp !== null) sums.throughput = (sums.throughput ?? 0) + tp
    }
    groups.push({
      key,
      count: qs.length,
      sums,
      worst: verdicts[worstIndex].word,
      rank: verdicts[worstIndex].rank,
      attention: problems.length,
      paused: qs.filter((q) => q.isPaused).length,
      open,
      rows: open ? qs : [],
    })
  }
  groups.sort((a, b) => (a.key === null ? 1 : b.key === null ? -1 : a.rank - b.rank || a.key.localeCompare(b.key)))
  return groups.map(({ rank: _rank, ...rest }) => rest)
}

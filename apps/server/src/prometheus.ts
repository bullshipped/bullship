// /api/metrics: every queue on every connection in Prometheus's text format, from the same cached
// reads the queue list makes. Job counts keep BullMQ's own metric names (exportPrometheusMetrics),
// with a `connection` label, so dashboards built on BullMQ's export keep working.
import { JOB_STATES } from '@bullship/shared'
import type { QueueService, ScrapedConnection } from './queues.ts'

/** A connection that answers slower than this reads as down, so one hung Redis can't time out the whole scrape. */
const CONNECTION_TIMEOUT_MS = 5_000

const FAMILIES = {
  bullmq_job_count: ['gauge', 'Number of jobs in the queue by state'],
  bullmq_job_completed_total: ['counter', 'Jobs completed, from BullMQ worker metrics'],
  bullmq_job_failed_total: ['counter', 'Jobs failed, from BullMQ worker metrics'],
  bullship_queue_paused: ['gauge', '1 when the queue is paused'],
  bullship_queue_workers: ['gauge', 'Workers connected to the queue (absent when Redis refuses CLIENT LIST)'],
  bullship_queue_oldest_waiting_seconds: [
    'gauge',
    'How long the job that has waited longest (wait, paused or prioritized) has been ready to run, 0 when none waits',
  ],
  bullship_connection_up: ['gauge', '1 when Bullship could read the connection on this scrape'],
  bullship_connection_queues: ['gauge', 'Queues found on the connection'],
  bullship_connection_scrape_seconds: ['gauge', 'Time Bullship took to read the connection'],
} as const
type Family = keyof typeof FAMILIES

export async function prometheusText(service: QueueService, connectionIds: string[]): Promise<string> {
  const samples = new Map<Family, string[]>(Object.keys(FAMILIES).map((f) => [f as Family, []]))
  const add = (family: Family, labels: Record<string, string>, value: number) =>
    samples.get(family)!.push(
      `${family}{${Object.entries(labels)
        .map(([k, v]) => `${k}="${escape(v)}"`)
        .join(',')}} ${value}`
    )

  const results = await Promise.all(connectionIds.map((id) => read(service, id)))
  const now = Date.now()
  connectionIds.forEach((connection, i) => {
    const { scraped, seconds } = results[i]
    add('bullship_connection_up', { connection }, scraped ? 1 : 0)
    add('bullship_connection_scrape_seconds', { connection }, seconds)
    if (!scraped) return
    add('bullship_connection_queues', { connection }, scraped.queues.length)
    for (const q of scraped.queues) {
      const labels = { connection, queue: q.name }
      for (const state of JOB_STATES) add('bullmq_job_count', { ...labels, state }, q.counts[state])
      if (q.completedTotal !== null) add('bullmq_job_completed_total', labels, q.completedTotal)
      if (q.failedTotal !== null) add('bullmq_job_failed_total', labels, q.failedTotal)
      add('bullship_queue_paused', labels, q.isPaused ? 1 : 0)
      if (q.workers !== null) add('bullship_queue_workers', labels, q.workers)
      const age = q.oldestReadyAt ? Math.max(0, (now - q.oldestReadyAt) / 1000) : 0
      add('bullship_queue_oldest_waiting_seconds', labels, age)
    }
  })

  let text = ''
  for (const [family, lines] of samples) {
    if (!lines.length) continue
    const [type, help] = FAMILIES[family]
    text += `# HELP ${family} ${help}\n# TYPE ${family} ${type}\n${lines.join('\n')}\n`
  }
  return text
}

async function read(service: QueueService, id: string): Promise<{ scraped?: ScrapedConnection; seconds: number }> {
  const t0 = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const scraped = await Promise.race([
      service.scrape(id),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), CONNECTION_TIMEOUT_MS)
      }),
    ])
    return { scraped, seconds: (performance.now() - t0) / 1000 }
  } catch {
    return { seconds: (performance.now() - t0) / 1000 }
  } finally {
    clearTimeout(timer)
  }
}

/** Label values escape backslash, double quote and line feed. */
const escape = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')

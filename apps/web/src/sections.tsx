// Not designed yet: schedulers and workers, kept plain and token-driven.
import type { SchedulerInfo } from '@bullship/shared'
import { formatAgo, formatTime, usePolled } from './api.ts'

export function SchedulersSection({ path }: { path: string }) {
  const { data } = usePolled<SchedulerInfo[]>(path, 30_000)
  if (!data?.length) return null
  return (
    <section className="section">
      <h2>Job schedulers</h2>
      <table className="table">
        <thead>
          <tr>
            <th>Key</th>
            <th>Job name</th>
            <th>Repeat</th>
            <th>Next run</th>
            <th className="num">Runs</th>
          </tr>
        </thead>
        <tbody>
          {data.map((s) => (
            <tr key={s.key}>
              <td>{s.key}</td>
              <td>{s.name}</td>
              <td>
                <code>{s.pattern ?? (s.every ? `every ${s.every} ms` : '—')}</code>
                {s.tz ? ` (${s.tz})` : ''}
              </td>
              <td title={formatTime(s.next)}>{formatAgo(s.next)}</td>
              <td className="num">{s.iterationCount ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

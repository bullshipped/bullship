// Not designed yet: schedulers and workers, kept plain and token-driven.
import type { SchedulerInfo, WorkerInfo } from '../../src/shared/types.ts'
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

export function WorkersSection({ workers }: { workers: WorkerInfo[] }) {
  return (
    <section className="section">
      <h2>Workers</h2>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Address</th>
            <th className="num">Connected (s)</th>
            <th className="num">Idle (s)</th>
          </tr>
        </thead>
        <tbody>
          {workers.map((w, i) => (
            <tr key={`${w.addr}-${i}`}>
              <td>{w.name || <span className="caption">unnamed</span>}</td>
              <td>{w.addr}</td>
              <td className="num">{w.age}</td>
              <td className="num">{w.idle}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

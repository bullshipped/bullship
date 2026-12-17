// What keeps the server busy. Work that can take the event loop for a while notes its time here
// (requests by route, trace uploads, history readings), and once a minute, when the event loop
// fell behind or BULLSHIP_LOG=load asks for it, one line says how late the loop ran, how much CPU
// and memory the process used, and which work took the most time.
import { monitorEventLoopDelay } from 'node:perf_hooks'

const work = new Map<string, { n: number; ms: number; items: number }>()

/** Adds one piece of work under `name`: how long it took, and how many items it handled, such as spans. */
export function noteWork(name: string, ms: number, items = 0) {
  const w = work.get(name)
  if (w) {
    w.n++
    w.ms += ms
    w.items += items
  } else work.set(name, { n: 1, ms, items })
}

/** A minute's p99 event loop delay at or over this logs the minute without BULLSHIP_LOG=load. */
const SLOW_MS = 1_000
const MINUTE = 60_000
/** Kinds of work named in a line, the ones that took longest. */
const TOP = 6

/** Starts the minute's line; `extra` adds figures such as the size of traces.db. */
export function startLoadLog(opts: { always: boolean; extra?: () => string }) {
  const delay = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  let cpu = process.cpuUsage()
  let at = performance.now()
  const timer = setInterval(() => {
    const used = process.cpuUsage(cpu)
    const now = performance.now()
    const p99 = delay.percentile(99) / 1e6
    if (opts.always || p99 >= SLOW_MS)
      console.log(line(delay, p99, (used.user + used.system) / 1000 / (now - at), opts.extra))
    delay.reset()
    work.clear()
    cpu = process.cpuUsage()
    at = now
  }, MINUTE)
  timer.unref()
  return () => {
    clearInterval(timer)
    delay.disable()
  }
}

function line(delay: ReturnType<typeof monitorEventLoopDelay>, p99: number, cpuShare: number, extra?: () => string) {
  const ms = (n: number) => (n >= 1_000 ? `${(n / 1_000).toFixed(1)} s` : `${Math.round(n)} ms`)
  const { rss, heapUsed } = process.memoryUsage()
  const mb = (n: number) => `${Math.round(n / 1_048_576)} MB`
  const top = [...work]
    .sort((a, b) => b[1].ms - a[1].ms)
    .slice(0, TOP)
    .map(([name, w]) => `${name} ${w.n}× ${ms(w.ms)}${w.items ? ` (${w.items} items)` : ''}`)
  return [
    `Load in the last minute: event loop delay p50 ${ms(delay.percentile(50) / 1e6)}, p99 ${ms(p99)}, max ${ms(delay.max / 1e6)}`,
    `CPU ${Math.round(cpuShare * 100)}% of a core`,
    `memory ${mb(rss)} (heap ${mb(heapUsed)})`,
    ...(extra ? [extra()].filter(Boolean) : []),
    `busiest: ${top.length ? top.join(', ') : 'nothing noted'}`,
  ].join('; ')
}

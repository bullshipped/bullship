// The Jobs tab's filters. Every filter lives in the URL so a pasted link shows the same view:
//   ?fname=a,b  ?ftf=added|started|finished&ffrom=13:00&fto=14:10  ?fpmin=&fpmax=
//   ?fatt=retried|exhausted  ?fdmin=1000  ?fdata=text  ?err=<error signature>
// Times are 24-hour clock times today (a time later than now means yesterday). BullMQ can't
// index these fields, so the server reads at most the tab's newest 5,000 jobs to match them.
import { wall } from './prefs.ts'

export type FilterField = 'name' | 'time' | 'priority' | 'attempts' | 'duration' | 'error' | 'data'
export type TimeField = 'added' | 'started' | 'finished'

export interface JobFilters {
  names: string[]
  tf: TimeField
  from: string
  to: string
  pmin: string
  pmax: string
  att: '' | 'retried' | 'exhausted'
  dmin: string
  data: string
  err: string
}

const enc = encodeURIComponent

export function readFilters(params: URLSearchParams): JobFilters {
  const tf = params.get('ftf')
  const att = params.get('fatt')
  return {
    names: (params.get('fname') ?? '').split(',').filter(Boolean).map(decodeURIComponent),
    tf: tf === 'started' || tf === 'finished' ? tf : 'added',
    from: params.get('ffrom') ?? '',
    to: params.get('fto') ?? '',
    pmin: params.get('fpmin') ?? '',
    pmax: params.get('fpmax') ?? '',
    att: att === 'retried' || att === 'exhausted' ? att : '',
    dmin: params.get('fdmin') ?? '',
    data: params.get('fdata') ?? '',
    err: params.get('err') ?? '',
  }
}

/** URL changes that set one field's filter (undefined values remove the parameter). */
export function filterParams(field: FilterField, f: JobFilters): Record<string, string | undefined> {
  switch (field) {
    case 'name':
      return { fname: f.names.length ? f.names.map(enc).join(',') : undefined }
    case 'time':
      return {
        ftf: f.from || f.to ? (f.tf === 'added' ? undefined : f.tf) : undefined,
        ffrom: f.from || undefined,
        fto: f.to || undefined,
      }
    case 'priority':
      return { fpmin: f.pmin || undefined, fpmax: f.pmax || undefined }
    case 'attempts':
      return { fatt: f.att || undefined }
    case 'duration':
      return { fdmin: f.dmin || undefined }
    case 'error':
      return { err: f.err || undefined }
    case 'data':
      return { fdata: f.data || undefined }
  }
}

export const clearAll = (): Record<string, undefined> =>
  Object.fromEntries(
    ['fname', 'ftf', 'ffrom', 'fto', 'fpmin', 'fpmax', 'fatt', 'fdmin', 'fdata', 'err'].map((k) => [k, undefined])
  )

export function isSet(field: FilterField, f: JobFilters): boolean {
  switch (field) {
    case 'name':
      return f.names.length > 0
    case 'time':
      return !!(f.from || f.to)
    case 'priority':
      return !!(f.pmin || f.pmax)
    case 'attempts':
      return !!f.att
    case 'duration':
      return !!f.dmin
    case 'error':
      return !!f.err
    case 'data':
      return !!f.data
  }
}

export const FIELDS: FilterField[] = ['name', 'time', 'priority', 'attempts', 'duration', 'error', 'data']
export const activeFields = (f: JobFilters) => FIELDS.filter((field) => isSet(field, f))

/** "13:05" today in ms; a time later than now means yesterday. "now" or "" is no bound. */
export function clockToMs(text: string, now = Date.now()): number | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!m) return undefined
  // Typed in the zone times show in: wall time, then back to the real moment.
  const d = wall(now)
  const shift = d.getTime() - now
  d.setHours(Number(m[1]), Number(m[2]), 0, 0)
  if (d.getTime() - shift > now) d.setDate(d.getDate() - 1)
  return d.getTime() - shift
}

export const validClock = (text: string) => text === '' || text === 'now' || clockToMs(text) !== undefined

/** 24-hour "HH:MM" for a time. */
export const hhmm = (ms: number) =>
  wall(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

const TIME_FIELD = { added: 'timestamp', started: 'processedOn', finished: 'finishedOn' } as const

/** The filter as the jobs API's query string (leading '&', or '' with no filters). */
export function filterQuery(f: JobFilters, q: string): string {
  const parts: string[] = []
  const add = (k: string, v: string | number | undefined) =>
    v !== undefined && v !== '' && parts.push(`${k}=${enc(String(v))}`)
  add('name', q)
  if (f.names.length) add('names', f.names.map(enc).join(','))
  const from = clockToMs(f.from)
  const to = f.to === 'now' ? undefined : clockToMs(f.to)
  if (from !== undefined || to !== undefined) {
    add('tf', TIME_FIELD[f.tf])
    add('from', from)
    add('to', to === undefined ? undefined : to + 59_999)
  }
  add('pmin', f.pmin)
  add('pmax', f.pmax)
  add('att', f.att)
  add('dmin', f.dmin)
  add('err', f.err)
  add('data', f.data)
  return parts.length ? `&${parts.join('&')}` : ''
}

/** The same filter as a request body for bulk actions on every matching job. */
export function filterBody(f: JobFilters, q: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(filterQuery(f, q).slice(1)))
}

const TIME_LABEL: Record<TimeField, string> = { added: 'Added', started: 'Started', finished: 'Finished' }

/** A chip's three parts: field, operator, value. `mono` marks values shown in the mono font. */
export function chipText(
  field: FilterField,
  f: JobFilters
): { field: string; op: string; value: string; mono?: boolean } {
  switch (field) {
    case 'name':
      return { field: 'Name', op: f.names.length > 1 ? 'is any of' : 'is', value: f.names.join(', '), mono: true }
    case 'time': {
      const to = f.to && f.to !== 'now' ? f.to : 'now'
      return f.from
        ? { field: TIME_LABEL[f.tf], op: 'between', value: `${f.from} – ${to}` }
        : { field: TIME_LABEL[f.tf], op: 'before', value: f.to }
    }
    case 'priority':
      return f.pmin && f.pmax
        ? { field: 'Priority', op: 'between', value: `${f.pmin} – ${f.pmax}` }
        : f.pmin
          ? { field: 'Priority', op: 'at least', value: f.pmin }
          : { field: 'Priority', op: 'at most', value: f.pmax }
    case 'attempts':
      return f.att === 'exhausted'
        ? { field: 'Attempts', op: 'are', value: 'all used' }
        : { field: 'Attempts', op: 'include', value: 'a retry' }
    case 'duration':
      return { field: 'Duration', op: 'at least', value: formatMs(Number(f.dmin)) }
    case 'error':
      return { field: 'Error', op: 'is', value: f.err, mono: true }
    case 'data':
      return { field: 'Data', op: 'contains', value: f.data, mono: true }
  }
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60_000) return `${+(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
  return `${(ms / 60_000).toFixed(1)} min`
}

import { useEffect, useState } from 'react'

/**
 * All view state lives in the URL hash, so a pasted link opens the same screen:
 *   #/c/<conn>?sel=<queue>&search=&sort=&page=      queue table (sel is the keyboard cursor; also show=)
 *   #/c/<conn>/q/<queue>?state=&start=&name=&data=  one queue's jobs
 *   #/c/<conn>/q/<queue>/j/<id>                     one job
 *   #/c/<conn>/settings/<section>                   settings
 *   #/c/<conn>/schedulers?sq=<queue>&ssort=         every queue's schedulers
 *   #/c/<conn>/flows?fs=<status>&fsort=             parent jobs and their children
 *   #/c/<conn>/metrics?range=&sort=&dir=&search=     every queue's history, compared
 *   #/c/<conn>/connections?c=<id>&add=1&edit=<id>  every connection, and the add/edit drawer
 *   #/c/<conn>/alerts?as=<status>&asort=&edit=new|<id>  alert rules, and the rule editor
 *   #/c/<conn>/recommendations?rl=snoozed|dismissed  changes worth making
 */
export type Route =
  | { view: 'home'; conn?: string; params: URLSearchParams }
  | { view: 'queue'; conn: string; queue: string; params: URLSearchParams }
  | { view: 'job'; conn: string; queue: string; id: string; params: URLSearchParams }
  | { view: 'settings'; conn: string; section: string; params: URLSearchParams }
  | { view: 'schedulers'; conn: string; params: URLSearchParams }
  | { view: 'flows'; conn: string; params: URLSearchParams }
  | { view: 'metrics'; conn: string; params: URLSearchParams }
  | { view: 'alerts'; conn: string; params: URLSearchParams }
  | { view: 'recommendations'; conn: string; params: URLSearchParams }
  | { view: 'connections'; conn: string; params: URLSearchParams }

export function parseHash(hash = location.hash): Route {
  const raw = hash.replace(/^#\/?/, '')
  const q = raw.indexOf('?')
  const path = q === -1 ? raw : raw.slice(0, q)
  const params = new URLSearchParams(q === -1 ? '' : raw.slice(q + 1))
  const parts = path.split('/').map(decodeURIComponent)
  if (parts[0] === 'c' && parts[1]) {
    if (parts[2] === 'q' && parts[3] && parts[4] === 'j' && parts[5])
      return { view: 'job', conn: parts[1], queue: parts[3], id: parts[5], params }
    if (parts[2] === 'q' && parts[3]) return { view: 'queue', conn: parts[1], queue: parts[3], params }
    if (parts[2] === 'schedulers') return { view: 'schedulers', conn: parts[1], params }
    if (parts[2] === 'flows') return { view: 'flows', conn: parts[1], params }
    if (parts[2] === 'metrics') return { view: 'metrics', conn: parts[1], params }
    if (parts[2] === 'alerts') return { view: 'alerts', conn: parts[1], params }
    if (parts[2] === 'recommendations') return { view: 'recommendations', conn: parts[1], params }
    if (parts[2] === 'connections') return { view: 'connections', conn: parts[1], params }
    if (parts[2] === 'settings') return { view: 'settings', conn: parts[1], section: parts[3] || 'general', params }
    return { view: 'home', conn: parts[1], params }
  }
  return { view: 'home', params }
}

const enc = encodeURIComponent

export function href(path: string[], params?: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params ?? {}))
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v))
  const qs = search.toString()
  return `#/${path.map(enc).join('/')}${qs ? `?${qs}` : ''}`
}

export const homeHref = (conn: string, params?: Record<string, string | number | undefined>) =>
  href(['c', conn], params)
export const queueHref = (conn: string, queue: string, params?: Record<string, string | number | undefined>) =>
  href(['c', conn, 'q', queue], params)
export const settingsHref = (conn: string, section = 'general') => href(['c', conn, 'settings', section])
export const schedulersHref = (conn: string, params?: Record<string, string | number | undefined>) =>
  href(['c', conn, 'schedulers'], params)
export const flowsHref = (conn: string, params?: Record<string, string | number | undefined>) =>
  href(['c', conn, 'flows'], params)
export const metricsHref = (conn: string, params?: Record<string, string | number | undefined>) =>
  href(['c', conn, 'metrics'], params)
export const alertsHref = (conn: string, params?: Record<string, string | number | undefined>) =>
  href(['c', conn, 'alerts'], params)
export const recommendationsHref = (conn: string, params?: Record<string, string | number | undefined>) =>
  href(['c', conn, 'recommendations'], params)
export const connectionsHref = (conn: string, params?: Record<string, string | number | undefined>) =>
  href(['c', conn, 'connections'], params)
export const jobHref = (conn: string, queue: string, id: string) => href(['c', conn, 'q', queue, 'j', id])

/** Navigates; `replace` keeps small changes such as row selection out of the back history. */
export function go(target: string, replace = false) {
  if (replace) history.replaceState(null, '', target)
  else history.pushState(null, '', target)
  window.dispatchEvent(new HashChangeEvent('hashchange'))
}

/** Returns a copy of the current route's params with `changes` applied, as an object for href(). */
export function withParams(params: URLSearchParams, changes: Record<string, string | number | undefined | null>) {
  const next: Record<string, string> = Object.fromEntries(params)
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined || v === null || v === '') delete next[k]
    else next[k] = String(v)
  }
  return next
}

export function useRoute(): Route {
  const [route, setRoute] = useState(parseHash)
  useEffect(() => {
    const onChange = () => setRoute(parseHash())
    window.addEventListener('hashchange', onChange)
    window.addEventListener('popstate', onChange)
    return () => {
      window.removeEventListener('hashchange', onChange)
      window.removeEventListener('popstate', onChange)
    }
  }, [])
  return route
}

/** True when the key event comes from a text field, where letter shortcuts must not fire. */
export function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
}

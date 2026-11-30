// Display preferences kept in this browser: the theme (System, Light or Dark), whether times
// show in local time or UTC, and whether the sidebar is collapsed. Every timestamp in the app goes
// through wall() and tzOffset(), so the times preference applies everywhere; App re-renders when
// any of them changes.
import { useSyncExternalStore } from 'react'

export type ThemePref = 'system' | 'light' | 'dark'
export type TimesPref = 'local' | 'utc'

const THEME_KEY = 'bullship-theme'
const TIMES_KEY = 'bullship-times'
const SIDEBAR_KEY = 'bullship-sidebar'
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export function themePref(): ThemePref {
  const t = localStorage.getItem(THEME_KEY)
  return t === 'light' || t === 'dark' ? t : 'system'
}

/** System follows prefers-color-scheme (index.html sets nothing then); Light and Dark pin it. */
export function setTheme(t: ThemePref) {
  if (t === 'system') {
    localStorage.removeItem(THEME_KEY)
    delete document.documentElement.dataset.theme
  } else {
    localStorage.setItem(THEME_KEY, t)
    document.documentElement.dataset.theme = t
  }
  emit()
}

export function timesPref(): TimesPref {
  return localStorage.getItem(TIMES_KEY) === 'utc' ? 'utc' : 'local'
}

export function setTimes(t: TimesPref) {
  if (t === 'utc') localStorage.setItem(TIMES_KEY, 'utc')
  else localStorage.removeItem(TIMES_KEY)
  emit()
}

/** The sidebar, full or collapsed to an icon rail. index.html sets html[data-sidebar] before first paint. */
export function railPref(): boolean {
  return localStorage.getItem(SIDEBAR_KEY) === 'rail'
}

export function setRail(rail: boolean) {
  if (rail) {
    localStorage.setItem(SIDEBAR_KEY, 'rail')
    document.documentElement.dataset.sidebar = 'rail'
  } else {
    localStorage.removeItem(SIDEBAR_KEY)
    delete document.documentElement.dataset.sidebar
  }
  emit()
}

/** Re-renders the caller when the theme, times or sidebar preference changes. */
export function usePrefs(): { theme: ThemePref; times: TimesPref; rail: boolean } {
  const theme = useSyncExternalStore(subscribe, themePref)
  const times = useSyncExternalStore(subscribe, timesPref)
  const rail = useSyncExternalStore(subscribe, railPref)
  return { theme, times, rail }
}

/**
 * A Date whose local fields (getHours, toLocaleDateString, …) read as the wall clock in the chosen
 * zone: the moment itself in local time, or shifted by the local offset when times show in UTC.
 * Use it only to display or bucket times by day; compare and subtract real timestamps.
 */
export function wall(ms: number): Date {
  return timesPref() === 'utc' ? new Date(ms + new Date(ms).getTimezoneOffset() * 60_000) : new Date(ms)
}

/** The offset (minutes, as getTimezoneOffset) the server buckets days by: 0 for UTC. */
export function tzOffset(): number {
  return timesPref() === 'utc' ? 0 : new Date().getTimezoneOffset()
}

/** The local zone's short name, such as CET or GMT+1. */
export function localZone(): string {
  return (
    new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts().find((p) => p.type === 'timeZoneName')
      ?.value ?? 'local'
  )
}

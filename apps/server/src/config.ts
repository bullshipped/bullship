import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseGrouping, TOKEN_ROLES, type GroupingSettings, type TokenRole } from '@bullship/shared'

export interface ConnectionConfig {
  id: string
  name: string
  url: string
  prefix: string
  /** How the Queues page groups this connection's queues; the default when unset. */
  grouping?: GroupingSettings
  /** The environment variable an env connection comes from. */
  envVar?: string
  /** Who added a saved connection, and when. */
  addedBy?: string
  addedAt?: number
}

export interface Config {
  port: number
  host: string
  /** Connections from environment variables; connections added in the app are in the data dir. */
  connections: ConnectionConfig[]
  /** Where connections added in the app are saved (connections.json). */
  dataDir: string
  /** DATABASE_URL: a PostgreSQL database for accounts, alerts, history and the rest, instead of the data dir. */
  databaseUrl?: string
  /** Encrypts saved connection URLs when set. */
  secretKey?: string
  /** False locks connections to the environment: the app cannot add or remove any. */
  connectionsEditable: boolean
  /** False turns sign-in off: everyone who can open Bullship is an admin, or a viewer with BULLSHIP_AUTH=viewer. */
  auth: boolean
  /** BULLSHIP_AUTH=viewer: no sign-in and everyone is a viewer, for a public read-only Bullship. */
  viewerOnly: boolean
  /** Signs sessions; generated into the data dir when unset. */
  authSecret?: string
  /** The public URL, such as https://bullship.example.com; unset, it comes from each request. */
  url?: string
  /** Proxies (addresses or CIDRs) whose X-Forwarded-For is believed for the sign-in rate limit. */
  trustedProxies: string[]
  /** BULLSHIP_ALLOWED_HOSTS: host names Bullship answers at besides BULLSHIP_URL's (see allowedHosts). */
  allowedHosts: string[]
  /** BULLSHIP_BLOCK_PRIVATE_ADDRESSES=true: connections and alert destinations added in the app may not reach private or local addresses. */
  blockPrivateAddresses: boolean
  /** SMTP server for email alerts and password resets: smtp://user:pass@host:587 or smtps://…:465. */
  smtpUrl?: string
  /** The From address, such as "Bullship <alerts@example.com>". */
  smtpFrom?: string
  /** BULLSHIP_LOG=requests: one line per request on stdout. */
  logRequests: boolean
  /** BULLSHIP_LOG=load: the minute's load line (see load.ts) every minute, not only when the event loop falls behind. */
  logLoad: boolean
  /** The bearer token a Prometheus scraper sends to /api/metrics. */
  metricsToken?: string
  /**
   * BULLSHIP_API_TOKEN and BULLSHIP_API_TOKEN_ROLE: an API token set in the environment, so a script or
   * an agent that writes the deployment can call the API and MCP from the first start, before anyone
   * signs in to make one.
   */
  apiToken?: { token: string; role: TokenRole }
  /** BULLSHIP_ADMIN_EMAIL, _PASSWORD and _NAME: the first admin, made at start when there is no account yet. */
  admin?: { email: string; password: string; name: string }
  /** BULLSHIP_GOOGLE_CLIENT_ID/_SECRET and BULLSHIP_GITHUB_CLIENT_ID/_SECRET: sign-in with each, when set. */
  providers: Providers
  /** BULLSHIP_HISTORY_DAYS: how long metrics history is kept, 1 to 90 days; 0 turns it off. */
  historyDays: number
  /** BULLSHIP_HISTORY_INTERVAL: seconds between history readings, 15 to 60 (default 15). */
  historyIntervalSec: number
  /**
   * BULLSHIP_TRACES_TOKEN: the bearer token apps send spans to /otlp/v1/traces with. Without it
   * Bullship doesn't receive traces at all.
   */
  tracesToken?: string
  /** BULLSHIP_TRACES_DAYS: how long traces are kept, 1 to 30 days (default 7). */
  tracesDays: number
  /** BULLSHIP_TRACES_MAX_MB: how large traces.db may grow, 16 to 10,240 MB (default 256). */
  tracesMaxMb: number
  /** BULLSHIP_TRACES_IN_MEMORY=true: keep traces in memory instead of traces.db, for disks with slow file calls. */
  tracesInMemory: boolean
}

export interface OAuthApp {
  clientId: string
  clientSecret: string
}
export interface Providers {
  /** domains: BULLSHIP_GOOGLE_DOMAINS, the Google Workspace domains whose people may join on their own. */
  google?: OAuthApp & { domains?: string[] }
  /** org: BULLSHIP_GITHUB_ORG, the GitHub organization whose active members may join on their own. */
  github?: OAuthApp & { org?: string }
}

const URL_VAR = /^BULLSHIP_REDIS_URL_([A-Z0-9_]+)$/

/**
 * Connections come from the environment:
 *   BULLSHIP_REDIS_URL_<NAME>=redis://host:6379
 *   BULLSHIP_REDIS_URL_<NAME>_PREFIX=bull   (optional, default "bull")
 *   BULLSHIP_REDIS_URL_<NAME>_GROUP_SEP=.   (optional: . : - _ / or off; groups queues by name)
 *   BULLSHIP_REDIS_URL_<NAME>_GROUP_DEPTH=1 (optional: 1 or 2 parts of the name)
 * REDIS_URL alone gives one connection named "default", with BULLSHIP_PREFIX and BULLSHIP_GROUP_SEP/_DEPTH. With neither, Bullship starts with no
 * connections and the app asks for one.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const connections: ConnectionConfig[] = []
  for (const [key, value] of Object.entries(env)) {
    const match = URL_VAR.exec(key)
    if (!match || !value || /_(PREFIX|GROUP_SEP|GROUP_DEPTH)$/.test(key)) continue
    const name = match[1]
    connections.push({
      id: name.toLowerCase().replace(/_/g, '-'),
      name: name.charAt(0) + name.slice(1).toLowerCase().replace(/_/g, ' '),
      url: value,
      prefix: env[`${key}_PREFIX`] || 'bull',
      grouping: envGrouping(env, key),
      envVar: key,
    })
  }
  if (connections.length === 0 && env.REDIS_URL) {
    connections.push({
      id: 'default',
      name: 'Default',
      url: env.REDIS_URL,
      prefix: env.BULLSHIP_PREFIX || 'bull',
      grouping: envGrouping(env, 'BULLSHIP'),
      envVar: 'REDIS_URL',
    })
  }
  connections.sort((a, b) => a.name.localeCompare(b.name))
  return {
    port: Number(env.PORT) || 3200,
    host: env.HOST || '0.0.0.0',
    connections,
    dataDir: env.BULLSHIP_DATA_DIR || join(homedir(), '.bullship'),
    databaseUrl: databaseUrl(env.DATABASE_URL),
    secretKey: env.BULLSHIP_SECRET_KEY || undefined,
    // Only admins change connections, so with BULLSHIP_AUTH=viewer nobody could; lock them regardless.
    connectionsEditable: env.BULLSHIP_CONNECTIONS_EDITABLE !== 'false' && env.BULLSHIP_AUTH !== 'viewer',
    auth: env.BULLSHIP_AUTH !== 'false' && env.BULLSHIP_AUTH !== 'viewer',
    viewerOnly: env.BULLSHIP_AUTH === 'viewer',
    authSecret: env.BULLSHIP_AUTH_SECRET || undefined,
    url: env.BULLSHIP_URL || undefined,
    trustedProxies: csv(env.BULLSHIP_TRUSTED_PROXIES),
    allowedHosts: csv(env.BULLSHIP_ALLOWED_HOSTS),
    blockPrivateAddresses: env.BULLSHIP_BLOCK_PRIVATE_ADDRESSES === 'true',
    logRequests: (env.BULLSHIP_LOG ?? '').split(',').includes('requests'),
    logLoad: (env.BULLSHIP_LOG ?? '').split(',').includes('load'),
    smtpUrl: env.BULLSHIP_SMTP_URL || undefined,
    smtpFrom: env.BULLSHIP_SMTP_FROM || undefined,
    metricsToken: env.BULLSHIP_METRICS_TOKEN || undefined,
    apiToken: apiToken(env.BULLSHIP_API_TOKEN, env.BULLSHIP_API_TOKEN_ROLE),
    admin: firstAdmin(env.BULLSHIP_ADMIN_EMAIL, env.BULLSHIP_ADMIN_PASSWORD, env.BULLSHIP_ADMIN_NAME),
    providers: providers(env),
    historyDays: historyDays(env.BULLSHIP_HISTORY_DAYS),
    historyIntervalSec: historyInterval(env.BULLSHIP_HISTORY_INTERVAL),
    tracesToken: tracesToken(env.BULLSHIP_TRACES_TOKEN),
    tracesDays: whole(env.BULLSHIP_TRACES_DAYS, 'BULLSHIP_TRACES_DAYS', 7, 1, 30, ''),
    tracesMaxMb: whole(env.BULLSHIP_TRACES_MAX_MB, 'BULLSHIP_TRACES_MAX_MB', 256, 16, 10240, ' (megabytes)'),
    tracesInMemory: env.BULLSHIP_TRACES_IN_MEMORY === 'true',
  }
}

function tracesToken(token: string | undefined): string | undefined {
  if (!token) return undefined
  // Apps hold it in their exporter's headers; long enough that it can't be guessed.
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token))
    throw new Error('BULLSHIP_TRACES_TOKEN must be 32 to 128 letters, digits, - or _, such as $(openssl rand -hex 24)')
  return token
}

function whole(value: string | undefined, name: string, fallback: number, min: number, max: number, unit: string) {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be a whole number from ${min} to ${max}${unit}`)
  return n
}

const csv = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

function apiToken(token: string | undefined, role: string | undefined): Config['apiToken'] {
  if (!token) {
    if (role) throw new Error('BULLSHIP_API_TOKEN_ROLE is set without BULLSHIP_API_TOKEN')
    return undefined
  }
  // The same shape as the tokens Bullship makes, and long enough that it can't be guessed.
  if (!/^bsk_[A-Za-z0-9_-]{32,96}$/.test(token))
    throw new Error(
      'BULLSHIP_API_TOKEN must be bsk_ and 32 to 96 letters, digits, - or _, such as bsk_$(openssl rand -hex 24)'
    )
  const r = role || 'viewer'
  if (!(TOKEN_ROLES as readonly string[]).includes(r))
    throw new Error('BULLSHIP_API_TOKEN_ROLE is viewer or operator, as for any API token')
  return { token, role: r as TokenRole }
}

function databaseUrl(url: string | undefined): string | undefined {
  if (!url) return undefined
  // Only the scheme is shown: the rest holds the password.
  if (!/^postgres(ql)?:\/\//.test(url))
    throw new Error(
      `DATABASE_URL must be a PostgreSQL URL, postgres://user:password@host:5432/db, not ${url.split(':')[0]}:`
    )
  return url
}

function firstAdmin(email?: string, password?: string, name?: string): Config['admin'] {
  if (!email && !password) return undefined
  if (!email || !password) throw new Error('Set BULLSHIP_ADMIN_EMAIL and BULLSHIP_ADMIN_PASSWORD together')
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('BULLSHIP_ADMIN_EMAIL must be an email address')
  if (password.length < 12) throw new Error('BULLSHIP_ADMIN_PASSWORD must be at least 12 characters')
  return { email, password, name: name || 'Admin' }
}

/**
 * Google and GitHub sign-in. Each needs BULLSHIP_URL: the provider sends people back only to the
 * callback address registered with it, and one built from a request's Host header could be any.
 */
function providers(env: NodeJS.ProcessEnv): Providers {
  const out: Providers = {}
  for (const [id, name] of [
    ['google', 'GOOGLE'],
    ['github', 'GITHUB'],
  ] as const) {
    const clientId = env[`BULLSHIP_${name}_CLIENT_ID`]
    const clientSecret = env[`BULLSHIP_${name}_CLIENT_SECRET`]
    if (!clientId && !clientSecret) continue
    if (!clientId || !clientSecret)
      throw new Error(`Set BULLSHIP_${name}_CLIENT_ID and BULLSHIP_${name}_CLIENT_SECRET together`)
    if (env.BULLSHIP_AUTH === 'false' || env.BULLSHIP_AUTH === 'viewer')
      throw new Error(`BULLSHIP_${name}_CLIENT_ID is set, but sign-in is off (BULLSHIP_AUTH=${env.BULLSHIP_AUTH})`)
    if (!env.BULLSHIP_URL)
      throw new Error(
        `BULLSHIP_${name}_CLIENT_ID needs BULLSHIP_URL, the address people open, such as https://bullship.example.com`
      )
    out[id] = { clientId, clientSecret }
  }
  const domains = csv(env.BULLSHIP_GOOGLE_DOMAINS).map((d) => d.toLowerCase())
  if (domains.length) {
    if (!out.google) throw new Error('BULLSHIP_GOOGLE_DOMAINS is set without BULLSHIP_GOOGLE_CLIENT_ID')
    const bad = domains.find((d) => !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d))
    if (bad) throw new Error(`BULLSHIP_GOOGLE_DOMAINS: ${bad} is not a domain name, such as acme.com`)
    out.google.domains = domains
  }
  const org = env.BULLSHIP_GITHUB_ORG?.trim()
  if (org) {
    if (!out.github) throw new Error('BULLSHIP_GITHUB_ORG is set without BULLSHIP_GITHUB_CLIENT_ID')
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(org))
      throw new Error(`BULLSHIP_GITHUB_ORG: ${org} is not a GitHub organization name, such as acme`)
    out.github.org = org
  }
  return out
}

function historyDays(value: string | undefined): number {
  if (value === undefined || value === '') return 30
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0 || n > 90)
    throw new Error('BULLSHIP_HISTORY_DAYS must be a whole number from 0 to 90')
  return n
}

/**
 * Seconds between history readings. Fewer readings send Redis fewer commands, which matters on
 * Redis billed per command; above 60 a minute could get no reading at all, so its row would be missing.
 */
function historyInterval(value: string | undefined): number {
  if (value === undefined || value === '') return 15
  const n = Number(value)
  if (!Number.isInteger(n) || n < 15 || n > 60)
    throw new Error('BULLSHIP_HISTORY_INTERVAL must be a whole number of seconds from 15 to 60')
  return n
}

/** <base>_GROUP_SEP and <base>_GROUP_DEPTH, or undefined when neither is set. A bad value stops startup. */
function envGrouping(env: NodeJS.ProcessEnv, base: string): GroupingSettings | undefined {
  const sep = env[`${base}_GROUP_SEP`]
  const depth = env[`${base}_GROUP_DEPTH`]
  if (!sep && !depth) return undefined
  const off = sep === 'off'
  try {
    return parseGrouping({ on: !off, sep: off || !sep ? '.' : sep, depth: depth ? Number(depth) : 1 })
  } catch (e) {
    throw new Error(`${base}_GROUP_SEP/_GROUP_DEPTH: ${(e as Error).message}`)
  }
}

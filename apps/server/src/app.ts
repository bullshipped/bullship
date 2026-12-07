import { getConnInfo } from '@hono/node-server/conninfo'
import { Hono } from 'hono'
import type { Context, MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { stream } from 'hono/streaming'
import { createHash, timingSafeEqual } from 'node:crypto'
import { BlockList, isIP } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import bullmqPkg from 'bullmq/package.json' with { type: 'json' }
import bullshipPkg from '../package.json' with { type: 'json' }
import type {
  ActivityResponse,
  GeneralSettings,
  MembersActivity,
  AlertOperator,
  AlertRuleInput,
  AlertScope,
  ConnectionsResponse,
  ErrorStateEntry,
  HealthResponse,
  JobDetail,
  JobState,
  JobTab,
  NewConnection,
  NewDestination,
  ApiTokensResponse,
  NewApiToken,
  RedactionResponse,
} from '@bullship/shared'
import {
  atLeast,
  DEFAULT_REDACTED_FIELDS,
  ERROR_WINDOWS,
  HISTORY_RANGE_IDS,
  HISTORY_SORTS,
  JOB_SORTS,
  JOB_STATES,
  isRawNumber,
  JOB_TABS,
  parseExact,
  QUEUE_FILTERS,
  QUEUE_SORTS,
} from '@bullship/shared'
import type { AlertService } from './alerts.ts'
import type { HistoryService } from './history.ts'
import { traceIdOf, type TraceStore } from './traces.ts'
import { describeWrite, type AuditLog } from './audit.ts'
import { testConnection, type ConnectionMonitor } from './connection-health.ts'
import { me, requireRole, type Auth, type AuthEnv, type User } from './auth.ts'
import { ConnectionInputError, connectionPrefix, connectionUrl, type ConnectionStore } from './connections.ts'
import { prometheusText } from './prometheus.ts'
import { caller, jobState, LIMITS, NotFoundError, TooBusyError, type JobFilter, type QueueService } from './queues.ts'
import { mcp, ToolError, type ApiCall } from './mcp.ts'
import { TokenInputError } from './tokens.ts'
import { RedactionError } from './redaction.ts'
import { DatabaseError } from './db.ts'
import { RedisUnavailableError, UnknownConnectionError, type RedisPool } from './redis-pool.ts'

const RETRYABLE = new Set<JobState>(['failed', 'completed'])
const HIDDEN_DATA =
  'Some of this job’s data is hidden by Settings › Redaction, so it can’t be edited or duplicated here'
/** States whose priority BullMQ still uses: changePriority reorders waiting jobs and stores it on the rest. */
const UNSTARTED = new Set<string>(['waiting', 'prioritized', 'paused', 'delayed', 'waiting-children'])
/** BullMQ's PRIORITY_LIMIT, 2^21 - 1. */
const PRIORITY_MAX = 2 ** 21 - 1
/** Request bodies are small JSON; job data can be edited up to JOB_DATA_MAX. */
const BODY_MAX = 1024 * 1024
const JOB_DATA_MAX = 16 * 1024 * 1024

export function createApi(
  pool: RedisPool,
  service: QueueService,
  store: ConnectionStore,
  auth: Auth,
  alerts: AlertService,
  monitor: ConnectionMonitor,
  general: {
    url?: string
    dataDir: string
    audit?: AuditLog
    email?: boolean
    /** BULLSHIP_TRUSTED_PROXIES: only these may set the origin alerts link to with X-Forwarded-*. */
    trustedProxies?: string[]
    /** BULLSHIP_METRICS_TOKEN: the bearer token a Prometheus scraper sends to /api/metrics. */
    metricsToken?: string
    /** Metrics history; without it the history routes answer 404. */
    history?: HistoryService
    /** Traces received over OTLP; without it jobs have no trace and the trace route answers 404. */
    traces?: TraceStore
  } = { dataDir: '' }
) {
  const api = new Hono<AuthEnv>()

  api.onError((error, c) => {
    if (error instanceof NotFoundError || error instanceof UnknownConnectionError)
      return c.json({ error: error.message }, 404)
    if (error instanceof BadRequest || error instanceof TokenInputError || error instanceof RedactionError)
      return c.json({ error: error.message }, 400)
    if (error instanceof UnreadableJob) return c.json({ error: error.message }, 422)
    if (error instanceof ConnectionInputError) return c.json({ error: error.message }, error.status)
    if (error instanceof TooBusyError) {
      c.header('Retry-After', '2')
      return c.json({ error: error.message }, 429)
    }
    if (error instanceof DatabaseError) {
      c.header('Retry-After', '5')
      return c.json({ error: error.message }, 503)
    }
    if (error instanceof RedisUnavailableError) {
      c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))))
      return c.json({ error: error.message }, 503)
    }
    // The socket dropped between commands (Redis restarted): ioredis reconnects on its own.
    if (
      /Stream isn't writeable|Connection is closed|max retries per request|ECONNREFUSED|ECONNRESET|ETIMEDOUT/.test(
        error.message
      )
    ) {
      c.header('Retry-After', '5')
      return c.json({ error: `Redis is reconnecting: ${error.message}` }, 503)
    }
    // Redis took the command and never answered (it hangs); later requests get RedisUnavailableError.
    if (error.message === 'Command timed out') {
      c.header('Retry-After', '5')
      return c.json({ error: 'Redis is not answering: a command had no reply for 30 s' }, 503)
    }
    console.error(error)
    return c.json({ error: error.message || 'Internal error' }, 500)
  })

  // Before anything reads a body, signed in or not: a huge body is refused unread.
  api.use('*', (c, next) => {
    const withData =
      (c.req.method === 'PUT' && /\/jobs\/[^/]+\/data$/.test(c.req.path)) ||
      (c.req.method === 'POST' && /\/queues\/[^/]+\/jobs$/.test(c.req.path))
    const max = withData ? JOB_DATA_MAX : BODY_MAX
    return bodyLimit({
      maxSize: max,
      onError: (c) => c.json({ error: `The request is over ${max / 1024 / 1024} MB` }, 413),
    })(c, next)
  })
  api.use('*', sameOrigin(general.url))
  api.on(['GET', 'POST'], '/auth/*', async (c) => {
    // Admin changes to people, and people's changes to their own name and email, are recorded with
    // who made them, as they were before the change.
    const logged =
      general.audit &&
      c.req.method === 'POST' &&
      /^\/api\/auth\/(admin\/|update-user$|change-email$|change-password$|set-password$)/.test(c.req.path)
    const input = logged
      ? ((await c.req.raw
          .clone()
          .json()
          .catch(() => undefined)) as Record<string, unknown>)
      : undefined
    let user: User | null = null
    if (logged) {
      // Better Auth acts on the session, so record the session's person, whatever token came along.
      const headers = new Headers(c.req.raw.headers)
      headers.delete('authorization')
      user = await auth.user(headers)
    }
    // The person an admin change names by id, by email: once removed, the id says nothing.
    const target = logged && typeof input?.userId === 'string' ? await auth.email(input.userId) : undefined
    const res = await auth.handler(c.req.raw, clientIp(c))
    let what = logged && res.ok ? describeWrite('POST', c.req.path, input, target) : undefined
    // change-email answers success for a taken address too, so it doesn't tell which emails have
    // accounts: record it only when the email did change.
    if (what && user && c.req.path === '/api/auth/change-email' && (await auth.email(user.id)) === user.email)
      what = undefined
    if (what && user) await general.audit!.record({ ...actor(user), ...what })
    return res
  })

  // Public, for load balancers and the image's HEALTHCHECK; the details only for someone signed in.
  // With BULLSHIP_AUTH=viewer everyone is a viewer without signing in, so nobody counts as signed in here.
  api.get('/health', async (c) => {
    const user = await auth.user(c.req.raw.headers)
    if (!user || (!auth.enabled && user.role === 'viewer')) return c.json({ ok: true } satisfies HealthResponse)
    const memory = process.memoryUsage()
    const body: HealthResponse = {
      ok: true,
      process: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, uptimeSeconds: Math.round(process.uptime()) },
      redisClients: pool.openClients(),
      caches: service.cacheSizes(),
      ...(general.history && {
        history: { ...(await general.history.size()), rounds: Object.fromEntries(general.history.lastRound) },
      }),
      ...(general.traces && { traces: general.traces.size() }),
    }
    return c.json(body)
  })

  api.get('/me', async (c) => c.json(await me(auth, c)))

  /**
   * Prometheus: every queue on every connection. A scraper sends BULLSHIP_METRICS_TOKEN as a bearer
   * token; a signed-in person's session works too. With sign-in off it is open, like every other
   * route, unless a token is set.
   */
  const metricsToken = general.metricsToken ? createHash('sha256').update(general.metricsToken).digest() : undefined
  api.get('/metrics', async (c) => {
    const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
    const tokenOk =
      !!metricsToken && !!bearer && timingSafeEqual(createHash('sha256').update(bearer).digest(), metricsToken)
    const allowed = tokenOk || (auth.enabled ? !!(await auth.user(c.req.raw.headers)) : !metricsToken)
    if (!allowed) {
      c.header('WWW-Authenticate', 'Bearer realm="bullship"')
      return c.json({ error: 'Send BULLSHIP_METRICS_TOKEN as a bearer token' }, 401)
    }
    const text = await prometheusText(
      service,
      store.list().map((conn) => conn.id)
    )
    return c.body(text, 200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
  })

  // Every other route needs a signed-in user with the role it calls for (see minimumRole).
  api.use('*', requireRole(auth))
  // Heavy reads are capped per caller (see QueueService.heavy): per account, or per client address
  // when nobody signs in. MCP tools call back into this app, so they count as their caller too.
  api.use('*', (c, next) => {
    const user = c.get('user')
    return caller.run(user.id === 'anonymous' ? `ip:${clientIp(c) ?? ''}` : `user:${user.id}`, next)
  })
  // Alerts link back to where admins open Bullship, for when BULLSHIP_URL is unset. Only an admin's
  // visit counts, and X-Forwarded-* only from a trusted proxy: otherwise anyone signed in could send
  // a made-up X-Forwarded-Host and have every later alert link to their own site.
  const proxies = blockList(general.trustedProxies ?? [])
  api.use('*', async (c, next) => {
    if (atLeast(c.get('user').role, 'admin')) {
      const url = new URL(c.req.url)
      const ip = clientIp(c)?.replace(/^::ffff:(?=\d+\.)/, '')
      const forwarded = !!ip && proxies.check(ip, ip.includes(':') ? 'ipv6' : 'ipv4')
      const first = (name: string) => (forwarded ? c.req.header(name)?.split(',')[0]?.trim() : undefined)
      const proto = first('x-forwarded-proto') || url.protocol.slice(0, -1)
      const host = first('x-forwarded-host') || c.req.header('host') || url.host
      await alerts.noteOrigin(`${proto}://${host}`)
    }
    await next()
  })

  // Writes that succeed go in the activity log.
  api.use('*', async (c, next) => {
    const write = general.audit && c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.method !== 'OPTIONS'
    const input = write
      ? ((await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined)
      : undefined
    await next()
    if (!write || c.res.status >= 400) return
    const what = describeWrite(c.req.method, c.req.path, input)
    const user = c.get('user')
    if (what) await general.audit!.record({ ...actor(user), ...what })
  })

  api.get('/connections', (c) =>
    c.json<ConnectionsResponse>({
      connections: store.list().map((conn) => store.info(conn)),
      // The dialogs show add and remove only when this is true, so only admins see them.
      editable: store.editable && atLeast(c.get('user').role, 'admin'),
      encrypted: store.encrypted,
    })
  )

  /** Every connection's health: status, round trip, INFO facts and queues found. Credentials never leave. */
  api.get('/connections/info', async (c) =>
    c.json(await Promise.all(store.list().map((conn) => monitor.health(conn.id))))
  )
  /** ?fresh=1 PINGs and reads INFO now instead of using the last 10-second check. */
  api.get('/connections/:id/info', async (c) => {
    const id = c.req.param('id')
    if (!store.list().some((conn) => conn.id === id)) throw new NotFoundError(`Unknown connection: ${id}`)
    return c.json(await monitor.health(id, c.req.query('fresh') === '1'))
  })

  /** Tests a URL and prefix before saving, on a client of its own: body { url, prefix }, or { id, prefix } for a saved one. */
  api.post('/connections/test', async (c) => {
    const input = await body<{ url?: string; id?: string; prefix?: string }>(c)
    const conn = input.id ? store.list().find((x) => x.id === input.id) : undefined
    if (input.id && !conn) throw new NotFoundError(`Unknown connection: ${input.id}`)
    // A saved connection's URL never reaches the browser; its masked form means "the saved one".
    const url = conn && (!input.url || input.url === store.info(conn).masked) ? conn.url : connectionUrl(input.url)
    // An environment connection's own URL was set by whoever runs Bullship, so it isn't checked.
    return c.json(await testConnection(url, connectionPrefix(input.prefix), !(conn?.envVar && url === conn.url)))
  })

  /** Saves a connection after checking that its Redis answers. */
  api.post('/connections', async (c) => {
    const input = await body<NewConnection>(c)
    const user = c.get('user')
    const added = await store.add(input, user.id === 'anonymous' ? undefined : user.name || user.email)
    void monitor.check(added.id)
    return c.json(store.info(added), 201)
  })

  api.put('/connections/:id', async (c) => {
    const id = c.req.param('id')
    const updated = await store.update(id, await body<Partial<NewConnection>>(c))
    service.forgetQueues(id)
    void monitor.check(id)
    return c.json(store.info(updated))
  })

  api.delete('/connections/:id', async (c) => {
    const id = c.req.param('id')
    // Alert data first: if removing the connection then fails, it still works, minus its alerts.
    store.assertRemovable(id)
    await alerts.removeConnection(id)
    await general.history?.removeConnection(id)
    await store.remove(id)
    service.forgetQueues(id)
    monitor.forget(id)
    return c.json({ ok: true })
  })

  const q = new Hono<AuthEnv>()

  q.get('/', async (c) =>
    c.json(
      await service.listQueues(c.req.param('conn')!, {
        page: num(c, 'page', 1),
        pageSize: num(c, 'pageSize', 50),
        search: c.req.query('search') || undefined,
        sort: oneOf(c.req.query('sort'), QUEUE_SORTS, 'sort'),
        dir: oneOf(c.req.query('dir'), ['asc', 'desc'] as const, 'dir'),
        filter: oneOf(c.req.query('filter'), QUEUE_FILTERS, 'filter'),
        names: c.req.query('names') !== undefined ? list(c, 'names') : undefined,
        grouping: store.grouping(c.req.param('conn')!),
        list: oneOf(c.req.query('list'), ['groups', 'flat', 'auto'] as const, 'list'),
        flipped: list(c, 'flip'),
        dismissals: c.req.query('dismissals') === '1',
      })
    )
  )

  q.post('/refresh', (c) => {
    service.forgetQueues(c.req.param('conn')!)
    return c.json({ ok: true })
  })

  const historyOf = (c: Context) => {
    if (!general.history) throw new NotFoundError('Metrics history is off')
    const range = oneOf(c.req.query('range'), HISTORY_RANGE_IDS, 'range') ?? '24h'
    if (!general.history.ranges().includes(range))
      throw new BadRequest(`This server keeps history for ${general.history.ranges().at(-1)}; pick a shorter range`)
    return { history: general.history, range }
  }
  api.get('/c/:conn/history', async (c) => {
    service.assertConnection(c.req.param('conn'))
    const { history, range } = historyOf(c)
    return c.json(
      await history.connection(c.req.param('conn'), range, {
        sort: oneOf(c.req.query('sort'), HISTORY_SORTS, 'sort') ?? 'change',
        dir: oneOf(c.req.query('dir'), ['asc', 'desc'] as const, 'dir') ?? 'desc',
        search: c.req.query('search') || undefined,
        page: num(c, 'page', 1),
        pageSize: num(c, 'pageSize', 50),
      })
    )
  })
  q.get('/:queue/history', async (c) => {
    const { history, range } = historyOf(c)
    return c.json(await history.queue(c.req.param('conn')!, c.req.param('queue'), range))
  })

  q.get('/:queue', async (c) => c.json(await service.queueDetail(c.req.param('conn')!, c.req.param('queue'))))

  q.get('/:queue/jobs', async (c) => {
    const tab = oneOf(c.req.query('tab'), Object.keys(JOB_TABS) as JobTab[], 'tab')
    if (tab) {
      // Read before anything is sent, so a bad parameter is a 400.
      const opts = {
        tab,
        sort: oneOf(c.req.query('sort'), JOB_SORTS, 'sort'),
        dir: oneOf(c.req.query('dir'), ['asc', 'desc'] as const, 'dir') ?? 'desc',
        start: num(c, 'start', 0),
        pageSize: num(c, 'pageSize', 50),
        filter: jobFilter(c),
        since: num(c, 'since', 0) || undefined,
      }
      const read = (more: Pick<Parameters<QueueService['jobs']>[2], 'progress' | 'signal'>) =>
        service.jobs(c.req.param('conn')!, c.req.param('queue'), { ...opts, ...more })
      // ?stream=1: one JSON line per batch a filter reads ({ progress }), then the response, or { error }.
      if (c.req.query('stream') !== '1') return c.json(await read({ signal: c.req.raw.signal }))
      const stop = new AbortController()
      c.header('content-type', 'application/x-ndjson')
      return stream(c, async (s) => {
        s.onAbort(() => stop.abort())
        try {
          const res = await read({
            signal: stop.signal,
            progress: (progress) => void s.write(`${JSON.stringify({ progress })}\n`),
          })
          await s.write(`${JSON.stringify(res)}\n`)
        } catch (error) {
          if (!stop.signal.aborted) await s.write(`${JSON.stringify({ error: (error as Error).message })}\n`)
        }
      })
    }
    const state = parseState(c.req.query('state'))
    // Filters run only with tab=, where they read a bounded number of jobs and bytes, one at a time.
    if (Object.keys(jobFilter(c)).length) throw new BadRequest('Filter jobs with tab=, such as ?tab=failed&name=…')
    return c.json(
      await service.listJobs(
        c.req.param('conn')!,
        c.req.param('queue'),
        state,
        num(c, 'start', 0),
        num(c, 'pageSize', 25)
      )
    )
  })

  // ?id=…&id=…: where these jobs are now (see QueueService.jobsById); gone jobs are left out.
  q.get('/:queue/jobs-by-id', async (c) =>
    c.json({ jobs: await service.jobsById(c.req.param('conn')!, c.req.param('queue'), c.req.queries('id') ?? []) })
  )

  q.get('/:queue/job-names', async (c) =>
    c.json(
      await service.jobNames(
        c.req.param('conn')!,
        c.req.param('queue'),
        oneOf(c.req.query('tab'), Object.keys(JOB_TABS) as JobTab[], 'tab') ?? 'all'
      )
    )
  )

  // A job's trace window: the trace it was added in, else its spans from when it was added until it finished.
  const traceWindow = (job: JobDetail) => ({
    traceId: job.opts.truncated ? undefined : traceIdOf(job.opts.value),
    from: job.timestamp - 5 * 60_000,
    to: (job.finishedOn ?? Date.now()) + 5 * 60_000,
    processedOn: job.processedOn,
    started: job.attempts.filter((a) => a.outcome !== 'pending').length,
  })
  q.get('/:queue/jobs/:id', async (c) => {
    const job = await service.jobDetail(c.req.param('conn')!, c.req.param('queue'), c.req.param('id'))
    if (general.traces) job.trace = general.traces.summary(c.req.param('queue'), job.id, traceWindow(job))
    return c.json(job)
  })

  q.get('/:queue/jobs/:id/trace', async (c) => {
    if (!general.traces) throw new NotFoundError('Traces are off: set BULLSHIP_TRACES_TOKEN to receive them')
    const job = await service.jobDetail(c.req.param('conn')!, c.req.param('queue'), c.req.param('id'))
    return c.json(general.traces.jobTrace(c.req.param('queue'), job.id, traceWindow(job)))
  })

  q.get('/:queue/jobs/:id/logs', async (c) =>
    c.json(
      await service.jobLogs(
        c.req.param('conn')!,
        c.req.param('queue'),
        c.req.param('id'),
        num(c, 'start', 0),
        num(c, 'pageSize', 100)
      )
    )
  )

  q.get('/:queue/errors', async (c) => {
    const minutes = Number(c.req.query('minutes'))
    const since = minutes > 0 ? Date.now() - Math.min(minutes, 1440) * 60_000 : undefined
    return c.json(await service.errorGroups(c.req.param('conn')!, c.req.param('queue'), since))
  })

  q.get('/:queue/run-times', async (c) => c.json(await service.runTimes(c.req.param('conn')!, c.req.param('queue'))))

  q.get('/:queue/workers', async (c) => c.json(await service.workerTab(c.req.param('conn')!, c.req.param('queue'))))

  q.get('/:queue/error-groups', async (c) =>
    c.json(
      await service.errorTab(
        c.req.param('conn')!,
        c.req.param('queue'),
        oneOf(c.req.query('window'), ERROR_WINDOWS, 'window') ?? '24h',
        num(c, 'tz', 0)
      )
    )
  )

  q.post('/:queue/error-groups/state', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
    if (typeof body.fp !== 'string' || !body.fp) throw new BadRequest('Give the error fingerprint as fp')
    const action = oneOf(body.action as string, ['resolve', 'reopen', 'mute', 'unmute', 'restore'] as const, 'action')
    if (!action) throw new BadRequest('Give an action')
    const mode = oneOf(body.mode as string | undefined, ['1h', '24h', 'worse', 'forever'] as const, 'mode')
    const entry = await service.setErrorState(c.req.param('conn')!, c.req.param('queue'), {
      fp: body.fp,
      action,
      mode,
      baseline: Number(body.baseline) || 0,
      // Whoever changes it, undo included: the name in a request could be anyone's.
      by: c.get('user').name || c.get('user').email,
      restore: (body.restore as ErrorStateEntry | null) ?? null,
    })
    return c.json({ ok: true, entry })
  })

  /** Body { dismissed: true } takes the queue out of the Needs attention badge for everyone; false brings it back. */
  q.post('/:queue/attention', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
    if (typeof body.dismissed !== 'boolean') throw new BadRequest('Give dismissed: true or false')
    const user = c.get('user')
    const dismissal = await service.setDismissed(
      c.req.param('conn')!,
      c.req.param('queue'),
      body.dismissed,
      user.name || user.email
    )
    if (dismissal === undefined) throw new BadRequest(`${c.req.param('queue')} doesn't need attention right now`)
    return c.json({ ok: true, dismissal })
  })

  q.get('/:queue/schedulers', async (c) => c.json(await service.schedulers(c.req.param('conn')!, c.req.param('queue'))))

  q.post('/:queue/schedulers/:id/run', async (c) =>
    c.json({ jobId: await service.runScheduler(c.req.param('conn')!, c.req.param('queue'), c.req.param('id')) })
  )

  q.delete('/:queue/schedulers/:id', async (c) =>
    c.json({ removed: await service.removeScheduler(c.req.param('conn')!, c.req.param('queue'), c.req.param('id')) })
  )

  q.get('/:queue/settings', async (c) =>
    c.json(await service.queueSettings(c.req.param('conn')!, c.req.param('queue')))
  )

  // Writes

  /** Body { kind: concurrency | rate, value, duration? }; no value (or 0) removes the limit. */
  q.put('/:queue/settings/limits', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
    const kind = oneOf(body.kind as string, ['concurrency', 'rate'] as const, 'kind')
    if (!kind) throw new BadRequest('Give kind: concurrency or rate')
    const value = body.value === null || body.value === undefined || body.value === '' ? 0 : Number(body.value)
    const duration = Number(body.duration)
    if (!Number.isInteger(value) || value < 0) throw new BadRequest('The limit must be a whole number of jobs')
    if (kind === 'rate' && value && !(Number.isInteger(duration) && duration > 0))
      throw new BadRequest('Give the rate limit window in ms as duration')
    await service.setLimit(c.req.param('conn')!, c.req.param('queue'), {
      kind,
      value,
      duration,
      by: c.get('user').name || c.get('user').email,
    })
    return c.json(await service.queueSettings(c.req.param('conn')!, c.req.param('queue')))
  })

  q.post('/:queue/obliterate', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { confirm?: string }
    if (body.confirm !== c.req.param('queue')) throw new BadRequest('Type the queue name to confirm')
    await service.obliterate(c.req.param('conn')!, c.req.param('queue'))
    return c.json({ ok: true })
  })

  q.post('/:queue/pause', async (c) => {
    await service.mutate(c.req.param('conn')!, c.req.param('queue'), (queue) => queue.pause())
    return c.json({ ok: true })
  })

  q.post('/:queue/resume', async (c) => {
    await service.mutate(c.req.param('conn')!, c.req.param('queue'), (queue) => queue.resume())
    return c.json({ ok: true })
  })

  q.post('/:queue/jobs/:id/:action{retry|promote|remove}', async (c) => {
    const id = c.req.param('id')
    const action = c.req.param('action')
    await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue) => {
      const { job, state } = await jobIn(queue, id)
      if (action === 'retry') await job.retry(state === 'completed' ? 'completed' : 'failed')
      else if (action === 'promote') await job.promote()
      // BullMQ would also delete a parent's children, in any queue; they stay and still run.
      else await job.remove({ removeChildren: false })
    })
    return c.json({ ok: true })
  })

  /**
   * Adds a new job with the same name, data and options, except deduplication. Returns the new
   * job's id. The data is copied from its stored text, so numbers JavaScript would round stay exact.
   */
  q.post('/:queue/jobs/:id/duplicate', async (c) => {
    const id = c.req.param('id')
    const newId = await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue, redis) => {
      const { job } = await jobIn(queue, id)
      if (service.hidesData(job.data)) throw new BadRequest(HIDDEN_DATA)
      if (typeof job.name !== 'string') throw new UnreadableJob(`Job ${id} has no name, so BullMQ can't add a copy`)
      // A custom jobId, or a deduplication id another job still holds, would make BullMQ add nothing
      // and return that job; with replace on it would delete it instead. Repeat options belong to a
      // scheduler.
      const {
        jobId: _jobId,
        repeat: _repeat,
        repeatJobKey: _key,
        parent: _parent,
        deduplication: _dedup,
        debounce: _debounce,
        ...opts
      } = job.opts as Record<string, unknown>
      const data = await redis.hget(queue.toKey(id), 'data')
      return (await queue.add(job.name, data ? parseExact(data) : {}, opts)).id
    })
    return c.json({ id: newId })
  })

  /** Adds a job: body { name, data?, delay?, priority?, attempts? }. Returns the new job's id. */
  q.post('/:queue/jobs', async (c) => {
    // Parsed keeping each number's text, so ids past 2^53 in the data aren't rounded.
    const body = ((await c.req
      .text()
      .then(parseExact)
      .catch(() => undefined)) ?? {}) as Record<string, unknown>
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) throw new BadRequest('Give the job a name')
    const opts = {
      delay: whole(body.delay, 'The delay', 0),
      priority: whole(body.priority, 'The priority', 0, PRIORITY_MAX),
      attempts: whole(body.attempts, 'Attempts', 1),
    }
    const id = await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue) => {
      // Options left out fall back to the queue's defaultJobOptions in the app, which Bullship can't see.
      const set = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined))
      return (await queue.add(name, body.data ?? {}, set)).id
    })
    return c.json({ id })
  })

  /**
   * Changes a job's delay or priority: body { delay?, priority? }. The delay counts from now and
   * only a delayed job has one; the priority applies to a job that hasn't started.
   */
  q.patch('/:queue/jobs/:id', async (c) => {
    const id = c.req.param('id')
    const body = ((await c.req.json().catch(() => undefined)) ?? {}) as Record<string, unknown>
    const delay = whole(body.delay, 'The delay', 0)
    const priority = whole(body.priority, 'The priority', 0, PRIORITY_MAX)
    if (delay === undefined && priority === undefined) throw new BadRequest('Give a delay or a priority')
    await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue) => {
      const { job, state } = await jobIn(queue, id)
      if (delay !== undefined && state !== 'delayed')
        throw new BadRequest(`Only a delayed job has a delay to change; this one is ${state}`)
      if (priority !== undefined && !UNSTARTED.has(state))
        throw new BadRequest(`The priority only matters before a job starts; this one is ${state}`)
      if (priority !== undefined) await job.changePriority({ priority })
      if (delay !== undefined) await job.changeDelay(delay)
    })
    return c.json({ ok: true })
  })

  /** Replaces the job's data (body { data }) with BullMQ's updateData. */
  q.put('/:queue/jobs/:id/data', async (c) => {
    const id = c.req.param('id')
    // Parsed keeping each number's text, so ids past 2^53 aren't rounded on the way to Redis.
    const body = (await c.req
      .text()
      .then(parseExact)
      .catch(() => undefined)) as { data?: unknown } | undefined
    if (!body || typeof body !== 'object' || !('data' in body)) throw new BadRequest('Give the new data as { data }')
    await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue) => {
      const { job, state } = await jobIn(queue, id)
      if (service.hidesData(job.data)) throw new BadRequest(HIDDEN_DATA)
      if (state === 'active') throw new BadRequest('A worker is running this job; edit its data after it finishes')
      await job.updateData(body.data)
    })
    return c.json({ ok: true })
  })

  /**
   * Retry, promote or remove chosen jobs: body { ids } for a selection, or { tab, filter }
   * (the same fields as the jobs list) for every matching job, up to LIMITS.maxBulk.
   */
  q.post('/:queue/jobs-bulk/:action{retry|promote|remove}', async (c) => {
    const action = c.req.param('action')
    const body = (await c.req.json().catch(() => ({}))) as {
      ids?: unknown
      tab?: string
      filter?: Record<string, string>
    }
    let ids: string[]
    if (Array.isArray(body.ids)) ids = body.ids.map(String).slice(0, LIMITS.maxBulk)
    else {
      const tab = oneOf(body.tab, Object.keys(JOB_TABS) as JobTab[], 'tab') ?? 'all'
      const filter = jobFilterFrom((k) => body.filter?.[k])
      if (!Object.keys(filter).length) throw new BadRequest('Give ids or a filter')
      ids = (await service.matchingIds(c.req.param('conn')!, c.req.param('queue'), tab, filter)).map((j) => j.id)
    }
    let done = 0
    const skipped: string[] = []
    await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue) => {
      for (let i = 0; i < ids.length; i += 50) {
        await Promise.all(
          ids.slice(i, i + 50).map(async (id) => {
            try {
              const { job, state } = await jobIn(queue, id)
              if (state === 'active') throw new Error()
              if (action === 'retry') {
                if (state !== 'failed' && state !== 'completed') throw new Error()
                await job.retry(state)
              } else if (action === 'promote') {
                if (state !== 'delayed') throw new Error()
                await job.promote()
              } else await job.remove({ removeChildren: false })
              done++
            } catch {
              skipped.push(id)
            }
          })
        )
      }
    })
    return c.json({ ok: true, done, skipped })
  })

  /**
   * Retry, promote and clean act on at most LIMITS.maxBulk jobs a call; drain empties the wait list.
   * Retry and promote run BullMQ's script once through the queue's backend: Queue.retryJobs and
   * promoteJobs call it again until the state is empty, however many jobs that is.
   *
   * Retry with body { all: true } keeps going, one LIMITS.maxBulk script at a time with a pause
   * between, for up to LIMITS.retryAllMs, and answers how many moved and how many are left. Only
   * jobs that finished by `before` move: the first call answers it, and the next calls send it back,
   * so jobs that fail again meanwhile aren't retried in a loop.
   */
  q.post('/:queue/bulk/:action{retry|promote|clean|drain}', async (c) => {
    const state = parseState(c.req.query('state'))
    const action = c.req.param('action')
    const body = (await c.req.json().catch(() => ({}))) as { confirm?: string; all?: unknown; before?: unknown }
    // Drain deletes every waiting job in one BullMQ script, so like obliterate it needs the queue's name.
    if (action === 'drain' && body.confirm !== c.req.param('queue'))
      throw new BadRequest('Give the queue name as confirm to drain it')
    if (action === 'retry') {
      if (!RETRYABLE.has(state)) throw new BadRequest('Only failed or completed jobs can be retried')
      const all = body.all === true
      const before = (all && whole(body.before, 'before', 0, Date.now())) || Date.now()
      const moved = await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue, redis) => {
        const key = queue.keys[state as 'failed' | 'completed']
        const left = () => redis.zcount(key, 0, before)
        const start = await left()
        const until = Date.now() + LIMITS.retryAllMs
        while (
          (await queue.backend.retryFinishedJobs(state as 'failed' | 'completed', LIMITS.maxBulk, before)) &&
          all &&
          Date.now() < until
        )
          await sleep(LIMITS.retryAllPauseMs)
        const remaining = await left()
        return { moved: Math.max(0, start - remaining), remaining }
      })
      return c.json({ ok: true, removed: null, ...moved, before })
    }
    const count = await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue) => {
      if (action === 'promote') {
        await queue.backend.promoteJobs(LIMITS.maxBulk)
        return null
      }
      if (action === 'drain') {
        // ?delayed=1 also deletes delayed jobs (drain(true)).
        await queue.drain(c.req.query('delayed') === '1')
        return null
      }
      const graceMs = num(c, 'graceMs', 0)
      const removed = await queue.clean(graceMs, LIMITS.maxBulk, state === 'waiting' ? 'wait' : (state as 'failed'))
      return removed.length
    })
    return c.json({ ok: true, removed: count })
  })

  api.route('/c/:conn/queues', q)

  api.get('/c/:conn/flows', async (c) => {
    const fs = c.req.query('fs')
    const only = fs === 'running' || fs === 'blocked' || fs === 'failed' || fs === 'completed' ? fs : undefined
    return c.json(await service.flows(c.req.param('conn'), Math.min(Math.max(num(c, 'limit', 50), 1), 1_000), only))
  })
  api.get('/c/:conn/flows/:queue/:id', async (c) =>
    c.json(await service.flow(c.req.param('conn'), c.req.param('queue'), c.req.param('id')))
  )
  /** Settings › General: how this server is set up. Read only; it all comes from the environment. */
  api.get('/settings', (c) =>
    c.json<GeneralSettings>({
      version: bullshipPkg.version,
      bullmqVersion: bullmqPkg.version,
      ...alerts.baseUrl(),
      encrypted: store.encrypted,
      connectionsEditable: store.editable,
      dataDir: general.dataDir,
      email: !!general.email,
    })
  )
  /** Settings › Redaction: job fields nobody sees. Everyone may read the list; admins change it. */
  const redaction = (): RedactionResponse => ({ ...service.redaction.get(), defaultFields: DEFAULT_REDACTED_FIELDS })
  api.get('/settings/redaction', (c) => c.json(redaction()))
  api.put('/settings/redaction', async (c) => {
    await service.redaction.set(await c.req.json().catch(() => undefined))
    // Searches and sorts share results for 2 s; none may outlive the old rules.
    for (const conn of store.list()) service.forgetQueues(conn.id)
    return c.json(redaction())
  })
  /** Settings › Members: last active per person, for admins (it reads every session). */
  api.get('/members/activity', async (c) => {
    if (!atLeast(c.get('user').role, 'admin')) return c.json({ error: 'This needs the admin role' }, 403)
    return c.json<MembersActivity>(await auth.activity())
  })
  /** Settings › Activity: the writes people made, newest first, for admins. */
  api.get('/activity', async (c) => {
    if (!atLeast(c.get('user').role, 'admin')) return c.json({ error: 'This needs the admin role' }, 403)
    return c.json<ActivityResponse>(
      (await general.audit?.list(num(c, 'before', 0) || undefined)) ?? { entries: [], more: false }
    )
  })
  // API tokens: everyone has their own, at most their role; admins also see everyone's and make
  // service tokens. A token can't make or revoke tokens, so a leaked one can't outlive its revocation.
  api.get('/tokens', async (c) => {
    const user = c.get('user')
    const tokens = auth.tokens
    return c.json<ApiTokensResponse>({
      enabled: !!tokens,
      tokens: !tokens ? [] : atLeast(user.role, 'admin') ? await tokens.list() : await tokens.list(user.id),
    })
  })
  api.post('/tokens', async (c) => {
    const user = c.get('user')
    if (!auth.tokens) throw new BadRequest('Sign-in is off (BULLSHIP_AUTH=false), so the API needs no token')
    if (user.token) return c.json({ error: 'Make tokens signed in, not with another token' }, 403)
    const input = await body<Partial<NewApiToken> | null>(c)
    if (!input || typeof input !== 'object') throw new BadRequest('Expected a JSON object')
    if (input.service !== undefined && typeof input.service !== 'boolean')
      throw new BadRequest('service is true or false')
    if (input.service && !atLeast(user.role, 'admin')) return c.json({ error: 'Only admins make service tokens' }, 403)
    const owner = input.service ? null : { id: user.id, name: user.name || user.email, role: user.role }
    return c.json(await auth.tokens.create(input, owner, user.name || user.email), 201)
  })
  api.delete('/tokens/:id', async (c) => {
    const user = c.get('user')
    const found = await auth.tokens?.get(c.req.param('id'))
    if (user.token) return c.json({ error: 'Revoke tokens signed in, not with another token' }, 403)
    if (!found || (found.owner?.id !== user.id && !atLeast(user.role, 'admin')))
      throw new NotFoundError(`Unknown token: ${c.req.param('id')}`)
    await auth.tokens!.revoke(found.id)
    await general.audit?.record({
      ...actor(user),
      action: found.owner ? 'revoke API token' : 'revoke service token',
      detail: found.owner && found.owner.id !== user.id ? `${found.name}, ${found.owner.name}'s` : found.name,
    })
    return c.json({ ok: true })
  })
  // MCP: each tool calls the routes above as the caller, with their token or session, through
  // this same app, so role checks, limits and the activity log apply to agents as to people.
  let self: Hono | undefined
  const asCaller =
    (c: Context<AuthEnv>): ApiCall =>
    async (path, init = {}) => {
      self ??= new Hono().route('/api', api)
      const headers = new Headers({ 'content-type': 'application/json' })
      for (const h of ['authorization', 'cookie']) {
        const v = c.req.header(h)
        if (v) headers.set(h, v)
      }
      const res = await self.fetch(
        new Request(new URL(`/api${path}`, c.req.url), {
          method: init.method ?? 'GET',
          headers,
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
        })
      )
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) throw new ToolError(data.error ?? `Bullship answered ${res.status}`)
      return data
    }
  api.post('/mcp', (c) => mcp(c, asCaller(c)))
  // Stateless: no event stream to open and no session to end.
  api.on(['GET', 'DELETE'], '/mcp', (c) => {
    c.header('Allow', 'POST')
    return c.json({ error: 'Send MCP messages with POST' }, 405)
  })
  /** Settings › Your account: what Better Auth's session doesn't say. */
  api.get('/account', async (c) => {
    const { id } = c.get('user')
    const password = await auth.password(id)
    return c.json({
      hasPassword: !!password,
      passwordChangedAt: password?.changedAt ?? null,
      connected: await auth.connected(id),
    })
  })

  // Alerts: rules per connection, and the destinations every connection's rules send to.
  // Everyone gets their names, for the rule editor; only admins, who manage them, get more of the target.
  api.get('/destinations', async (c) => c.json(await alerts.destinations(atLeast(c.get('user').role, 'admin'))))
  api.put('/destinations/:id', async (c) =>
    c.json(await alerts.updateDestination(c.req.param('id'), await body<Partial<NewDestination>>(c)))
  )
  api.post('/destinations/:id/test', async (c) => c.json(await alerts.testDestination(c.req.param('id'))))
  /** Tests a destination before it is saved; the add dialog enables Add only after this passes. */
  api.post('/alert-destinations/test', async (c) => c.json(await alerts.testUnsaved(await body<NewDestination>(c))))
  api.post('/destinations', async (c) => c.json(await alerts.addDestination(await body<NewDestination>(c)), 201))
  api.delete('/destinations/:id', async (c) => {
    await alerts.removeDestination(c.req.param('id'))
    return c.json({ ok: true })
  })
  const by = (c: Context<AuthEnv>) => c.get('user').name || c.get('user').email
  api.get('/c/:conn/alerts', async (c) => {
    service.assertConnection(c.req.param('conn'))
    if (c.req.query('summary')) return c.json({ firing: await alerts.firingCount(c.req.param('conn')) })
    return c.json(await alerts.list(c.req.param('conn'), atLeast(c.get('user').role, 'admin')))
  })
  api.post('/c/:conn/alerts', async (c) => {
    service.assertConnection(c.req.param('conn'))
    return c.json(await alerts.create(c.req.param('conn'), await body<AlertRuleInput>(c), by(c)), 201)
  })
  /** ?metric&op&window, and the scope as ?scope=queue&queue= | scope=match&pattern= | scope=all. */
  api.get('/c/:conn/alerts/preview', async (c) => {
    service.assertConnection(c.req.param('conn'))
    const kind = c.req.query('scope')
    const scope: AlertScope =
      kind === 'queue'
        ? { kind, queue: c.req.query('queue') ?? '' }
        : kind === 'match'
          ? { kind, pattern: c.req.query('pattern') ?? '' }
          : kind === 'all'
            ? { kind }
            : { kind: 'connection' }
    return c.json(
      await alerts.preview(c.req.param('conn'), {
        metric: c.req.query('metric') as AlertRuleInput['metric'],
        op: (oneOf(c.req.query('op'), ['above', 'below', 'equals'] as const, 'op') ?? 'above') as AlertOperator,
        windowMs: num(c, 'window', 0),
        scope,
      })
    )
  })
  api.post('/c/:conn/alerts/test', async (c) => {
    service.assertConnection(c.req.param('conn'))
    return c.json(await alerts.test(c.req.param('conn'), await body<{ name?: string; destinations?: string[] }>(c)))
  })
  api.get('/c/:conn/alerts/:id', async (c) => c.json(await alerts.detail(c.req.param('conn'), c.req.param('id'))))
  api.put('/c/:conn/alerts/:id', async (c) =>
    c.json(await alerts.update(c.req.param('conn'), c.req.param('id'), await body<AlertRuleInput>(c)))
  )
  api.delete('/c/:conn/alerts/:id', async (c) => {
    await alerts.remove(c.req.param('conn'), c.req.param('id'))
    return c.json({ ok: true })
  })
  /** Body { until: ms } mutes until then; { until: null } unmutes. */
  api.post('/c/:conn/alerts/:id/mute', async (c) => {
    const { until } = await body<{ until?: number | null }>(c)
    return c.json(await alerts.mute(c.req.param('conn'), c.req.param('id'), until ? Number(until) : null, by(c)))
  })
  api.get('/c/:conn/run-times', async (c) => c.json(await service.runTimes(c.req.param('conn'))))
  api.get('/c/:conn/schedulers', async (c) => c.json(await service.allSchedulers(c.req.param('conn'))))
  api.get('/c/:conn/queue-names', async (c) => c.json(await service.listNames(c.req.param('conn'))))
  api.get('/c/:conn/settings/grouping', async (c) => {
    service.assertConnection(c.req.param('conn'))
    return c.json(await service.grouping(c.req.param('conn'), store.grouping(c.req.param('conn'))))
  })
  api.put('/c/:conn/settings/grouping', async (c) => {
    service.assertConnection(c.req.param('conn'))
    const body = await c.req.json().catch(() => {
      throw new BadRequest('Expected a JSON body')
    })
    return c.json(await store.setGrouping(c.req.param('conn'), body))
  })
  return api
}

class BadRequest extends Error {}

/**
 * The job with this id, and its state. Job hashes sit next to the queue's own keys (meta, events,
 * wait…), and BullMQ's getJob loads whatever hash the id names, so a write must first find the id
 * in one of the queue's states: otherwise "remove job meta" would delete the queue's settings.
 */
async function jobIn(queue: Queue, id: string) {
  // Not job.getState(): see QueueService.mutate. The Queue borrows the connection's shared client.
  const state = await jobState(queue.opts.connection as Redis, queue.toKey(''), id)
  if (state === 'unknown') throw new NotFoundError(`Job not found: ${id}`)
  const job = await queue.getJob(id).catch((e: Error) => {
    if (e.message.includes('WRONGTYPE')) return undefined
    // BullMQ parses opts, data and progress as JSON; another tool may have written something else.
    if (e instanceof SyntaxError) throw new UnreadableJob(`BullMQ can't read job ${id}: ${e.message}`)
    throw e
  })
  if (!job) throw new NotFoundError(`Job not found: ${id}`)
  return { job, state }
}

/** A job hash BullMQ can't load or write back, such as one written by another tool. */
class UnreadableJob extends Error {}

/**
 * Refuses writes a browser sends on another site's behalf. A page elsewhere can make the browser
 * POST here (a form, or fetch without CORS), with the session cookie when the site counts as the
 * same site. Such a request names its site in Sec-Fetch-Site and Origin, and a form can only send
 * form or text bodies. So writes must be JSON or bodiless, and when the browser says where they
 * come from, it must be this host. Scripts that send neither header (curl, the bench) are not a
 * browser acting for someone, and pass.
 */
function sameOrigin(url?: string): MiddlewareHandler {
  const pinned = url ? new URL(url).host : undefined
  return async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') return next()
    const type = c.req.header('content-type')
    if (type && !/^application\/json\s*(;|$)/i.test(type))
      return c.json({ error: 'Send JSON, with content-type: application/json' }, 415)
    const site = c.req.header('sec-fetch-site')
    const origin = c.req.header('origin')
    let host: string | undefined
    let forwarded: string | undefined
    if (origin !== undefined) {
      try {
        const o = new URL(origin)
        host = o.host
        // A proxy may list several hosts, or keep the case and default port the browser sent.
        const proxied = c.req.header('x-forwarded-host')?.split(',')[0].trim()
        if (proxied) forwarded = new URL(`${o.protocol}//${proxied}`).host
      } catch {
        forwarded = undefined
      }
    }
    const hosts = [pinned, forwarded, new URL(c.req.url).host]
    if (site === 'cross-site' || site === 'same-site' || (origin !== undefined && !(host && hosts.includes(host))))
      return c.json({ error: 'Cross-site request refused: open Bullship at its own address' }, 403)
    return next()
  }
}

/** Names under these never come from public DNS. */
const PRIVATE_SUFFIX = /\.(localhost|local|internal|home\.arpa)$/

/**
 * Answers only requests for a host name Bullship is meant to be reached at. A page on another
 * site can point its own name at Bullship's address (DNS rebinding); the browser then sends that
 * name as Host, with a matching Origin, and the page can read and write as if it were Bullship's
 * own. So the Host must be one of:
 * - BULLSHIP_URL's host, or one listed in BULLSHIP_ALLOWED_HOSTS (`*` allows any);
 * - an IP address, a name without a dot (`localhost`, or `bullship` on a Docker network), or one
 *   under a suffix public DNS never answers for (.localhost, .local, .internal, .home.arpa):
 *   none of these can be a name the attacker's DNS points at Bullship;
 * - anything, from a BULLSHIP_TRUSTED_PROXIES address: the proxy chose to forward it.
 */
export function allowedHosts(opts: { url?: string; hosts: string[]; trustedProxies: string[] }): MiddlewareHandler {
  const name = (host: string) =>
    host
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/^\[(.*)\]$/, '$1')
      .replace(/\.$/, '')
  const listed = new Set(opts.hosts.map(name))
  if (opts.url) listed.add(name(new URL(opts.url).host))
  const any = listed.has('*')
  const proxies = blockList(opts.trustedProxies)
  const refused = new Set<string>()
  return async (c, next) => {
    const host = c.req.header('host')
    if (any || host === undefined) return next()
    const n = name(host)
    if (listed.has(n) || isIP(n) || !n.includes('.') || PRIVATE_SUFFIX.test(n)) return next()
    const ip = clientIp(c)?.replace(/^::ffff:(?=\d+\.)/, '')
    if (ip && proxies.check(ip, ip.includes(':') ? 'ipv6' : 'ipv4')) return next()
    // Said once per name, so the person who set Bullship up sees what to change.
    if (refused.size < 20 && !refused.has(n)) {
      refused.add(n)
      console.warn(
        `Refused a request for host "${n}": add it to BULLSHIP_ALLOWED_HOSTS, or set BULLSHIP_URL, if Bullship is meant to be reached at it`
      )
    }
    return c.json(
      { error: `Bullship isn't set up to answer at ${n}. Its admin can add it to BULLSHIP_ALLOWED_HOSTS.` },
      421
    )
  }
}

/** BULLSHIP_TRUSTED_PROXIES as a lookup: addresses and CIDRs, IPv4 or IPv6. */
function blockList(entries: string[]): BlockList {
  const list = new BlockList()
  for (const entry of entries) {
    const [address = '', bits] = entry.split('/')
    const type = address.includes(':') ? 'ipv6' : 'ipv4'
    if (bits) list.addSubnet(address, Number(bits), type)
    else list.addAddress(address, type)
  }
  return list
}

/** The address the request came from, when it came over a socket (not in tests). */
function clientIp(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address
  } catch {
    return undefined
  }
}

async function body<T>(c: Context): Promise<T> {
  return (await c.req.json().catch(() => {
    throw new BadRequest('Expected a JSON body')
  })) as T
}

/** A comma-separated query parameter, such as names=a,b. Names are URL-encoded, so commas inside them survive. */
function list(c: Context, name: string): string[] {
  const value = c.req.query(name)
  return value ? value.split(',').map(decodeURIComponent).filter(Boolean) : []
}

/** The jobs list's filter from query parameters (see JobFilter); absent fields are left out. */
function jobFilter(c: Context): JobFilter {
  return jobFilterFrom((k) => c.req.query(k))
}

function jobFilterFrom(get: (key: string) => string | undefined): JobFilter {
  const f: JobFilter = {}
  const n = (key: string) => {
    const v = get(key)
    if (v === undefined || v === '') return undefined
    const x = Number(v)
    if (!Number.isFinite(x)) throw new BadRequest(`${key} must be a number`)
    return x
  }
  const q = get('name')
  if (q) f.q = q.toLowerCase()
  const names = get('names')
  if (names)
    f.names = names
      .split(',')
      .map((n) => {
        try {
          return decodeURIComponent(n)
        } catch {
          throw new BadRequest(`names: ${n} is not URL-encoded`)
        }
      })
      .filter(Boolean)
  const tf = oneOf(get('tf'), ['timestamp', 'processedOn', 'finishedOn'] as const, 'tf')
  const from = n('from')
  const to = n('to')
  if (from !== undefined || to !== undefined) Object.assign(f, { tf: tf ?? 'timestamp', from, to })
  const pmin = n('pmin')
  const pmax = n('pmax')
  if (pmin !== undefined) f.pmin = pmin
  if (pmax !== undefined) f.pmax = pmax
  const att = oneOf(get('att'), ['retried', 'exhausted'] as const, 'att')
  if (att) f.att = att
  const dmin = n('dmin')
  if (dmin !== undefined) f.dmin = dmin
  const err = get('err')
  if (err) f.err = err
  const data = get('data')
  if (data) f.data = data
  for (const k of ['from', 'to'] as const) if (f[k] === undefined) delete f[k]
  return f
}

function num(c: Context, name: string, fallback: number): number {
  const value = Number(c.req.query(name))
  return Number.isFinite(value) && c.req.query(name) !== undefined ? value : fallback
}

/** A whole number from a JSON body, at least min (and at most max); undefined when left out. */
function whole(value: unknown, what: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  // parseExact keeps a number such as 1000.0 or 1e3 as its text.
  const n = Number(isRawNumber(value) ? value.rawJSON : value)
  if (!Number.isInteger(n) || n < min || n > max)
    throw new BadRequest(
      `${what} must be a whole number from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : ' up'}`
    )
  return n
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  if (!value) return undefined
  if ((allowed as readonly string[]).includes(value)) return value as T
  throw new BadRequest(`Unknown ${name}: ${value}`)
}

function parseState(value: string | undefined): JobState {
  if (!value) return 'waiting'
  if ((JOB_STATES as readonly string[]).includes(value)) return value as JobState
  throw new BadRequest(`Unknown state: ${value}`)
}

/** Who an activity log entry is for: their name, and the account id and email that tell people apart. */
function actor(user: User): { who: string; userId?: string; email?: string } {
  if (user.id === 'anonymous') return { who: 'Admin (sign-in off)' }
  return { who: user.name || user.email, userId: user.id, ...(user.email && { email: user.email }) }
}

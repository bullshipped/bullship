import { Hono } from 'hono'
import type { Context } from 'hono'
import type { ConnectionsResponse, HealthResponse, JobState, JobTab, NewConnection } from '@bullship/shared'
import { JOB_SORTS, JOB_STATES, JOB_TABS, QUEUE_FILTERS, QUEUE_SORTS } from '@bullship/shared'
import { ConnectionInputError, type ConnectionStore } from './connections.ts'
import { LIMITS, NotFoundError, type QueueService } from './queues.ts'
import { RedisUnavailableError, type RedisPool } from './redis-pool.ts'
import { SettingsError, type SettingsStore } from './settings.ts'

const RETRYABLE = new Set<JobState>(['failed', 'completed'])

export function createApi(pool: RedisPool, service: QueueService, store: ConnectionStore, settings: SettingsStore) {
  const api = new Hono()

  api.onError((error, c) => {
    if (error instanceof NotFoundError) return c.json({ error: error.message }, 404)
    if (error instanceof BadRequest || error instanceof SettingsError) return c.json({ error: error.message }, 400)
    if (error instanceof ConnectionInputError) return c.json({ error: error.message }, error.status)
    if (error instanceof RedisUnavailableError) {
      c.header('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))))
      return c.json({ error: error.message }, 503)
    }
    console.error(error)
    return c.json({ error: error.message || 'Internal error' }, 500)
  })

  api.get('/health', (c) => {
    const memory = process.memoryUsage()
    const body: HealthResponse = {
      ok: true,
      process: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, uptimeSeconds: Math.round(process.uptime()) },
      redisClients: pool.openClients(),
      caches: service.cacheSizes(),
    }
    return c.json(body)
  })

  api.get('/connections', (c) =>
    c.json<ConnectionsResponse>({ connections: store.list().map((conn) => store.info(conn)), editable: store.editable })
  )

  /** Saves a connection after checking that its Redis answers. */
  api.post('/connections', async (c) => {
    const body = await c.req.json<NewConnection>().catch(() => {
      throw new BadRequest('Expected a JSON body')
    })
    return c.json(store.info(await store.add(body)), 201)
  })

  api.delete('/connections/:id', async (c) => {
    const id = c.req.param('id')
    await store.remove(id)
    service.forgetQueues(id)
    return c.json({ ok: true })
  })

  const q = new Hono()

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
        grouping: settings.grouping(c.req.param('conn')!),
        list: oneOf(c.req.query('list'), ['groups', 'flat', 'auto'] as const, 'list'),
        flipped: list(c, 'flip'),
        expanded: list(c, 'more'),
      })
    )
  )

  q.post('/refresh', (c) => {
    service.forgetQueues(c.req.param('conn')!)
    return c.json({ ok: true })
  })

  q.get('/:queue', async (c) => c.json(await service.queueDetail(c.req.param('conn')!, c.req.param('queue'))))

  q.get('/:queue/jobs', async (c) => {
    const tab = oneOf(c.req.query('tab'), Object.keys(JOB_TABS) as JobTab[], 'tab')
    if (tab) {
      return c.json(
        await service.jobs(c.req.param('conn')!, c.req.param('queue'), {
          tab,
          sort: oneOf(c.req.query('sort'), JOB_SORTS, 'sort'),
          dir: oneOf(c.req.query('dir'), ['asc', 'desc'] as const, 'dir') ?? 'desc',
          start: num(c, 'start', 0),
          pageSize: num(c, 'pageSize', 50),
          name: c.req.query('name') || undefined,
          data: c.req.query('data') || undefined,
          cursor: num(c, 'cursor', 0),
        })
      )
    }
    const state = parseState(c.req.query('state'))
    const name = c.req.query('name')
    const data = c.req.query('data')
    if (name || data) {
      return c.json(
        await service.searchJobs(c.req.param('conn')!, c.req.param('queue'), state, { name, data }, num(c, 'cursor', 0), num(c, 'pageSize', 25))
      )
    }
    return c.json(
      await service.listJobs(c.req.param('conn')!, c.req.param('queue'), state, num(c, 'start', 0), num(c, 'pageSize', 25))
    )
  })

  q.get('/:queue/jobs/:id', async (c) =>
    c.json(await service.jobDetail(c.req.param('conn')!, c.req.param('queue'), c.req.param('id')))
  )

  q.get('/:queue/jobs/:id/logs', async (c) =>
    c.json(
      await service.jobLogs(c.req.param('conn')!, c.req.param('queue'), c.req.param('id'), num(c, 'start', 0), num(c, 'pageSize', 100))
    )
  )

  q.get('/:queue/errors', async (c) => {
    const minutes = Number(c.req.query('minutes'))
    const since = minutes > 0 ? Date.now() - Math.min(minutes, 1440) * 60_000 : undefined
    return c.json(await service.errorGroups(c.req.param('conn')!, c.req.param('queue'), since))
  })

  q.get('/:queue/schedulers', async (c) => c.json(await service.schedulers(c.req.param('conn')!, c.req.param('queue'))))

  // Writes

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
      const job = await queue.getJob(id)
      if (!job) throw new NotFoundError(`Job not found: ${id}`)
      if (action === 'retry') await job.retry((await job.getState()) === 'completed' ? 'completed' : 'failed')
      else if (action === 'promote') await job.promote()
      else await job.remove()
    })
    return c.json({ ok: true })
  })

  /** Bulk retry/promote are batched inside BullMQ's scripts; clean is capped per call. */
  q.post('/:queue/bulk/:action{retry|promote|clean}', async (c) => {
    const state = parseState(c.req.query('state'))
    const action = c.req.param('action')
    const count = await service.mutate(c.req.param('conn')!, c.req.param('queue'), async (queue) => {
      if (action === 'retry') {
        if (!RETRYABLE.has(state)) throw new BadRequest('Only failed or completed jobs can be retried')
        await queue.retryJobs({ state: state as 'failed' | 'completed', count: LIMITS.maxBulk })
        return null
      }
      if (action === 'promote') {
        await queue.promoteJobs({ count: LIMITS.maxBulk })
        return null
      }
      const graceMs = num(c, 'graceMs', 0)
      const removed = await queue.clean(graceMs, LIMITS.maxBulk, state === 'waiting' ? 'wait' : (state as 'failed'))
      return removed.length
    })
    return c.json({ ok: true, removed: count })
  })

  api.route('/c/:conn/queues', q)

  api.get('/c/:conn/queue-names', async (c) => c.json(await service.listNames(c.req.param('conn'))))
  api.get('/c/:conn/settings/grouping', (c) => {
    service.assertConnection(c.req.param('conn'))
    return c.json(settings.grouping(c.req.param('conn')))
  })
  api.put('/c/:conn/settings/grouping', async (c) => {
    service.assertConnection(c.req.param('conn'))
    const body = await c.req.json().catch(() => {
      throw new BadRequest('Expected a JSON body')
    })
    return c.json(settings.setGrouping(c.req.param('conn'), body))
  })
  return api
}

class BadRequest extends Error {}

/** A comma-separated query parameter, such as names=a,b. Names are URL-encoded, so commas inside them survive. */
function list(c: Context, name: string): string[] {
  const value = c.req.query(name)
  return value ? value.split(',').map(decodeURIComponent).filter(Boolean) : []
}

function num(c: Context, name: string, fallback: number): number {
  const value = Number(c.req.query(name))
  return Number.isFinite(value) && c.req.query(name) !== undefined ? value : fallback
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

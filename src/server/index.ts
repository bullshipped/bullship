import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { createApi } from './app.ts'
import { loadConfig } from './config.ts'
import { QueueService } from './queues.ts'
import { RedisPool } from './redis-pool.ts'

const config = loadConfig()
const pool = new RedisPool(config.connections)
const service = new QueueService(pool)

const app = new Hono()
app.route(
  '/api',
  createApi(
    pool,
    service,
    config.connections.map(({ id, name, prefix, url }) => ({ id, name, prefix, host: hostOf(url) }))
  )
)

/** host:port of a Redis URL, never its credentials. */
function hostOf(url: string) {
  try {
    const u = new URL(url)
    return `${u.hostname}:${u.port || 6379}`
  } catch {
    return ''
  }
}

// Serve the built UI from dist/ (run `pnpm build` first). Files are read per request and not
// cached in memory; the OS page cache does that job.
const webRoot = join(import.meta.dirname, '../../dist')
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}
app.get('*', async (c) => {
  if (!existsSync(webRoot)) return c.text('UI not built. Run `pnpm build`.', 404)
  const path = normalize(c.req.path).replace(/^(\.\.[/\\])+/, '')
  const file = join(webRoot, path)
  const target = file.startsWith(webRoot) && extname(file) && existsSync(file) ? file : join(webRoot, 'index.html')
  const body = await readFile(target)
  const immutable = target.includes(`${join(webRoot, 'assets')}`)
  return c.body(body, 200, {
    'content-type': TYPES[extname(target)] ?? 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
})

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`Bullship listening on http://localhost:${info.port}`)
  for (const c of config.connections) console.log(`  connection ${c.id} (prefix "${c.prefix}")`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close()
    pool.close().finally(() => process.exit(0))
  })
}

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { AlertService } from './alerts.ts'
import { createApi } from './app.ts'
import { ConnectionMonitor } from './connection-health.ts'
import { createAuth } from './auth.ts'
import { loadConfig } from './config.ts'
import { ConnectionStore } from './connections.ts'
import { QueueService } from './queues.ts'
import { RedisPool } from './redis-pool.ts'

const config = loadConfig()
const pool = new RedisPool(config.connections)
const service = new QueueService(pool)

const store = new ConnectionStore(config.connections, pool, {
  dataDir: config.dataDir,
  secretKey: config.secretKey,
  editable: config.connectionsEditable,
})

const auth = await createAuth({
  enabled: config.auth,
  dataDir: config.dataDir,
  secret: config.authSecret,
  url: config.url,
})

const alerts = await AlertService.open(pool, service, {
  dataDir: config.dataDir,
  secretKey: config.secretKey,
  url: config.url,
})
alerts.start()
const monitor = new ConnectionMonitor(pool, service)
monitor.start(() => store.list().map((c) => c.id))

const app = new Hono()
app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw))
app.route('/api', createApi(pool, service, store, auth, alerts, monitor, { url: config.url, dataDir: config.dataDir }))

// The built UI: next to the bundled server in dist/public, or apps/web/dist when running from
// source. Files stream from disk (the OS page cache keeps them hot), precompressed when the
// browser accepts brotli or gzip.
const uiRoot = [join(import.meta.dirname, 'public'), join(import.meta.dirname, '../../web/dist')].find((dir) =>
  existsSync(join(dir, 'index.html'))
)
if (uiRoot) {
  const cacheControl = (path: string, c: Context) =>
    c.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
  app.use('*', serveStatic({ root: uiRoot, precompressed: true, onFound: cacheControl }))
  app.get('*', serveStatic({ root: uiRoot, path: 'index.html', precompressed: true, onFound: cacheControl }))
} else {
  app.get('*', (c) => c.text('UI not built. Run `pnpm build`.', 404))
}

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`Bullship listening on http://localhost:${info.port}`)
  for (const c of store.list()) console.log(`  connection ${c.id} (prefix "${c.prefix}")`)
  if (store.list().length === 0) console.log('  no connections yet: add one in the app')
  if (!auth.enabled) console.log('  sign-in is off (BULLSHIP_AUTH=false): everyone who can open Bullship is an admin')
  else if (auth.setup()) console.log('  no accounts yet: the first person to open Bullship creates the admin account')
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close()
    alerts.stop()
    monitor.stop()
    void pool.close().finally(() => process.exit(0))
  })
}

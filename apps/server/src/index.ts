import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import { AlertService } from './alerts.ts'
import { allowedHosts, createApi } from './app.ts'
import { HistoryService } from './history.ts'
import { AuditLog } from './audit.ts'
import { ConnectionMonitor } from './connection-health.ts'
import { createAuth } from './auth.ts'
import { loadConfig } from './config.ts'
import { createMailer } from './mail.ts'
import { blockPrivateAddresses } from './net-guard.ts'
import { ConnectionStore } from './connections.ts'
import { dbFiles, dirFiles, Lease, openPostgres } from './db.ts'
import { QueueService } from './queues.ts'
import { RedactionStore } from './redaction.ts'
import { RedisPool } from './redis-pool.ts'
import { otlpRoute } from './otlp.ts'
import { TraceStore } from './traces.ts'
import { noteWork, startLoadLog } from './load.ts'

// Everything Bullship writes (sessions, password hashes, webhook URLs, the activity log) is for
// its own user only, SQLite's -wal and -shm files included.
process.umask(0o077)
const config = await startup('reading the settings', () => loadConfig())
// With DATABASE_URL everything Bullship keeps is in Postgres, except traces, which stay in the data
// directory: they are recent spans that apps send again, so a container can lose them.
const db = config.databaseUrl
  ? await startup('connecting to PostgreSQL (DATABASE_URL)', () => openPostgres(config.databaseUrl!))
  : undefined
if (!db || (config.tracesToken && !config.tracesInMemory))
  await startup(`opening the data directory ${config.dataDir}`, () => checkDataDir(config.dataDir, !db))
const files = db ? await startup('reading settings from PostgreSQL', () => dbFiles(db)) : dirFiles(config.dataDir)
const lease = await startup('opening the lease table in PostgreSQL', () => Lease.open(db))
/** Where a store lives, for startup errors. */
const where = (file: string) => (db ? `${file.replace(/\.(db|json)$/, '')} in PostgreSQL` : join(config.dataDir, file))
blockPrivateAddresses(config.blockPrivateAddresses)
const mail = createMailer(config.smtpUrl, config.smtpFrom)
const pool = new RedisPool(config.connections)
const redaction = await startup(`reading ${where('redaction.json')}`, () => RedactionStore.open(files))
const service = new QueueService(pool, redaction)

const store = await startup(`reading ${where('connections.json')}`, () =>
  ConnectionStore.open(config.connections, pool, {
    files,
    secretKey: config.secretKey,
    editable: config.connectionsEditable,
  })
)

const audit = await startup(`opening ${where('audit.db')}`, () => AuditLog.open(config.dataDir, db))
const auth = await startup(`opening ${where('auth.db')}`, () =>
  createAuth({
    enabled: config.auth,
    viewerOnly: config.viewerOnly,
    dataDir: config.dataDir,
    db,
    files,
    secret: config.authSecret,
    url: config.url,
    trustedProxies: config.trustedProxies,
    mail,
    apiToken: config.apiToken,
    admin: config.admin,
    providers: config.providers,
    // Joining, connecting and disconnecting Google or GitHub, in Settings › Activity.
    activity: (entry) => audit.record(entry),
  })
)

const alerts = await startup(`opening ${where('alerts.db')}`, () =>
  AlertService.open(pool, service, {
    dataDir: config.dataDir,
    db,
    files,
    lease,
    secretKey: config.secretKey,
    url: config.url,
    mail,
  })
)
alerts.start()
const history = config.historyDays
  ? await startup(`opening ${where('history.db')}`, () =>
      HistoryService.open(service, {
        dataDir: config.dataDir,
        db,
        lease,
        keepDays: config.historyDays,
        intervalMs: config.historyIntervalSec * 1000,
      })
    )
  : undefined
history?.start(() => store.list().map((c) => c.id))
const traces = config.tracesToken
  ? await startup(
      config.tracesInMemory ? 'opening traces in memory' : `opening ${join(config.dataDir, 'traces.db')}`,
      () =>
        TraceStore.open({
          dataDir: config.dataDir,
          inMemory: config.tracesInMemory,
          rules: () => redaction.rules(),
          keepDays: config.tracesDays,
          maxBytes: config.tracesMaxMb * 1024 * 1024,
        })
    )
  : undefined
traces?.start()
startLoadLog({
  always: config.logLoad,
  extra: () =>
    traces
      ? `${config.tracesInMemory ? 'traces in memory' : 'traces.db'} ${Math.round(traces.size().bytes / 1_048_576)} MB`
      : '',
})
const monitor = new ConnectionMonitor(pool, service)
monitor.start(() => store.list().map((c) => c.id))
// With Postgres, other instances change saved connections and redaction too: pick their changes up
// within SYNC_MS, the same 2 s that searches and sorts are shared for, so no instance shows a field
// longer than that after another was told to hide it.
const SYNC_MS = 2_000
let syncing = false
const sync = async () => {
  if (syncing) return
  syncing = true
  try {
    for (const id of await store.refresh()) {
      service.forgetQueues(id)
      monitor.forget(id)
    }
    if (await redaction.refresh()) for (const c of store.list()) service.forgetQueues(c.id)
  } catch (error) {
    // A damaged row keeps the settings already in force, redaction included.
    console.error(`Reading connections and redaction from PostgreSQL failed: ${(error as Error).message}`)
  } finally {
    syncing = false
  }
}
const syncTimer = db ? setInterval(() => void sync(), SYNC_MS) : undefined
syncTimer?.unref()

// The built UI: next to the bundled server in dist/public, or apps/web/dist when running from
// source. Files stream from disk (the OS page cache keeps them hot), precompressed when the
// browser accepts brotli or gzip.
const uiRoot = [join(import.meta.dirname, 'public'), join(import.meta.dirname, '../../web/dist')].find((dir) =>
  existsSync(join(dir, 'index.html'))
)

// The page may run only its own scripts (and index.html's inline theme script, by hash), load
// nothing from elsewhere, and not be framed, so another site can't overlay it to steer clicks.
const inlineScripts = uiRoot
  ? [...readFileSync(join(uiRoot, 'index.html'), 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`
    )
  : []

const app = new Hono()
// Time per route for the load line (see load.ts): the route's pattern, so ids don't split it.
app.use('*', async (c, next) => {
  const t0 = performance.now()
  await next()
  // After next(), the pattern of the handler that answered, such as /api/c/:conn/q/:queue/errors.
  noteWork(`${c.req.method} ${c.req.routePath}`, performance.now() - t0)
})
if (config.logRequests)
  app.use('*', async (c, next) => {
    const t0 = performance.now()
    await next()
    console.log(
      `${new Date().toISOString()} ${c.req.method} ${c.req.path} ${c.res.status} ${Math.round(performance.now() - t0)}ms`
    )
  })
app.use('*', allowedHosts({ url: config.url, hosts: config.allowedHosts, trustedProxies: config.trustedProxies }))
app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", ...inlineScripts],
      // React sets style attributes for sizes and colors.
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
    },
    xFrameOptions: 'DENY',
    // HSTS only when Bullship knows it is served over https, and only for its own host.
    strictTransportSecurity: config.url?.startsWith('https://') ? 'max-age=31536000' : false,
  })
)
app.route(
  '/api',
  createApi(pool, service, store, auth, alerts, monitor, {
    url: config.url,
    dataDir: config.dataDir,
    audit,
    email: !!mail,
    trustedProxies: config.trustedProxies,
    metricsToken: config.metricsToken,
    history,
    traces,
  })
)
// Spans from apps' OpenTelemetry exporters, outside /api: exporters add /v1/traces to the base URL.
if (traces) app.route('/otlp', otlpRoute(traces, config.tracesToken!))

// The app's page answers every other path, so without these, clients probing for OAuth metadata
// (/.well-known/oauth-protected-resource) or llms.txt would get HTML with a 200 and misread it.
for (const path of ['/.well-known/*', '/llms.txt', '/llms-full.txt'])
  app.get(path, (c) => c.json({ error: 'Not found' }, 404))

if (uiRoot) {
  const cacheControl = (path: string, c: Context) =>
    c.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
  app.use('*', serveStatic({ root: uiRoot, precompressed: true, onFound: cacheControl }))
  app.get('*', serveStatic({ root: uiRoot, path: 'index.html', precompressed: true, onFound: cacheControl }))
} else {
  app.get('*', (c) => c.text('UI not built. Run `pnpm build`.', 404))
}

const noAccounts = await auth.setup()
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`Bullship listening on http://localhost:${info.port}`)
  for (const c of store.list()) console.log(`  connection ${c.id} (prefix "${c.prefix}")`)
  if (store.list().length === 0) console.log('  no connections yet: add one in the app')
  if (config.blockPrivateAddresses)
    console.log('  connections and alert destinations added in the app may not reach private or local addresses')
  if (config.viewerOnly)
    console.log(
      '  sign-in is off (BULLSHIP_AUTH=viewer): everyone who can open Bullship is a viewer and changes nothing'
    )
  else if (!auth.enabled)
    console.log('  sign-in is off (BULLSHIP_AUTH=false): everyone who can open Bullship is an admin')
  else if (noAccounts) console.log('  no accounts yet: the first person to open Bullship creates the admin account')
  if (db) console.log('  accounts, alerts and history are kept in PostgreSQL (DATABASE_URL)')
  if (config.apiToken)
    console.log(
      auth.enabled
        ? `  BULLSHIP_API_TOKEN is ${config.apiToken.role === 'viewer' ? 'a viewer' : 'an operator'} token for the API and MCP`
        : '  BULLSHIP_API_TOKEN is not needed with sign-in off, and is ignored'
    )
  if (traces)
    console.log(
      `  receiving traces at /otlp/v1/traces, kept ${config.tracesDays} days, up to ${config.tracesMaxMb} MB` +
        (config.tracesInMemory ? ' in memory: they start empty at every restart' : '')
    )
  if (mail && !auth.reset && auth.enabled)
    console.log('  password reset by email is off: set BULLSHIP_URL so reset links point at this server')
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close()
    clearInterval(syncTimer)
    alerts.stop()
    traces?.stop()
    monitor.stop()
    // The minute in progress is written, and the lease freed so another instance takes over at once.
    void Promise.allSettled([history?.stop(), lease.release()])
      .then(() => Promise.allSettled([pool.close(), db?.close()]))
      .finally(() => process.exit(0))
  })
}

/**
 * Runs one startup step. A failure stops Bullship with one line saying what it was doing and the
 * cause, instead of a stack trace through the bundle.
 */
async function startup<T>(what: string, step: () => T | Promise<T>): Promise<T> {
  try {
    return await step()
  } catch (error) {
    const message = (error as Error).message || String(error)
    console.error(`Bullship could not start: ${what} failed: ${message}`)
    if (/\.db\b/.test(what))
      console.error(
        '  The file may be damaged. Restore it from a backup, or move it aside and start again (its data will be gone).'
      )
    else if (what.includes('connections.json'))
      console.error(
        '  Fix the file, or move it aside and start again: connections added in the app will be gone; environment ones are kept.'
      )
    process.exit(1)
  }
}

/**
 * Bullship's accounts and alerts live in the data directory, so it must be writable. In a
 * container, a data directory that isn't a mounted volume is lost with the container, and with it
 * the accounts: the next visitor could then create the admin account again. Say so at start.
 */
function checkDataDir(dir: string, keepsAccounts = true) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    accessSync(dir, constants.R_OK | constants.W_OK)
  } catch {
    const uid = process.getuid?.()
    throw new Error(
      `it is not writable by this process${uid === undefined ? '' : ` (uid ${uid})`}. ` +
        `Make it writable, for example \`chown -R ${uid ?? 1000} ${dir}\` on the host, or use a named volume.`
    )
  }
  // Files from before the umask above, or copied in by hand, become owner-only too.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name)
    if (entry.isFile() && statSync(file).mode & 0o077) chmodSync(file, 0o600)
  }
  if (statSync(dir).mode & 0o077)
    console.warn(
      `WARNING: other users on this machine can open ${dir}. Bullship's files in it are readable only by ` +
        `its own user, but make the directory private too: chmod 700 ${dir}`
    )
  if (keepsAccounts && existsSync('/.dockerenv') && statSync(dir).dev === statSync(dirname(dir)).dev)
    console.warn(
      `WARNING: ${dir} is inside this container, not on a volume. Accounts, saved connections and alerts ` +
        `will be lost when the container is removed or upgraded, and the next visitor could create the admin ` +
        `account again. Run it with a volume: docker run -v bullship-data:${dir} …`
    )
}

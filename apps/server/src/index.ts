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
import { QueueService } from './queues.ts'
import { RedactionStore } from './redaction.ts'
import { RedisPool } from './redis-pool.ts'
import { otlpRoute } from './otlp.ts'
import { TraceStore } from './traces.ts'

// Everything Bullship writes (sessions, password hashes, webhook URLs, the activity log) is for
// its own user only, SQLite's -wal and -shm files included.
process.umask(0o077)
const config = await startup('reading the settings', () => loadConfig())
await startup(`opening the data directory ${config.dataDir}`, () => checkDataDir(config.dataDir))
blockPrivateAddresses(config.blockPrivateAddresses)
const mail = createMailer(config.smtpUrl, config.smtpFrom)
const pool = new RedisPool(config.connections)
const redaction = await startup(
  `reading ${join(config.dataDir, 'redaction.json')}`,
  () => new RedactionStore(config.dataDir)
)
const service = new QueueService(pool, redaction)

const store = await startup(
  `reading ${join(config.dataDir, 'connections.json')}`,
  () =>
    new ConnectionStore(config.connections, pool, {
      dataDir: config.dataDir,
      secretKey: config.secretKey,
      editable: config.connectionsEditable,
    })
)

const auth = await startup(`opening ${join(config.dataDir, 'auth.db')}`, () =>
  createAuth({
    enabled: config.auth,
    viewerOnly: config.viewerOnly,
    dataDir: config.dataDir,
    secret: config.authSecret,
    url: config.url,
    trustedProxies: config.trustedProxies,
    mail,
    apiToken: config.apiToken,
  })
)

const alerts = await startup(`opening ${join(config.dataDir, 'alerts.db')}`, () =>
  AlertService.open(pool, service, {
    dataDir: config.dataDir,
    secretKey: config.secretKey,
    url: config.url,
    mail,
  })
)
const audit = await startup(`opening ${join(config.dataDir, 'audit.db')}`, () => AuditLog.open(config.dataDir))
alerts.start()
const history = config.historyDays
  ? await startup(`opening ${join(config.dataDir, 'history.db')}`, () =>
      HistoryService.open(service, {
        dataDir: config.dataDir,
        keepDays: config.historyDays,
        intervalMs: config.historyIntervalSec * 1000,
      })
    )
  : undefined
history?.start(() => store.list().map((c) => c.id))
const traces = config.tracesToken
  ? await startup(`opening ${join(config.dataDir, 'traces.db')}`, () =>
      TraceStore.open({
        dataDir: config.dataDir,
        rules: () => redaction.rules(),
        keepDays: config.tracesDays,
        maxBytes: config.tracesMaxMb * 1024 * 1024,
      })
    )
  : undefined
traces?.start()
const monitor = new ConnectionMonitor(pool, service)
monitor.start(() => store.list().map((c) => c.id))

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
  else if (auth.setup()) console.log('  no accounts yet: the first person to open Bullship creates the admin account')
  if (config.apiToken)
    console.log(
      auth.enabled
        ? `  BULLSHIP_API_TOKEN is ${config.apiToken.role === 'viewer' ? 'a viewer' : 'an operator'} token for the API and MCP`
        : '  BULLSHIP_API_TOKEN is not needed with sign-in off, and is ignored'
    )
  if (traces)
    console.log(`  receiving traces at /otlp/v1/traces, kept ${config.tracesDays} days, up to ${config.tracesMaxMb} MB`)
  if (mail && !auth.reset && auth.enabled)
    console.log('  password reset by email is off: set BULLSHIP_URL so reset links point at this server')
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close()
    alerts.stop()
    history?.stop()
    traces?.stop()
    monitor.stop()
    void pool.close().finally(() => process.exit(0))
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
function checkDataDir(dir: string) {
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
  if (existsSync('/.dockerenv') && statSync(dir).dev === statSync(dirname(dir)).dev)
    console.warn(
      `WARNING: ${dir} is inside this container, not on a volume. Accounts, saved connections and alerts ` +
        `will be lost when the container is removed or upgraded, and the next visitor could create the admin ` +
        `account again. Run it with a volume: docker run -v bullship-data:${dir} …`
    )
}

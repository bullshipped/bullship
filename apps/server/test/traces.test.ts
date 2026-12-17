// Traces end to end, against a real Redis (REDIS_URL): an app traced with the OpenTelemetry SDK and
// bullmq-otel adds a job in an HTTP request, a worker runs it twice with a database call that fails,
// and the official OTLP exporters (protobuf and JSON) send the spans to Bullship's receiver. The job
// page's API then shows the request, the job's attempts and the failing call, redacted.
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { after, test } from 'node:test'
import { serve } from '@hono/node-server'
import { context, propagation, SpanKind, SpanStatusCode, type Context, type Tracer } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPTraceExporter as JsonExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { OTLPTraceExporter as ProtoExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { Queue, Worker, type Job } from 'bullmq'
import { BullMQOtel, BullMQOTelSpan } from 'bullmq-otel'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import { REDACTED, type JobDetail, type JobTraceResponse } from '@bullship/shared'
import { AlertService } from '../src/alerts.ts'
import { createApi } from '../src/app.ts'
import { createAuth } from '../src/auth.ts'
import { ConnectionMonitor } from '../src/connection-health.ts'
import { ConnectionStore } from '../src/connections.ts'
import { otlpRoute } from '../src/otlp.ts'
import { QueueService } from '../src/queues.ts'
import { RedactionStore } from '../src/redaction.ts'
import { RedisPool } from '../src/redis-pool.ts'
import { PENDING_MS, TRACE_SPANS_MAX, TraceStore } from '../src/traces.ts'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const prefix = `bstrace${process.pid}`
const TOKEN = 'test-traces-token-0123456789abcdef'
const redis = new Redis(url, { maxRetriesPerRequest: null })
const dataDir = mkdtempSync(join(tmpdir(), 'bullship-traces-'))
const conns = [{ id: 't', name: 'Test', url, prefix }]
const pool = new RedisPool(conns)
const redaction = new RedactionStore()
const service = new QueueService(pool, redaction)
const traces = await TraceStore.open({ dataDir, rules: () => redaction.rules(), keepDays: 7, maxBytes: 64 << 20 })
const app = new Hono()
app.route(
  '/api',
  createApi(
    pool,
    service,
    await ConnectionStore.open(conns, pool, { dataDir, editable: false }),
    await createAuth({ enabled: false, dataDir }),
    await AlertService.open(pool, service, { dataDir }),
    new ConnectionMonitor(pool, service),
    { dataDir, traces }
  )
)
app.route('/otlp', otlpRoute(traces, TOKEN))
let server!: ReturnType<typeof serve>
const port = await new Promise<number>((resolve) => {
  server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve((info as AddressInfo).port))
})
const base = `http://127.0.0.1:${port}`

// The app's OpenTelemetry setup, as its docs describe: W3C context, async context, OTLP exporter.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
propagation.setGlobalPropagator(new W3CTraceContextPropagator())
const exporterOpts = { url: `${base}/otlp/v1/traces`, headers: { Authorization: `Bearer ${TOKEN}` } }
const provider = (service: string, json = false) =>
  new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': service }),
    spanProcessors: [
      new SimpleSpanProcessor({ exporter: json ? new JsonExporter(exporterOpts) : new ProtoExporter(exporterOpts) }),
    ],
  })
// Two services in one process: each gets its own provider, so BullMQ's spans go through it.
const apiProvider = provider('api')
const workerProvider = provider('worker', true)
const apiTracer = apiProvider.getTracer('api')
const workerTracer = workerProvider.getTracer('worker')
function telemetry(tracer: Tracer) {
  const t = new BullMQOtel({ tracerName: 'bullmq' })
  t.tracer = {
    startSpan: (name: string, options: object, ctx: Context) =>
      new BullMQOTelSpan(tracer.startSpan(name, options, ctx)),
  } as unknown as BullMQOtel['tracer']
  return t
}
const queues: Array<{ close(): Promise<void> }> = []

after(async () => {
  await Promise.all(queues.map((q) => q.close()))
  await Promise.all([apiProvider.shutdown(), workerProvider.shutdown()])
  server.close()
  traces.stop()
  const keys = await redis.keys(`${prefix}:*`)
  if (keys.length) await redis.del(...keys)
  await pool.close()
  await redis.quit()
  rmSync(dataDir, { recursive: true, force: true })
})

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${base}/api/c/t/queues${path}`, { headers: { origin: base } })
  assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`)
  return (await res.json()) as T
}

/** The worker's calls, as a database client's instrumentation would record them. */
function call(tracer: Tracer, name: string, attrs: Record<string, string>, fail?: string) {
  return tracer.startActiveSpan(name, { kind: SpanKind.CLIENT, attributes: attrs }, (span) => {
    if (fail) span.setStatus({ code: SpanStatusCode.ERROR, message: fail })
    span.end()
  })
}

async function finished(queue: Queue, id: string, state = 'failed') {
  for (let i = 0; i < 200; i++) {
    const job = await queue.getJob(id)
    if (job && (await job.getState()) === state) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`job ${id} is not ${state}`)
}

test('shows the request that added a job, each attempt and the failing call, with secrets hidden', async () => {
  const connection = { host: new URL(url).hostname, port: Number(new URL(url).port || 6379) }
  const queue = new Queue('invoices', { connection, prefix, telemetry: telemetry(apiTracer) })
  queues.push(queue)

  // One request adds two jobs: the page for one of them leaves the other's spans out.
  const [job, sibling] = await apiTracer.startActiveSpan(
    'POST /api/invoices',
    { kind: SpanKind.SERVER },
    async (span) => {
      span.setAttribute('http.request.header.authorization', 'Bearer request-secret-1')
      const jobs = [
        await queue.add('send', { to: 'a', password: 'hunter2' }, { attempts: 2 }),
        await queue.add('send', { to: 'b' }, { attempts: 1 }),
      ]
      span.end()
      return jobs
    }
  )

  const worker = new Worker(
    'invoices',
    async (j: Job) => {
      call(workerTracer, 'SELECT customers', { 'db.system': 'postgresql' })
      if (j.id === job.id)
        call(
          workerTracer,
          'UPDATE invoices',
          { 'db.statement': "UPDATE invoices SET token = 'stmt-secret-2' WHERE id = 1", 'app.customer': 'acme' },
          'canceling statement due to statement timeout'
        )
      if (j.id === job.id) throw new Error('canceling statement due to statement timeout')
    },
    { connection, prefix, telemetry: telemetry(workerTracer) }
  )
  queues.push(worker)
  await finished(queue, job.id!)
  await finished(queue, sibling.id!, 'completed')
  await Promise.all([apiProvider.forceFlush(), workerProvider.forceFlush()])

  const detail = await get<JobDetail>(`/invoices/jobs/${job.id}`)
  assert.ok(detail.trace, 'traces are on, so the job has a summary')
  assert.match(detail.trace.traceId ?? '', /^[0-9a-f]{32}$/)
  assert.equal(detail.trace.services, 2)
  assert.equal(detail.trace.culprit?.name, 'UPDATE invoices')
  assert.equal(detail.trace.culprit?.error, true)
  assert.equal(detail.trace.culprit?.message, 'canceling statement due to statement timeout')

  const view = await get<JobTraceResponse>(`/invoices/jobs/${job.id}/trace`)
  assert.equal(view.spans.length, detail.trace.spans)
  const names = view.spans.map((s) => `${'  '.repeat(s.depth)}${s.name}`)
  // The request at the top, then this job's add and both attempts below it, each with its calls.
  assert.equal(names[0], 'POST /api/invoices')
  assert.equal(view.spans.filter((s) => s.job === 'process').length, 2, names.join('\n'))
  assert.equal(view.spans.filter((s) => s.job === 'add').length, 1, names.join('\n'))
  assert.equal(view.spans.filter((s) => s.name === 'UPDATE invoices').length, 2)
  const add = view.spans.find((s) => s.job === 'add')!
  for (const p of view.spans.filter((s) => s.job === 'process')) assert.equal(p.parent, add.id)
  assert.ok(view.hidden > 0, 'the sibling job’s spans are left out')
  const siblingAttr = view.spans
    .flatMap((s) => s.attributes)
    .find(([k, v]) => k === 'bullmq.job.id' && v === sibling.id)
  assert.equal(siblingAttr, undefined)

  const update = view.spans.find((s) => s.name === 'UPDATE invoices')!
  const attr = (s: typeof update, k: string) => s.attributes.find(([key]) => key === k)?.[1]
  assert.equal(update.service, 'worker')
  assert.equal(update.error, true)
  assert.equal(attr(update, 'db.statement'), `UPDATE invoices SET token = '${REDACTED}' WHERE id = 1`)
  assert.equal(attr(view.spans[0], 'http.request.header.authorization'), REDACTED)
  // Secrets never reach the disk, not only the page.
  for (const file of readdirSync(dataDir).filter((f) => f.startsWith('traces.db'))) {
    const raw = readFileSync(join(dataDir, file)).toString('latin1')
    for (const secret of ['request-secret-1', 'stmt-secret-2', 'hunter2'])
      assert.ok(!raw.includes(secret), `${secret} in ${file}`)
  }

  // An agent asking get_job for the trace gets the same spans as lines, and the failed calls' attributes.
  const res = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_job', arguments: { queue: 'invoices', id: job.id, trace: true } },
    }),
  })
  const mcp = JSON.parse(((await res.json()) as any).result.content[0].text).trace
  assert.deepEqual(
    mcp.spans.map((l: string) => l.split(' · ')[0]),
    names
  )
  assert.equal(mcp.spans.filter((l: string) => l.includes(' · attempt')).length, 2)
  assert.ok(
    mcp.spans.some((l: string) => /^ {6}UPDATE invoices · worker · \+.* · FAILED: canceling statement/.test(l)),
    mcp.spans.join('\n')
  )
  const updates = mcp.details.filter((d: any) => d.span.startsWith('UPDATE invoices'))
  assert.equal(updates.length, 2, 'both attempts’ failed calls have details')
  assert.equal(updates[0].attributes['db.statement'], `UPDATE invoices SET token = '${REDACTED}' WHERE id = 1`)
  assert.ok(
    mcp.details.every((d: any) => d.span.startsWith('UPDATE invoices')),
    'calls that went well, and the attempts whose stack attemptList has, are lines only'
  )

  // A field hidden later is hidden in spans stored before.
  assert.equal(attr(update, 'app.customer'), 'acme')
  redaction.set({ defaults: true, fields: ['customer'] })
  const again = await get<JobTraceResponse>(`/invoices/jobs/${job.id}/trace`)
  assert.equal(
    attr(
      again.spans.find((s) => s.name === 'UPDATE invoices')!,
      'app.customer'
    ),
    REDACTED
  )
  redaction.set({ defaults: true, fields: [] })
})

test('finds a job traced only by its worker, which starts a trace per attempt', async () => {
  const connection = { host: new URL(url).hostname, port: Number(new URL(url).port || 6379) }
  const queue = new Queue('plain', { connection, prefix })
  queues.push(queue)
  const job = await queue.add('x', {}, { attempts: 2 })
  const worker = new Worker(
    'plain',
    async () => {
      call(workerTracer, 'GET api.example.com', {})
      throw new Error('boom')
    },
    { connection, prefix, telemetry: telemetry(workerTracer) }
  )
  queues.push(worker)
  await finished(queue, job.id!)
  await workerProvider.forceFlush()
  const detail = await get<JobDetail>(`/plain/jobs/${job.id}`)
  assert.equal(detail.trace?.traceId, undefined, 'the producer had no telemetry')
  const view = await get<JobTraceResponse>(`/plain/jobs/${job.id}/trace`)
  assert.equal(view.traceIds.length, 2)
  assert.equal(view.spans.filter((s) => s.job === 'process').length, 2)
  assert.equal(view.spans.filter((s) => s.name === 'GET api.example.com').length, 2)
})

test('the receiver needs the token, refuses oversized bodies, and keeps only traces that reach BullMQ', async () => {
  const send = (body: string | Buffer, headers: Record<string, string>) =>
    fetch(`${base}/otlp/v1/traces`, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', ...headers },
    })
  const otlp = (traceId: string, attrs: Array<{ key: string; value: { stringValue: string } }>) =>
    JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId,
                  spanId: '1111111111111111',
                  name: 'GET /health',
                  kind: 2,
                  startTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
                  endTimeUnixNano: String(BigInt(Date.now() + 3) * 1_000_000n),
                  attributes: attrs,
                },
              ],
            },
          ],
        },
      ],
    })
  const plain = otlp('ab'.repeat(16), [])
  assert.equal((await send(plain, {})).status, 401)
  assert.equal((await send(plain, { authorization: 'Bearer wrong-token' })).status, 401)
  assert.equal((await send(plain, { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/plain' })).status, 415)
  const big = await send('x'.repeat(5 << 20), { authorization: `Bearer ${TOKEN}` })
  assert.equal(big.status, 413)
  // A gzip bomb is refused once it unpacks past the limit, without unpacking the rest.
  const bomb = gzipSync(Buffer.alloc(64 << 20))
  assert.equal((await send(bomb, { authorization: `Bearer ${TOKEN}`, 'content-encoding': 'gzip' })).status, 413)
  assert.equal((await send('{nope', { authorization: `Bearer ${TOKEN}` })).status, 400)
  // A small gzipped body of millions of empty attributes is refused as it is read, not built in memory.
  const field = (n: number, b: Buffer) => Buffer.concat([Buffer.from([(n << 3) | 2, ...varint(b.length)]), b])
  const varint = (n: number) => {
    const out: number[] = []
    for (; n > 127; n = Math.floor(n / 128)) out.push((n & 127) | 128)
    return [...out, n]
  }
  const flood = (attrs: number) =>
    gzipSync(
      field(
        1,
        field(
          2,
          field(
            2,
            Buffer.concat([
              field(1, Buffer.alloc(16, 0xab)),
              field(2, Buffer.alloc(8, 0xcd)),
              Buffer.alloc(attrs * 2).fill(Buffer.from([0x4a, 0x00])),
            ])
          )
        )
      )
    )
  const proto = {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/x-protobuf',
    'content-encoding': 'gzip',
  }
  assert.equal((await send(flood(7_000_000), proto)).status, 413)
  assert.equal((await send(flood(100_000), proto)).status, 200)
  const jsonFlood = `{"resourceSpans":[{"scopeSpans":[{"spans":[{"attributes":[${Array(600_000).fill('{}').join(',')}]}]}]}]}`
  assert.equal(
    (await send(gzipSync(jsonFlood), { authorization: `Bearer ${TOKEN}`, 'content-encoding': 'gzip' })).status,
    413
  )

  // Earlier tests' workers left stalled-check traces waiting; drop them so the count starts clean.
  await traces.prune(Date.now() + PENDING_MS + 1000)
  const before = traces.size().traces
  const ok = await send(gzipSync(plain), { authorization: `Bearer ${TOKEN}`, 'content-encoding': 'gzip' })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), {})
  // A worker's stalled check names a queue but no job, so its trace is dropped like any other.
  const housekeeping = otlp('ef'.repeat(16), [{ key: 'bullmq.queue.name', value: { stringValue: 'elsewhere' } }])
  assert.equal((await send(housekeeping, { authorization: `Bearer ${TOKEN}` })).status, 200)
  const bullmq = otlp('cd'.repeat(16), [
    { key: 'bullmq.queue.name', value: { stringValue: 'elsewhere' } },
    { key: 'bullmq.job.id', value: { stringValue: '1' } },
  ])
  assert.equal((await send(bullmq, { authorization: `Bearer ${TOKEN}` })).status, 200)
  assert.equal(traces.size().traces, before + 3)
  // Traces without a job's span are dropped once they have waited long enough; the job's stays.
  await traces.prune(Date.now() + PENDING_MS + 1000)
  assert.equal(traces.size().traces, before + 1)
})

test('a job with its own trace never shows spans of a job with the same queue and id on another Redis', async () => {
  const now = BigInt(Date.now()) * 1_000_000n
  const span = (traceId: string, spanId: string, name: string) => ({
    traceId,
    spanId,
    name,
    kind: 5,
    startTimeUnixNano: String(now),
    endTimeUnixNano: String(now + 5_000_000n),
    attributes: [
      { key: 'bullmq.queue.name', value: { stringValue: 'twin' } },
      { key: 'bullmq.queue.operation', value: { stringValue: 'process' } },
      { key: 'bullmq.job.id', value: { stringValue: '7' } },
    ],
  })
  const mine = 'a1'.repeat(16)
  const other = 'b2'.repeat(16)
  const res = await fetch(`${base}/otlp/v1/traces`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            { spans: [span(mine, '1'.repeat(16), 'process mine'), span(other, '2'.repeat(16), 'process other')] },
          ],
        },
      ],
    }),
  })
  assert.equal(res.status, 200)
  const traceparent = `00-${mine}-${'3'.repeat(16)}-01`
  await redis.hset(`${prefix}:twin:7`, {
    name: 'x',
    data: '{}',
    opts: JSON.stringify({ tm: JSON.stringify({ traceparent }) }),
    timestamp: String(Date.now()),
  })
  const view = await get<JobTraceResponse>('/twin/jobs/7/trace')
  assert.deepEqual(view.traceIds, [mine])
  assert.deepEqual(
    view.spans.map((s) => s.name),
    ['process mine']
  )
})

test('a job that makes more calls than a trace keeps still shows its attempt, and says how many spans were not kept', async () => {
  // A batching exporter, as apps use: spans go out as they end, so the attempt comes after its calls.
  const batched = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'importer' }),
    spanProcessors: [new BatchSpanProcessor({ exporter: new ProtoExporter(exporterOpts), maxQueueSize: 10_000 })],
  })
  const tracer = batched.getTracer('importer')
  const connection = { host: new URL(url).hostname, port: Number(new URL(url).port || 6379) }
  const queue = new Queue('imports', { connection, prefix })
  queues.push(queue)
  const calls = TRACE_SPANS_MAX + 100
  const job = await queue.add('import', {})
  const worker = new Worker(
    'imports',
    async () => {
      for (let i = 0; i < calls; i++) call(tracer, 'INSERT rows', { 'db.system': 'postgresql' })
    },
    { connection, prefix, telemetry: telemetry(tracer) }
  )
  queues.push(worker)
  await finished(queue, job.id!, 'completed')
  await batched.shutdown()

  const detail = await get<JobDetail>(`/imports/jobs/${job.id}`)
  assert.ok(detail.trace?.spans, 'the job page finds the trace')
  const view = await get<JobTraceResponse>(`/imports/jobs/${job.id}/trace`)
  assert.equal(view.spans.filter((s) => s.job === 'process').length, 1)
  const kept = view.spans.length + view.hidden
  // The calls stop at the limit; only the job's own spans go past it.
  assert.ok(kept >= TRACE_SPANS_MAX && kept <= TRACE_SPANS_MAX + 5, `kept ${kept}`)
  assert.ok(view.dropped >= 100 && view.dropped <= 105, `dropped ${view.dropped}`)
})

test('a scheduled job shows only the spans of its own attempt when another connection ran a job with the same id', async () => {
  // Prod and staging run the same job scheduler, so their jobs share queue name and id, and
  // neither has a trace of its own: each attempt is found by when it started.
  const send = async (traceId: string, service: string, started: number, failed: boolean) => {
    const ns = (ms: number) => String(BigInt(ms) * 1_000_000n)
    const job = (k: string, v: string) => ({ key: k, value: { stringValue: v } })
    const res = await fetch(`${base}/otlp/v1/traces`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: [job('service.name', service)] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: '1'.repeat(16),
                    name: 'process nightly',
                    kind: 5,
                    startTimeUnixNano: ns(started),
                    endTimeUnixNano: ns(started + 40),
                    attributes: [
                      job('bullmq.queue.name', 'nightly'),
                      job('bullmq.queue.operation', 'process'),
                      job('bullmq.job.id', 'repeat:reports:1'),
                      { key: 'bullmq.job.processed.timestamp', value: { intValue: String(started) } },
                    ],
                  },
                  {
                    traceId,
                    spanId: '2'.repeat(16),
                    parentSpanId: '1'.repeat(16),
                    name: `SELECT ${service}`,
                    kind: 3,
                    startTimeUnixNano: ns(started + 5),
                    endTimeUnixNano: ns(started + 30),
                    status: failed ? { code: 2, message: 'relation does not exist' } : {},
                  },
                ],
              },
            ],
          },
        ],
      }),
    })
    assert.equal(res.status, 200)
  }
  const prodStarted = Date.now() - 1000
  const job = async (started: number) => {
    await redis.hset(`${prefix}:nightly:repeat:reports:1`, {
      name: 'report',
      data: '{}',
      opts: '{}',
      timestamp: String(started - 5),
      processedOn: String(started),
      finishedOn: String(started + 40),
      atm: '1',
      returnvalue: 'null',
    })
    await redis.zadd(`${prefix}:nightly:completed`, started + 40, 'repeat:reports:1')
  }
  await job(prodStarted)
  await send('c1'.repeat(16), 'prod', prodStarted, false)
  // Staging's attempt started 3 ms later and failed.
  await send('c2'.repeat(16), 'staging', prodStarted + 3, true)
  const detail = await get<JobDetail>('/nightly/jobs/repeat%3Areports%3A1')
  assert.equal(detail.trace?.culprit?.name, 'SELECT prod')
  const view = await get<JobTraceResponse>('/nightly/jobs/repeat%3Areports%3A1/trace')
  assert.deepEqual(
    view.spans.map((s) => s.name),
    ['process nightly', 'SELECT prod']
  )

  // Two attempts that started in the same millisecond can't be told apart: neither is shown.
  await send('c3'.repeat(16), 'staging', prodStarted, true)
  const unsure = await get<JobTraceResponse>('/nightly/jobs/repeat%3Areports%3A1/trace')
  assert.deepEqual(unsure.spans, [])
  assert.equal(unsure.unsure, 2)
  assert.equal((await get<JobDetail>('/nightly/jobs/repeat%3Areports%3A1')).trace?.unsure, 2)
})

test('in-memory traces are private to one store and never create traces.db', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullship-memory-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  const open = () =>
    TraceStore.open({ dataDir: dir, inMemory: true, rules: () => redaction.rules(), keepDays: 7, maxBytes: 16 << 20 })
  const store = await open()
  const now = BigInt(Date.now()) * 1_000_000n
  store.ingest([
    {
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      name: 'query',
      kind: 3,
      start: now,
      end: now,
      status: 1,
      message: '',
      service: 'worker',
      attributes: [],
      events: [],
    },
  ])
  assert.equal(store.size().spans, 1)
  assert.equal((await open()).size().spans, 0)
  await store.prune(Date.now() + PENDING_MS + 1)
  assert.equal(store.size().spans, 0)
  assert.deepEqual(readdirSync(dir), [])
})

test('pruning a file over its size lets requests run in between, and keeps the newest traces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullship-prune-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  const open = (maxBytes: number) =>
    TraceStore.open({ dataDir: dir, rules: () => redaction.rules(), keepDays: 7, maxBytes })
  const filler = await open(1 << 30)
  const now = BigInt(Date.now()) * 1_000_000n
  const stack = 'Error: upstream answered 500\n'.padEnd(2000, ' at worker.js')
  for (let job = 0; job < 6000; job++) {
    const traceId = job.toString(16).padStart(32, '0')
    filler.ingest([
      {
        traceId,
        spanId: 'a'.repeat(16),
        name: 'process sync',
        kind: 5,
        start: now + BigInt(job),
        end: now + BigInt(job) + 5_000_000n,
        status: 2,
        message: 'upstream answered 500',
        service: 'worker',
        attributes: [
          ['bullmq.queue.name', 'sync'],
          ['bullmq.job.id', String(job)],
        ],
        events: [{ at: now, name: 'exception', attributes: [['exception.stacktrace', stack]] }],
      },
    ])
  }
  const full = filler.size()

  // The same file opened with a cap a tenth of its size, as after lowering BULLSHIP_TRACES_MAX_MB.
  const capped = await open(Math.floor(full.bytes / 10))
  let turns = 0
  let running = true
  const turn = () => running && (turns++, setImmediate(turn))
  setImmediate(turn)
  await capped.prune()
  running = false
  assert.ok(turns > 0, 'other work ran while pruning')
  const left = capped.size()
  assert.ok(left.bytes <= full.bytes / 10, `${left.bytes} bytes left of ${full.bytes}`)
  assert.ok(left.traces > 0 && left.traces < full.traces)
  const spansOf = (job: number) =>
    capped.jobTrace('sync', String(job), {
      traceId: job.toString(16).padStart(32, '0'),
      from: Date.now() - 60_000,
      to: Date.now() + 60_000,
      started: 1,
    }).spans.length
  assert.equal(spansOf(5999), 1, 'the newest trace stays')
  assert.equal(spansOf(0), 0, 'the oldest trace goes')
})

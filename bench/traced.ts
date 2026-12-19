// Tracing for the demo workload, on when BULLSHIP_TRACES_TOKEN is set: every queue, worker and flow
// gets bullmq-otel (see workload.ts), and invoices.send shows a fuller app: an "api" service adds
// its jobs inside an HTTP request span, and a "worker" service runs them, making a few database
// and HTTP calls. About one job in five hits a 30-second
// statement timeout on its UPDATE, fails, retries and fails again, so the job page has a failing
// call to point at. Spans go to Bullship's OTLP receiver as an app's exporter would send them.
//   BULLSHIP_TRACES_TOKEN=… node bench/workload.ts
import { context, propagation, SpanKind, SpanStatusCode, type Context, type Tracer } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { Queue, Worker, type ConnectionOptions } from 'bullmq'
import { BullMQOtel, BullMQOTelSpan } from 'bullmq-otel'

export type Tracing = ReturnType<typeof tracing>

/**
 * The OpenTelemetry setup the whole workload shares: an "api" service that adds jobs and a "worker"
 * service that runs them, each with BullMQ's telemetry, sending to Bullship's OTLP receiver.
 */
export function tracing(token: string) {
  // On the demo Box, PORT is the web service's port, which every service of the deployment gets.
  const url = `${process.env.BULLSHIP_OTLP_URL || `http://127.0.0.1:${process.env.PORT || 3200}/otlp`}/v1/traces`
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  // Two services in one process, each with its own provider, as two deployments would have.
  const tracerOf = (service: string) =>
    new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': service }),
      spanProcessors: [
        new BatchSpanProcessor({
          exporter: new OTLPTraceExporter({ url, headers: { Authorization: `Bearer ${token}` } }),
        }),
      ],
    }).getTracer(service)
  const api = tracerOf('api')
  const worker = tracerOf('worker')
  const telemetry = (tracer: Tracer) => {
    const t = new BullMQOtel({ tracerName: 'bullmq' })
    t.tracer = {
      startSpan: (name: string, options: object, ctx: Context) =>
        new BullMQOTelSpan(tracer.startSpan(name, options, ctx)),
    } as unknown as BullMQOtel['tracer']
    return t
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  return {
    url,
    /** For a Queue or FlowProducer: spans in the api service. */
    producer: telemetry(api),
    /** For a Worker: spans in the worker service. */
    consumer: telemetry(worker),
    /** A call the worker makes, such as a query or an HTTP request; `fail` marks it failed and throws. */
    call: (name: string, ms: number, attributes: Record<string, string>, fail?: string) =>
      worker.startActiveSpan(name, { kind: SpanKind.CLIENT, attributes }, async (span) => {
        await sleep(ms)
        if (fail) span.setStatus({ code: SpanStatusCode.ERROR, message: fail })
        span.end()
        if (fail) throw new Error(fail)
      }),
    /** An HTTP request to the api that adds jobs inside it. */
    request: <T>(route: string, fn: () => Promise<T>) =>
      api.startActiveSpan(`POST ${route}`, { kind: SpanKind.SERVER }, async (span) => {
        span.setAttributes({ 'http.request.method': 'POST', 'http.route': route })
        try {
          return await fn()
        } finally {
          span.setAttribute('http.response.status_code', 201)
          span.end()
        }
      }),
  }
}

/** invoices.send, with a database query that times out on one job in five. */
export function traced(connection: () => ConnectionOptions, t: Tracing) {
  const { call } = t
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const queue = new Queue('invoices.send', { connection: connection(), telemetry: t.producer })
  new Worker(
    'invoices.send',
    async (job) => {
      const pg = { 'db.system': 'postgresql', 'db.name': 'billing' }
      await call('SELECT customers', 8 + Math.random() * 20, {
        ...pg,
        'db.statement': 'SELECT id, email, stripe_id FROM customers WHERE id = $1',
      })
      await call('POST api.stripe.com', 200 + Math.random() * 400, {
        'http.request.method': 'POST',
        'url.full': `https://api.stripe.com/v1/invoices/${job.data.invoice}/send`,
        'http.request.header.authorization': 'Bearer sk_live_demo',
        'http.response.status_code': '200',
      })
      const stuck = job.data.invoice % 5 === 0
      await call(
        'UPDATE invoices',
        stuck ? 30_000 : 10 + Math.random() * 30,
        { ...pg, 'db.statement': "UPDATE invoices SET status = 'sent' WHERE id = $1" },
        stuck ? 'canceling statement due to statement timeout' : undefined
      )
      return { sent: true }
    },
    { connection: connection(), telemetry: t.consumer, concurrency: 4 }
  )
  let n = 0
  setInterval(() => {
    const invoice = 8800 + n++
    void t.request('/api/invoices', async () => {
      await sleep(5 + Math.random() * 10)
      await queue
        .add(
          'send',
          { invoice, customer: `cus_${invoice}` },
          { attempts: 2, backoff: { type: 'fixed', delay: 2000 }, removeOnComplete: 500, removeOnFail: 2000 }
        )
        .catch((e: Error) => console.error(e.message))
    })
  }, 6_000)
  console.log(`tracing every queue to ${t.url}`)
}

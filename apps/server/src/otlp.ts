// The OTLP/HTTP trace receiver: POST /otlp/v1/traces, as OpenTelemetry SDKs and the Collector send
// it, in protobuf (the SDKs' default) or JSON, optionally gzipped. Only senders with
// BULLSHIP_TRACES_TOKEN get in. The protobuf reader below covers only the messages of
// ExportTraceServiceRequest, so no protobuf library is needed, and every length and count in it is
// checked against the request's size and the limits below before anything is kept.
import { createHash, timingSafeEqual } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { noteWork } from './load.ts'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { ATTRS_MAX, EVENT_ATTRS_MAX, EVENTS_MAX, type TraceStore } from './traces.ts'

/** A request as sent, before gzip; and after. The SDKs send at most 512 spans a request by default. */
const BODY_MAX = 4 * 1024 * 1024
const INFLATED_MAX = 16 * 1024 * 1024
/** Spans read from one request; the rest are reported back as rejected. */
const SPANS_MAX = 5000
/** Nested arrays and key-value lists in one attribute value. */
const DEPTH_MAX = 8
/** Items read from one array or key-value list in an attribute value; traces.ts keeps 2 KB of it. */
const ITEMS_MAX = 128
/**
 * Attribute values, at any depth, read from one request; the rest are read as empty. With the
 * limits above, ordinary requests hold far fewer, and a small gzipped body of millions of empty
 * values costs no more than this many.
 */
const VALUES_MAX = 250_000
/**
 * Objects and arrays in a JSON request, counted before it is parsed: 16 MB of ordinary spans holds
 * about this many, and JSON.parse would build every one of them.
 */
const JSON_NODES_MAX = 500_000
/**
 * Protobuf fields in one request, counted as they are read. 16 MB of ordinary spans holds about a
 * million; one of 2-byte empty fields would hold 8 million.
 */
const FIELDS_MAX = 2_000_000

/** An attribute value, as OTLP's AnyValue. */
export type AnyValue = string | number | boolean | null | AnyValue[] | { [key: string]: AnyValue }

export interface IncomingSpan {
  traceId: string
  spanId: string
  parentId?: string
  name: string
  kind: number
  /** Nanoseconds since the epoch. */
  start: bigint
  end: bigint
  /** OTLP's status code: 0 unset, 1 ok, 2 error. */
  status: number
  message: string
  service: string
  attributes: Array<[string, AnyValue]>
  events: Array<{ at: bigint; name: string; attributes: Array<[string, AnyValue]> }>
}

export class OtlpError extends Error {
  readonly status: 400 | 413 | 415
  constructor(message: string, status: 400 | 413 | 415 = 400) {
    super(message)
    this.status = status
  }
}

/** The receiver, mounted at /otlp. */
export function otlpRoute(store: TraceStore, token: string) {
  const want = createHash('sha256').update(token).digest()
  const app = new Hono()
  app.post(
    '/v1/traces',
    async (c, next) => {
      const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
      if (!bearer || !timingSafeEqual(createHash('sha256').update(bearer).digest(), want)) {
        c.header('WWW-Authenticate', 'Bearer realm="bullship"')
        return c.json({ error: 'Send BULLSHIP_TRACES_TOKEN as a bearer token' }, 401)
      }
      await next()
    },
    bodyLimit({
      maxSize: BODY_MAX,
      onError: (c) => c.json({ error: `The request is over ${BODY_MAX / 1024 / 1024} MB` }, 413),
    }),
    async (c) => {
      const type = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase()
      const proto = type === 'application/x-protobuf' || type === 'application/protobuf'
      if (!proto && type !== 'application/json')
        return c.json({ error: 'Send application/x-protobuf or application/json' }, 415)
      try {
        const body = Buffer.from(await c.req.arrayBuffer())
        const t0 = performance.now()
        const { spans, over } = decodeRequest(inflate(body, c.req.header('content-encoding')), proto)
        const rejected = over + store.ingest(spans).rejected
        noteWork('traces stored', performance.now() - t0, spans.length)
        const message = rejected ? `${rejected} spans were not kept: too many in one request or one trace` : ''
        return proto
          ? c.body(new Uint8Array(encodeResponse(rejected, message)), 200, { 'content-type': 'application/x-protobuf' })
          : c.json(rejected ? { partialSuccess: { rejectedSpans: String(rejected), errorMessage: message } } : {})
      } catch (error) {
        if (error instanceof OtlpError) return c.json({ error: error.message }, error.status)
        throw error
      }
    }
  )
  return app
}

function inflate(body: Buffer, encoding: string | undefined): Buffer {
  const e = (encoding ?? '').trim().toLowerCase()
  if (!e || e === 'identity') return body
  if (e !== 'gzip') throw new OtlpError('Send the body plain or gzipped', 415)
  try {
    return gunzipSync(body, { maxOutputLength: INFLATED_MAX })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE')
      throw new OtlpError(`The request is over ${INFLATED_MAX / 1024 / 1024} MB unzipped`, 413)
    throw new OtlpError('The body is not valid gzip')
  }
}

/** The spans in a request, up to SPANS_MAX, and how many more it had. */
export function decodeRequest(body: Buffer, proto: boolean): { spans: IncomingSpan[]; over: number } {
  const out: Decoded = { spans: [], over: 0, values: VALUES_MAX }
  if (proto) {
    const r = new Reader(body, { fields: 0 })
    while (r.more()) {
      const [field, wire] = r.tag()
      if (field === 1 && wire === 2) resourceSpans(r.sub(), out)
      else r.skip(wire)
    }
    return out
  }
  let nodes = 0
  for (const b of body)
    if ((b === 0x7b || b === 0x5b) && ++nodes > JSON_NODES_MAX)
      throw new OtlpError(`The request has more than ${JSON_NODES_MAX} JSON objects and arrays`, 413)
  let json: any
  try {
    json = JSON.parse(body.toString('utf8'))
  } catch {
    throw new OtlpError('The body is not valid JSON')
  }
  for (const rs of list(json?.resourceSpans)) {
    const service = serviceOf(attrsJson(rs?.resource?.attributes, 0))
    for (const ss of list(rs?.scopeSpans))
      for (const s of list(ss?.spans)) {
        if (out.spans.length >= SPANS_MAX) {
          out.over++
          continue
        }
        out.spans.push({
          traceId: hexJson(s?.traceId),
          spanId: hexJson(s?.spanId),
          parentId: hexJson(s?.parentSpanId) || undefined,
          name: str(s?.name),
          kind: Number(s?.kind) || 0,
          start: big(s?.startTimeUnixNano),
          end: big(s?.endTimeUnixNano),
          status: Number(s?.status?.code) || 0,
          message: str(s?.status?.message),
          service,
          attributes: attrsJson(s?.attributes, 0),
          events: list(s?.events).map((e: any) => ({
            at: big(e?.timeUnixNano),
            name: str(e?.name),
            attributes: attrsJson(e?.attributes, 0),
          })),
        })
      }
  }
  return out
}

interface Decoded {
  spans: IncomingSpan[]
  over: number
  /** Attribute values still to be read in this request, out of VALUES_MAX. */
  values: number
}

// ---- JSON (OTLP's protobuf JSON mapping: lowerCamelCase keys, ids in hex, 64-bit numbers as strings)

const list = (v: unknown): any[] => (Array.isArray(v) ? v : [])
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const hexJson = (v: unknown) => (typeof v === 'string' && /^[0-9a-fA-F]*$/.test(v) ? v.toLowerCase() : '')
function big(v: unknown): bigint {
  if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v))
  if (typeof v === 'string' && /^\d{1,20}$/.test(v)) return BigInt(v)
  return 0n
}

function attrsJson(v: unknown, depth: number): Array<[string, AnyValue]> {
  return list(v).flatMap((kv: any) => (typeof kv?.key === 'string' ? [[kv.key, anyJson(kv.value, depth)]] : []))
}

function anyJson(v: any, depth: number): AnyValue {
  if (!v || typeof v !== 'object' || depth > DEPTH_MAX) return null
  if (typeof v.stringValue === 'string') return v.stringValue
  if (typeof v.boolValue === 'boolean') return v.boolValue
  if (v.intValue !== undefined) return Number(v.intValue)
  if (v.doubleValue !== undefined) return Number(v.doubleValue)
  if (v.arrayValue) return list(v.arrayValue.values).map((x) => anyJson(x, depth + 1))
  if (v.kvlistValue) return Object.fromEntries(attrsJson(v.kvlistValue.values, depth + 1))
  if (typeof v.bytesValue === 'string') return v.bytesValue
  return null
}

function serviceOf(attrs: Array<[string, AnyValue]>): string {
  const name = attrs.find(([k]) => k === 'service.name')?.[1]
  return typeof name === 'string' && name ? name : 'unknown_service'
}

// ---- Protobuf

class Reader {
  private readonly buf: Buffer
  private readonly read: { fields: number }
  private readonly end: number
  private pos: number
  constructor(buf: Buffer, read: { fields: number }, end = buf.length, start = 0) {
    this.buf = buf
    this.read = read
    this.end = end
    this.pos = start
  }
  more() {
    return this.pos < this.end
  }
  varint(): bigint {
    let result = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (this.pos >= this.end) throw new OtlpError('The protobuf body is cut off')
      const b = this.buf[this.pos++]
      result |= BigInt(b & 0x7f) << shift
      if (b < 0x80) return result
    }
    throw new OtlpError('The protobuf body has a bad number')
  }
  /** A tag, length or enum: no larger than the body, so a Number holds it. */
  small(): number {
    let result = 0
    for (let scale = 1; scale < 2 ** 35; scale *= 128) {
      if (this.pos >= this.end) throw new OtlpError('The protobuf body is cut off')
      const b = this.buf[this.pos++]
      result += (b & 0x7f) * scale
      if (b < 0x80) {
        if (result > this.end) break
        return result
      }
    }
    throw new OtlpError('The protobuf body has a bad length')
  }
  tag(): [number, number] {
    if (++this.read.fields > FIELDS_MAX)
      throw new OtlpError(`The request has more than ${FIELDS_MAX} protobuf fields`, 413)
    const t = this.small()
    return [t >>> 3, t & 7]
  }
  bytes(): Buffer {
    const n = this.small()
    if (this.pos + n > this.end) throw new OtlpError('The protobuf body is cut off')
    const out = this.buf.subarray(this.pos, this.pos + n)
    this.pos += n
    return out
  }
  sub(): Reader {
    const n = this.small()
    if (this.pos + n > this.end) throw new OtlpError('The protobuf body is cut off')
    const inner = new Reader(this.buf, this.read, this.pos + n, this.pos)
    this.pos += n
    return inner
  }
  string() {
    return this.bytes().toString('utf8')
  }
  fixed64(): bigint {
    if (this.pos + 8 > this.end) throw new OtlpError('The protobuf body is cut off')
    const v = this.buf.readBigUInt64LE(this.pos)
    this.pos += 8
    return v
  }
  double(): number {
    if (this.pos + 8 > this.end) throw new OtlpError('The protobuf body is cut off')
    const v = this.buf.readDoubleLE(this.pos)
    this.pos += 8
    return v
  }
  skip(wire: number) {
    if (wire === 0) this.varint()
    else if (wire === 1) this.pos += 8
    else if (wire === 2) this.bytes()
    else if (wire === 5) this.pos += 4
    else throw new OtlpError('The protobuf body uses an unknown wire type')
    if (this.pos > this.end) throw new OtlpError('The protobuf body is cut off')
  }
}

function resourceSpans(r: Reader, out: Decoded) {
  // The resource can come after the spans, so spans are read first and given its service after.
  let service = 'unknown_service'
  const start = out.spans.length
  while (r.more()) {
    const [field, wire] = r.tag()
    if (field === 1 && wire === 2) {
      const res = r.sub()
      const attrs: Array<[string, AnyValue]> = []
      while (res.more()) {
        const [f, w] = res.tag()
        if (f === 1 && w === 2 && attrs.length < ATTRS_MAX) attrs.push(keyValue(res.sub(), 0, out))
        else res.skip(w)
      }
      service = serviceOf(attrs)
    } else if (field === 2 && wire === 2) {
      const ss = r.sub()
      while (ss.more()) {
        const [f, w] = ss.tag()
        if (f === 2 && w === 2) {
          if (out.spans.length < SPANS_MAX) out.spans.push(span(ss.sub(), out))
          else {
            ss.skip(w)
            out.over++
          }
        } else ss.skip(w)
      }
    } else r.skip(wire)
  }
  for (let i = start; i < out.spans.length; i++) out.spans[i].service = service
}

/** One span, keeping what traces.ts keeps of its attributes and events and skipping the rest. */
function span(r: Reader, out: Decoded): IncomingSpan {
  const s: IncomingSpan = {
    traceId: '',
    spanId: '',
    name: '',
    kind: 0,
    start: 0n,
    end: 0n,
    status: 0,
    message: '',
    service: '',
    attributes: [],
    events: [],
  }
  // Exceptions are counted apart, so a span with many events keeps the ones that say what went wrong.
  let exceptions = 0
  while (r.more()) {
    const [f, w] = r.tag()
    if (f === 1 && w === 2) s.traceId = r.bytes().toString('hex')
    else if (f === 2 && w === 2) s.spanId = r.bytes().toString('hex')
    else if (f === 4 && w === 2) s.parentId = r.bytes().toString('hex') || undefined
    else if (f === 5 && w === 2) s.name = r.string()
    else if (f === 6 && w === 0) s.kind = r.small()
    else if (f === 7 && w === 1) s.start = r.fixed64()
    else if (f === 8 && w === 1) s.end = r.fixed64()
    else if (f === 9 && w === 2 && s.attributes.length < ATTRS_MAX) s.attributes.push(keyValue(r.sub(), 0, out))
    else if (f === 11 && w === 2 && (exceptions < EVENTS_MAX || s.events.length - exceptions < EVENTS_MAX)) {
      const e = event(r.sub(), out)
      const exception = e.name === 'exception'
      if (exception ? exceptions < EVENTS_MAX : s.events.length - exceptions < EVENTS_MAX) {
        s.events.push(e)
        if (exception) exceptions++
      }
    } else if (f === 15 && w === 2) {
      const st = r.sub()
      while (st.more()) {
        const [sf, sw] = st.tag()
        if (sf === 2 && sw === 2) s.message = st.string()
        else if (sf === 3 && sw === 0) s.status = st.small()
        else st.skip(sw)
      }
    } else r.skip(w)
  }
  return s
}

function event(r: Reader, out: Decoded) {
  const e = { at: 0n, name: '', attributes: [] as Array<[string, AnyValue]> }
  while (r.more()) {
    const [f, w] = r.tag()
    if (f === 1 && w === 1) e.at = r.fixed64()
    else if (f === 2 && w === 2) e.name = r.string()
    else if (f === 3 && w === 2 && e.attributes.length < EVENT_ATTRS_MAX) e.attributes.push(keyValue(r.sub(), 0, out))
    else r.skip(w)
  }
  return e
}

function keyValue(r: Reader, depth: number, out: Decoded): [string, AnyValue] {
  let key = ''
  let value: AnyValue = null
  while (r.more()) {
    const [f, w] = r.tag()
    if (f === 1 && w === 2) key = r.string()
    else if (f === 2 && w === 2) value = anyValue(r.sub(), depth, out)
    else r.skip(w)
  }
  return [key, value]
}

function anyValue(r: Reader, depth: number, out: Decoded): AnyValue {
  if (depth > DEPTH_MAX || out.values <= 0) return null
  out.values--
  let value: AnyValue = null
  while (r.more()) {
    const [f, w] = r.tag()
    if (f === 1 && w === 2) value = r.string()
    else if (f === 2 && w === 0) value = r.varint() !== 0n
    else if (f === 3 && w === 0) value = Number(BigInt.asIntN(64, r.varint()))
    else if (f === 4 && w === 1) value = r.double()
    else if ((f === 5 || f === 6) && w === 2) {
      const inner = r.sub()
      const items: AnyValue[] = []
      const pairs: Array<[string, AnyValue]> = []
      while (inner.more()) {
        const [g, x] = inner.tag()
        if (g === 1 && x === 2 && items.length + pairs.length < ITEMS_MAX) {
          if (f === 5) items.push(anyValue(inner.sub(), depth + 1, out))
          else pairs.push(keyValue(inner.sub(), depth + 1, out))
        } else inner.skip(x)
      }
      value = f === 5 ? items : Object.fromEntries(pairs)
    } else if (f === 7 && w === 2) value = r.bytes().toString('base64')
    else r.skip(w)
  }
  return value
}

/** ExportTraceServiceResponse, with partial_success only when spans were rejected. */
function encodeResponse(rejected: number, message: string): Buffer {
  if (!rejected) return Buffer.alloc(0)
  const varint = (n: number) => {
    const out: number[] = []
    while (n > 127) {
      out.push((n & 127) | 128)
      n = Math.floor(n / 128)
    }
    out.push(n)
    return out
  }
  const msg = Buffer.from(message)
  const inner = Buffer.from([0x08, ...varint(rejected), 0x12, ...varint(msg.length), ...msg])
  return Buffer.from([0x0a, ...varint(inner.length), ...inner])
}

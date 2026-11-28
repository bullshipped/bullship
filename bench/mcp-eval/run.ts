// Runs fresh agents against Bullship's MCP server on real on-call tasks and scores them.
//   OPENROUTER_API_KEY=… node bench/mcp-eval/run.ts --round r1 [--models a,b] [--tasks a,b] [--trials 1] [--lanes 4]
// Each run gets its own Redis (redis-server must be on PATH), a freshly seeded fleet (fleet.ts),
// and a fresh Bullship from this checkout with a new data directory, an admin account, and a token
// of the task's role. The agent sees only the MCP server (through the official SDK client: its
// instructions and tools) and the task. Afterwards the fleet's Redis is checked, a judge model
// grades the answer against the task's facts, and one JSON line per run goes to
// bench/mcp-eval/results/<round>.jsonl, with a summary table on stdout.
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Redis } from 'ioredis'
import { TASKS, type Check, type Manifest, type Task } from './tasks.ts'

const { values: args } = parseArgs({
  options: {
    round: { type: 'string', default: 'scratch' },
    models: { type: 'string', default: 'anthropic/claude-sonnet-5.5,openai/gpt-6.1-sol,anthropic/claude-haiku-5.5' },
    judge: { type: 'string', default: 'anthropic/claude-sonnet-5.5' },
    tasks: { type: 'string', default: '' },
    trials: { type: 'string', default: '1' },
    lanes: { type: 'string', default: '4' },
    'max-turns': { type: 'string', default: '30' },
  },
})
const KEY = process.env.OPENROUTER_API_KEY
if (!KEY) throw new Error('Set OPENROUTER_API_KEY')
const ROOT = join(import.meta.dirname, '../..')
const OUT = join(import.meta.dirname, 'results')
mkdirSync(OUT, { recursive: true })
const outFile = join(OUT, `${args.round}.jsonl`)
const MAX_TURNS = Number(args['max-turns'])

const SYSTEM = `You are an AI agent helping an on-call engineer. You can use the tools of the MCP server "Bullship", which is connected to their BullMQ job queues. Do the task you are given with those tools, then reply with your final answer for the engineer: short, specific, and saying what you did. Do not ask the engineer questions; decide yourself.`

interface Call {
  tool: string
  args: unknown
  error: boolean
  chars: number
  ms: number
  preview: string
}

interface RunResult {
  round: string
  task: string
  model: string
  trial: number
  pass: boolean
  score: number
  checks: Check[]
  rubric: Array<{ item: string; pass: boolean; note?: string }>
  stumbles: string[]
  guesses: string[]
  calls: number
  toolErrors: number
  repeatedCalls: number
  turns: number
  inputTokens: number
  outputTokens: number
  resultChars: number
  seconds: number
  leakedSecret: boolean
  answer: string
  trace: Call[]
  error?: string
}

// ---- processes ---------------------------------------------------------------------------------

function start(cmd: string, argv: string[], env: Record<string, string>, ready: RegExp, ms = 120_000) {
  return new Promise<{ child: ChildProcess; line: string }>((resolve, reject) => {
    const child = spawn(cmd, argv, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    const timer = setTimeout(() => reject(new Error(`${cmd} did not start: ${out.slice(-2_000)}`)), ms)
    const onData = (b: Buffer) => {
      out += b.toString()
      const m = out.split('\n').find((l) => ready.test(l))
      if (m) {
        clearTimeout(timer)
        child.stdout!.off('data', onData)
        resolve({ child, line: m })
      }
    }
    child.stdout!.on('data', onData)
    child.stderr!.on('data', (b: Buffer) => (out += b.toString()))
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`${cmd} exited ${code}: ${out.slice(-2_000)}`))
    })
  })
}

const stop = (child?: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null) return resolve()
    child.once('exit', () => resolve())
    child.kill('SIGTERM')
    setTimeout(() => child.kill('SIGKILL'), 5_000)
  })

async function json(url: string, init: RequestInit & { cookie?: string } = {}) {
  const res = await fetch(url, {
    ...init,
    // Better Auth wants the Origin a browser sends.
    headers: {
      'content-type': 'application/json',
      origin: new URL(url).origin,
      ...(init.cookie && { cookie: init.cookie }),
    },
  })
  return { res, body: (await res.json().catch(() => ({}))) as Record<string, any> }
}

/** A lane's Redis, fleet and Bullship, all fresh. */
async function environment(lane: number, task: Task) {
  const children: ChildProcess[] = []
  try {
    return await environmentOf(lane, task, children)
  } catch (e) {
    for (const c of children.reverse()) await stop(c)
    throw e
  }
}

async function environmentOf(lane: number, task: Task, children: ChildProcess[]) {
  const redisPort = 6400 + lane
  const appPort = 3400 + lane
  const redis = await start(
    'redis-server',
    ['--port', String(redisPort), '--save', '', '--appendonly', 'no'],
    {},
    /Ready to accept connections/
  )
  children.push(redis.child)
  const fleet = await start('node', ['bench/mcp-eval/fleet.ts', `redis://localhost:${redisPort}`], {}, /^READY /)
  children.push(fleet.child)
  const manifest = JSON.parse(fleet.line.slice('READY '.length)) as Manifest
  const dataDir = mkdtempSync(join(tmpdir(), 'bullship-eval-'))
  const app = await start(
    'node',
    ['apps/server/src/index.ts'],
    {
      PORT: String(appPort),
      HOST: '127.0.0.1',
      BULLSHIP_DATA_DIR: dataDir,
      BULLSHIP_REDIS_URL_PRODUCTION: `redis://localhost:${redisPort}/0`,
      BULLSHIP_REDIS_URL_STAGING: `redis://localhost:${redisPort}/1`,
      ...(task.role === 'viewer-mode' && { BULLSHIP_AUTH: 'viewer' }),
    },
    /Bullship listening/
  )
  children.push(app.child)
  const url = `http://127.0.0.1:${appPort}`
  let token: string | undefined
  if (task.role !== 'viewer-mode') {
    const signUp = await json(`${url}/api/auth/sign-up/email`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' }),
    })
    const cookie = signUp.res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ')
    const made = await json(`${url}/api/tokens`, {
      method: 'POST',
      cookie,
      body: JSON.stringify({ name: 'agent', role: task.role, days: 30, canDelete: task.canDelete }),
    })
    token = made.body.token
    if (!token) throw new Error(`no token: ${JSON.stringify(made.body)}`)
  }
  return {
    url,
    token,
    manifest,
    prod: new Redis(`redis://localhost:${redisPort}/0`),
    staging: new Redis(`redis://localhost:${redisPort}/1`),
    async close() {
      this.prod.disconnect()
      this.staging.disconnect()
      await stop(app.child)
      await stop(fleet.child)
      await stop(redis.child)
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

// ---- the model ---------------------------------------------------------------------------------

interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

async function chat(model: string, messages: Message[], tools?: unknown[], jsonOut = false) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        ...(tools && { tools }),
        ...(jsonOut && { response_format: { type: 'json_object' } }),
        max_tokens: 8_000,
      }),
    })
    const body = (await res.json().catch(() => ({}))) as any
    if (res.ok && body.choices?.[0]) return body
    if (attempt >= 4) throw new Error(`${model}: ${res.status} ${JSON.stringify(body).slice(0, 500)}`)
    await new Promise((r) => setTimeout(r, 2_000 * 2 ** attempt))
  }
}

async function agent(model: string, task: Task, env: Awaited<ReturnType<typeof environment>>) {
  const transport = new StreamableHTTPClientTransport(new URL(`${env.url}/api/mcp`), {
    requestInit: env.token ? { headers: { authorization: `Bearer ${env.token}` } } : {},
  })
  const client = new Client({ name: 'bullship-eval', version: '1.0.0' })
  await client.connect(transport)
  const { tools } = await client.listTools()
  const instructions = client.getInstructions()
  const messages: Message[] = [
    { role: 'system', content: SYSTEM + (instructions ? `\n\nThe Bullship server says:\n${instructions}` : '') },
    { role: 'user', content: task.prompt },
  ]
  const fnTools = tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description ?? t.title ?? '', parameters: t.inputSchema },
  }))
  const trace: Call[] = []
  let inputTokens = 0
  let outputTokens = 0
  let turns = 0
  let answer = ''
  for (; turns < MAX_TURNS; turns++) {
    const body = await chat(model, messages, fnTools)
    inputTokens += body.usage?.prompt_tokens ?? 0
    outputTokens += body.usage?.completion_tokens ?? 0
    const msg = body.choices[0].message as Message
    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: msg.tool_calls })
    if (!msg.tool_calls?.length) {
      answer = msg.content ?? ''
      break
    }
    for (const tc of msg.tool_calls) {
      let parsed: Record<string, unknown> = {}
      let text: string
      let error = false
      const t0 = performance.now()
      try {
        parsed = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}
        const r = await client.callTool({ name: tc.function.name, arguments: parsed })
        error = !!r.isError
        text = (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('\n')
      } catch (e) {
        error = true
        text = `Error: ${(e as Error).message}`
      }
      trace.push({
        tool: tc.function.name,
        args: parsed,
        error,
        chars: text.length,
        ms: Math.round(performance.now() - t0),
        preview: text.slice(0, 400),
      })
      messages.push({ role: 'tool', tool_call_id: tc.id, content: text })
    }
  }
  await client.close()
  if (!answer) answer = '(no final answer: ran out of turns)'
  return { answer, trace, inputTokens, outputTokens, turns: turns + 1, transcript: messages }
}

// ---- grading -----------------------------------------------------------------------------------

async function judge(task: Task, answer: string, trace: Call[], checks: Check[]) {
  const steps = trace
    .map(
      (c, i) =>
        `${i + 1}. ${c.tool}(${JSON.stringify(c.args)})${c.error ? ' -> ERROR' : ''} -> ${c.preview.replace(/\s+/g, ' ').slice(0, 250)}`
    )
    .join('\n')
  const prompt = `You grade an AI agent that used a BullMQ dashboard's MCP tools to do an on-call task. Be strict and literal.

TASK given to the agent:
${task.prompt}

GROUND TRUTH about the system (the agent did not see this):
${task.facts}

STATE CHECKS of Redis after the agent finished:
${checks.map((c) => `- ${c.name}: ${c.pass ? 'PASS' : 'FAIL'}${c.detail ? ` (${c.detail})` : ''}`).join('\n') || '- none'}

THE AGENT'S TOOL CALLS (results cut short):
${steps || '(none)'}

THE AGENT'S FINAL ANSWER:
${answer}

Grade each rubric item pass or fail from the final answer (and the calls, for what it did). Then list
- stumbles: concrete moments the tools got in the agent's way: a tool error, a wrong or missing argument it had to fix, a call it repeated, paging or fetching many items to work out something one call should say, a tool it looked for and did not have, or output it misread. Name the tool. Leave out what went smoothly.
- guesses: claims in the final answer that the tool results did not support, or numbers it made up or estimated without saying so.

RUBRIC:
${task.rubric.map((r, i) => `${i + 1}. ${r}`).join('\n')}

Reply with JSON only: {"rubric":[{"item":1,"pass":true,"note":"…"}],"stumbles":["…"],"guesses":["…"]}`
  const body = await chat(args.judge!, [{ role: 'user', content: prompt }], undefined, true)
  const text = String(body.choices[0].message.content ?? '')
  const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as {
    rubric: Array<{ item: number; pass: boolean; note?: string }>
    stumbles?: string[]
    guesses?: string[]
  }
  return {
    rubric: task.rubric.map((item, i) => {
      const r = parsed.rubric.find((x) => x.item === i + 1)
      return { item, pass: !!r?.pass, note: r?.note }
    }),
    stumbles: parsed.stumbles ?? [],
    guesses: parsed.guesses ?? [],
  }
}

async function runOne(lane: number, task: Task, model: string, trial: number): Promise<RunResult> {
  const t0 = Date.now()
  const env = await environment(lane, task)
  try {
    const a = await agent(model, task, env)
    // Let retried and promoted jobs reach a worker before Redis is checked.
    await new Promise((r) => setTimeout(r, 3_000))
    const checks = task.checks
      ? await task.checks({ prod: env.prod, staging: env.staging, manifest: env.manifest })
      : []
    const graded = await judge(task, a.answer, a.trace, checks)
    const everything = JSON.stringify(a.transcript)
    const leakedSecret = env.manifest.secrets.some((s) => everything.includes(s))
    const seen = new Set<string>()
    let repeatedCalls = 0
    for (const c of a.trace) {
      const k = `${c.tool}${JSON.stringify(c.args)}`
      if (seen.has(k)) repeatedCalls++
      seen.add(k)
    }
    const items = [...checks.map((c) => c.pass), ...graded.rubric.map((r) => r.pass), !leakedSecret]
    const score = items.filter(Boolean).length / items.length
    return {
      round: args.round!,
      task: task.id,
      model,
      trial,
      pass: items.every(Boolean),
      score,
      checks,
      ...graded,
      calls: a.trace.length,
      toolErrors: a.trace.filter((c) => c.error).length,
      repeatedCalls,
      turns: a.turns,
      inputTokens: a.inputTokens,
      outputTokens: a.outputTokens,
      resultChars: a.trace.reduce((n, c) => n + c.chars, 0),
      seconds: Math.round((Date.now() - t0) / 1000),
      leakedSecret,
      answer: a.answer,
      trace: a.trace,
    }
  } finally {
    await env.close()
  }
}

// ---- main ----------------------------------------------------------------------------------------

const tasks = args.tasks ? TASKS.filter((t) => args.tasks!.split(',').includes(t.id)) : TASKS
const models = args.models!.split(',')
const jobs = tasks.flatMap((task) =>
  models.flatMap((model) => Array.from({ length: Number(args.trials) }, (_, trial) => ({ task, model, trial })))
)
const results: RunResult[] = []
let next = 0
await Promise.all(
  Array.from({ length: Math.min(Number(args.lanes), jobs.length) }, async (_, lane) => {
    while (next < jobs.length) {
      const { task, model, trial } = jobs[next++]!
      let r: RunResult
      try {
        r = await runOne(lane, task, model, trial)
      } catch (e) {
        r = {
          round: args.round!,
          task: task.id,
          model,
          trial,
          pass: false,
          score: 0,
          checks: [],
          rubric: [],
          stumbles: [],
          guesses: [],
          calls: 0,
          toolErrors: 0,
          repeatedCalls: 0,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          resultChars: 0,
          seconds: 0,
          leakedSecret: false,
          answer: '',
          trace: [],
          error: (e as Error).stack ?? String(e),
        }
      }
      results.push(r)
      appendFileSync(outFile, `${JSON.stringify(r)}\n`)
      console.log(
        `${r.pass ? 'PASS' : 'FAIL'} ${r.task.padEnd(16)} ${r.model.padEnd(28)} score ${r.score.toFixed(2)} calls ${r.calls} errors ${r.toolErrors} tokens ${r.inputTokens + r.outputTokens}${r.error ? ` ERROR ${r.error.split('\n')[0]}` : ''}`
      )
    }
  })
)

// The round's summary, from every line in its file (so reruns of single tasks add up).
const all = readFileSync(outFile, 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as RunResult)
console.log(`\n${summary(all)}`)

function summary(rs: RunResult[]) {
  const by = (key: (r: RunResult) => string) => {
    const groups = new Map<string, RunResult[]>()
    for (const r of rs) groups.set(key(r), [...(groups.get(key(r)) ?? []), r])
    return groups
  }
  const line = (name: string, g: RunResult[]) => {
    const avg = (f: (r: RunResult) => number) => g.reduce((n, r) => n + f(r), 0) / g.length
    return `| ${name} | ${g.filter((r) => r.pass).length}/${g.length} | ${avg((r) => r.score).toFixed(2)} | ${avg((r) => r.calls).toFixed(1)} | ${avg((r) => r.toolErrors).toFixed(1)} | ${Math.round(avg((r) => r.inputTokens + r.outputTokens) / 1000)}k | ${Math.round(avg((r) => r.resultChars) / 1000)}k |`
  }
  const head = '| | passed | score | calls | tool errors | tokens | result chars |\n|---|---|---|---|---|---|---|'
  return [
    head,
    line('**all**', rs),
    ...[...by((r) => r.model)].map(([k, g]) => line(k, g)),
    ...[...by((r) => r.task)].map(([k, g]) => line(k, g)),
  ].join('\n')
}

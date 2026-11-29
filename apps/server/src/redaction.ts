// Settings › Redaction: job fields nobody sees in Bullship. QueueService applies the rules where it
// reads jobs, so the browser, the API and MCP (which calls the API) all get the same hidden copy,
// and the payload searches in Redis skip hidden fields (see HIDE_LUA in scripts.ts).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_REDACTED_FIELDS, REDACTED, type RedactionSettings, type TextField } from '@bullship/shared'

export interface Rules {
  /** Key names hidden at any depth, normalized. */
  keys: Set<string>
  /** Paths inside job data and inside return values, as normalized segments ('*' for any). */
  data: string[][]
  returnvalue: string[][]
  /** Keys and path ends that free text (logs, errors, cut-off payloads) is scrubbed for. */
  textKeys: Set<string>
}

const MAX_FIELDS = 200
const MAX_FIELD_CHARS = 200

/** Lowercase letters and digits only: `api_key`, `API-Key` and `apiKey` are one name. */
export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

export function compile(settings: RedactionSettings): Rules {
  const rules: Rules = { keys: new Set(), data: [], returnvalue: [], textKeys: new Set() }
  for (const field of [...(settings.defaults ? DEFAULT_REDACTED_FIELDS : []), ...settings.fields]) {
    const parts = field.split('.').map((p) => (p === '*' ? '*' : norm(p)))
    if (parts.length === 1) {
      rules.keys.add(parts[0])
      rules.textKeys.add(parts[0])
      continue
    }
    const [head, ...rest] = parts
    // data.x and returnvalue.x name one section; any other path applies inside both.
    if (head === 'data') rules.data.push(rest)
    else if (head === 'returnvalue') rules.returnvalue.push(rest)
    else {
      rules.data.push(parts)
      rules.returnvalue.push(parts)
    }
    const leaf = parts.at(-1)!
    if (leaf !== '*') rules.textKeys.add(leaf)
  }
  return rules
}

const active = (rules: Rules) => rules.keys.size > 0 || rules.data.length > 0 || rules.returnvalue.length > 0

/** Replaces hidden values with REDACTED. Returns the same value, untouched, when nothing is hidden. */
export function redactValue(value: unknown, keys: Set<string>, paths: string[][]): { value: unknown; hidden: boolean } {
  let hidden = false
  const path: string[] = []
  const hit = () =>
    keys.has(path.at(-1)!) ||
    paths.some((p) => p.length === path.length && p.every((s, i) => s === '*' || s === path[i]))
  const walk = (v: unknown): unknown => {
    if (!v || typeof v !== 'object') return v
    // Deeper than the walk goes, nothing can be checked, so nothing is shown (HIDE_LUA does the same).
    if (path.length > 64) return ((hidden = true), REDACTED)
    const child = (k: string, x: unknown) => {
      path.push(norm(k))
      const out = hit() ? ((hidden = true), REDACTED) : walk(x)
      path.pop()
      return out
    }
    if (Array.isArray(v)) return v.map((x, i) => child(String(i), x))
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, child(k, x)]))
  }
  const out = walk(value)
  return hidden ? { value: out, hidden } : { value, hidden }
}

// `key: value`, `key=value`, `"key": "value"`, with an optional Bearer/Basic/Token scheme word.
// The key starts at a word boundary and is at most 64 characters, so a long run of letters costs
// one pass, not one per start position. A quoted value runs to its closing quote or the end. An
// unquoted one stops at `?`, so `https://host/path?token=…` is read as `https` and then `token`:
// otherwise the whole URL would be one value, and the token in its query never looked at.
const PAIR =
  /(?<![A-Za-z0-9_$-])(["']?)([A-Za-z0-9_$-]{1,64})\1(\s{0,8}[:=]\s{0,8})("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|(?:(?:Bearer|Basic|Token)\s+)?[^\s,;&}\])"'?]+)/g

// The password in scheme://user:password@host.
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*):[^@/\s]+@/gi

/** Free text (a log line, an error): the value after every hidden key name, and passwords in URLs. */
export function redactText(text: string, rules: Rules): { text: string; hidden: boolean } {
  if (!rules.textKeys.size) return { text, hidden: false }
  let hidden = false
  const out = text
    .replace(URL_PASSWORD, (_, head: string) => ((hidden = true), `${head}:${REDACTED}@`))
    .replace(PAIR, (all, q: string, key: string, sep: string, value: string) => {
      if (!rules.textKeys.has(norm(key))) return all
      hidden = true
      const quote = value[0] === '"' || value[0] === "'" ? value[0] : ''
      return `${q}${key}${q}${sep}${quote}${REDACTED}${quote}`
    })
  return { text: out, hidden }
}

/**
 * A payload that couldn't be parsed (cut off at its size limit, or not JSON): everything from the
 * first hidden key name on is dropped. A hidden value there may be an object or a list, which
 * free-text matching can't follow to its end.
 */
function redactCut(text: string, rules: Rules): { text: string; hidden: boolean } {
  const scrubbed = redactText(text, rules)
  if (!scrubbed.hidden) return scrubbed
  for (const m of scrubbed.text.matchAll(PAIR)) {
    if (!rules.textKeys.has(norm(m[2]))) continue
    const at = m.index + m[0].length - m[4].length
    return { text: `${scrubbed.text.slice(0, at)}${REDACTED} (the rest is hidden)`, hidden: true }
  }
  return scrubbed
}

/** A JSON field as read from Redis (maybe cut off at its size limit), with hidden values replaced. */
export function redactField(
  field: TextField,
  rules: Rules,
  paths: string[][] = rules.data
): { field: TextField; hidden: boolean } {
  if (!active(rules) || !field.value) return { field, hidden: false }
  let parsed: unknown
  try {
    if (field.truncated) throw new Error()
    parsed = JSON.parse(field.value)
  } catch {
    // Not whole JSON: paths can't be followed, and values can't be told apart, so cut it off.
    const { text, hidden } = redactCut(field.value, rules)
    return { field: hidden ? { ...field, value: text } : field, hidden }
  }
  const { value, hidden } = redactValue(parsed, rules.keys, paths)
  if (!hidden) return { field, hidden }
  const text = JSON.stringify(value)
  return { field: { value: text, bytes: Buffer.byteLength(text), truncated: false }, hidden }
}

/** The rules as the Lua job filters take them: { k = {name = 1}, p = {{seg, ...}} }, for job data. */
export function luaRules(rules: Rules): { k: Record<string, 1>; p: string[][] } | undefined {
  if (!rules.keys.size && !rules.data.length) return undefined
  return { k: Object.fromEntries([...rules.keys].map((k) => [k, 1 as const])), p: rules.data }
}

export class RedactionError extends Error {}

/** Checks an admin's input: a list of names or dotted paths, each without spaces or empty parts. */
export function redactionInput(input: unknown): RedactionSettings {
  const body = (input ?? {}) as Partial<RedactionSettings>
  if (typeof body.defaults !== 'boolean') throw new RedactionError('Give defaults: true or false')
  if (!Array.isArray(body.fields)) throw new RedactionError('Give fields as a list of names or paths')
  const fields = [...new Set(body.fields.map((f) => (typeof f === 'string' ? f.trim() : '')).filter(Boolean))]
  if (fields.length > MAX_FIELDS) throw new RedactionError(`List at most ${MAX_FIELDS} fields`)
  for (const f of fields) {
    if (f.length > MAX_FIELD_CHARS)
      throw new RedactionError(`"${f.slice(0, 40)}…" is longer than ${MAX_FIELD_CHARS} characters`)
    if (/\s/.test(f)) throw new RedactionError(`"${f}" has a space; use a key name or a dotted path`)
    if (f.split('.').some((p) => p !== '*' && !norm(p)))
      throw new RedactionError(`"${f}" has an empty part; write paths like data.customer.ssn`)
    if (f === '*') throw new RedactionError('"*" alone would hide everything; name a key')
  }
  return { defaults: body.defaults, fields }
}

/**
 * The saved settings, in <dataDir>/redaction.json (written atomically, readable only by its
 * owner). Without the file the defaults are on and no fields are added. Without a dataDir (tests)
 * they live in memory.
 */
export class RedactionStore {
  private settings: RedactionSettings = { defaults: true, fields: [] }
  private compiled = compile(this.settings)
  private readonly file?: string

  constructor(dataDir?: string) {
    if (!dataDir) return
    this.file = join(dataDir, 'redaction.json')
    let raw: string
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch {
      return
    }
    // A hand-edited bad file must not turn redaction off: refuse to start instead.
    this.apply(redactionInput(JSON.parse(raw)))
  }

  get(): RedactionSettings {
    return this.settings
  }

  rules(): Rules {
    return this.compiled
  }

  set(input: unknown): RedactionSettings {
    const next = redactionInput(input)
    if (this.file) {
      mkdirSync(join(this.file, '..'), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmp, this.file)
    }
    this.apply(next)
    return next
  }

  private apply(settings: RedactionSettings) {
    this.settings = settings
    this.compiled = compile(settings)
  }
}

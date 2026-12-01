// Error fingerprints, worked out in this process: the Errors tab, the queue verdict's top errors
// and the error filter read each failed job's reason from Redis in small batches and group them
// here, so Redis never runs the pattern matching. It must give the same fingerprint, byte for
// byte, as signature() in SIGNATURE_LUA (scripts.ts), which the job filter falls back on for a
// job this process didn't read first: both name the same group, and resolve and mute state is
// stored by fingerprint. So it works on the reason's bytes (one latin1 character per byte), with
// Lua's character classes in the C locale.
import { norm } from './redaction.ts'

/** Bytes of a reason's first line the fingerprint looks at (string.sub(line, 1, 300) in Lua). */
export const REASON_LINE_BYTES = 300

// %s
const S = '[ \\t\\n\\v\\f\\r]'
// ([%w_%$%-]+)(["']?%s*[:=]%s*), then the value
const KEY = `([A-Za-z0-9_$-]+)(["']?${S}*[:=]${S}*)`
// [^%s,;&}%]%)"'?]
const BARE = `[^ \\t\\n\\v\\f\\r,;&}\\])"'?]`
const URL_PASSWORD = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/ \t\n\v\f\r:@]*):([^@/ \t\n\v\f\r]+)@/g
const DOUBLE = new RegExp(`${KEY}("[^"]*"?)`, 'g')
const SINGLE = new RegExp(`${KEY}('[^']*'?)`, 'g')
const SCHEME = new RegExp(`${KEY}([A-Za-z]+${S}+)(${BARE}+)`, 'g')
const UNQUOTED = new RegExp(`${KEY}(${BARE}+)`, 'g')
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]+/g
const UUID = /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/g
// %f[%w]%x%x%x%x%x%x%x%x+%f[%W]: a whole word of 8+ hex digits.
const HEX_WORD = /(?<![A-Za-z0-9])[0-9A-Fa-f]{8,}(?![A-Za-z0-9])/g
const READING = /reading '[^']*'/g
const NUMBER = /[0-9]{4,}/g

/** sigHide: the values of hidden key names, and passwords in URLs, become <hidden>. */
function hide(line: string, keys: ReadonlySet<string>): string {
  if (!keys.size) return line
  const pair = (all: string, key: string, sep: string) => (keys.has(norm(key)) ? `${key}${sep}<hidden>` : all)
  return line
    .replace(URL_PASSWORD, '$1$2:<hidden>@')
    .replace(DOUBLE, pair)
    .replace(SINGLE, pair)
    .replace(SCHEME, (all: string, key: string, sep: string, scheme: string) =>
      keys.has(norm(key)) && /^(?:bearer|basic|token)[ \t\n\v\f\r]/.test(scheme.toLowerCase())
        ? `${key}${sep}<hidden>`
        : all
    )
    .replace(UNQUOTED, pair)
}

/**
 * The fingerprint of a failed job's reason, given as bytes (the first REASON_LINE_BYTES of its
 * first line that isn't blank are enough): `keys` are Settings › Redaction's text key names.
 * Returns the bytes.
 */
export function signatureBytes(reason: Buffer | undefined, keys: ReadonlySet<string>): Buffer {
  // Its first line that isn't blank (%s* in Lua): Prisma's messages, for one, start with a line break.
  let line = reason ? reason.toString('latin1').replace(/^[ \t\n\v\f\r]+/, '') : ''
  const end = line.indexOf('\n')
  if (end >= 0) line = line.slice(0, end)
  line = hide(line.slice(0, REASON_LINE_BYTES), keys)
    .replace(EMAIL, '<email>')
    .replace(UUID, '<id>')
    .replace(HEX_WORD, (token) => (/[0-9]/.test(token) && /[A-Za-z]/.test(token) ? '<id>' : token))
    .replace(READING, "reading '<key>'")
    .replace(NUMBER, '<n>')
    .slice(0, 160)
  return Buffer.from(line || '(no reason)', 'latin1')
}

/** The fingerprint as the API shows it (UTF-8; a character cut at the end reads as U+FFFD, as it did from Lua). */
export const signature = (reason: Buffer | undefined, keys: ReadonlySet<string>): string =>
  signatureBytes(reason, keys).toString('utf8')

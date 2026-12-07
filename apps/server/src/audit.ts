// Who changed what: every write that succeeded, with the person, the connection and queue, and
// what was done. Kept in <dataDir>/audit.db (node:sqlite) for 90 days; admins read it in Settings.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ActivityEntry, ActivityResponse } from '@bullship/shared'
import { openSqlite, type Db } from './db.ts'

const KEEP_MS = 90 * 24 * 3_600_000
const PAGE = 100

export class AuditLog {
  private readonly db: Db
  private written = 0

  private constructor(db: Db) {
    this.db = db
  }

  /** In <dataDir>/audit.db, or in `db` (Postgres) when given. */
  static async open(dataDir: string, shared?: Db): Promise<AuditLog> {
    if (!shared) mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const db = shared ?? (await openSqlite(join(dataDir, 'audit.db')))
    await db.exec(`
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL, action TEXT NOT NULL, conn TEXT, queue TEXT, detail TEXT);
      CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
    `)
    // A name is whatever the person typed, so each entry also keeps their account id and email.
    const cols = await db.columns('audit')
    if (!cols.includes('user_id')) await db.exec('ALTER TABLE audit ADD COLUMN user_id TEXT')
    if (!cols.includes('email')) await db.exec('ALTER TABLE audit ADD COLUMN email TEXT')
    return new AuditLog(db)
  }

  async record(e: Omit<ActivityEntry, 'id' | 'at'> & { at?: number }) {
    await this.db.run(
      'INSERT INTO audit (at, who, user_id, email, action, conn, queue, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      e.at ?? Date.now(),
      e.who,
      e.userId ?? null,
      e.email ?? null,
      e.action,
      e.conn ?? null,
      e.queue ?? null,
      e.detail ?? null
    )
    // Trim now and then, not on every write.
    if (++this.written % 500 === 1) await this.db.run('DELETE FROM audit WHERE at < ?', Date.now() - KEEP_MS)
  }

  /** Newest first, PAGE at a time; `before` is the last id of the previous page. */
  async list(before?: number): Promise<ActivityResponse> {
    const rows = (
      before
        ? await this.db.all('SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?', before, PAGE + 1)
        : await this.db.all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', PAGE + 1)
    ) as Array<{
      id: number
      at: number
      who: string
      user_id: string | null
      email: string | null
      action: string
      conn: string | null
      queue: string | null
      detail: string | null
    }>
    return {
      entries: rows.slice(0, PAGE).map((r) => ({
        id: r.id,
        at: r.at,
        who: r.who,
        ...(r.user_id && { userId: r.user_id }),
        ...(r.email && { email: r.email }),
        action: r.action,
        ...(r.conn && { conn: r.conn }),
        ...(r.queue && { queue: r.queue }),
        ...(r.detail && { detail: r.detail }),
      })),
      more: rows.length > PAGE,
    }
  }
}

/**
 * What a write did, in words, from its method and path under /api (`/c/<conn>/queues/<queue>/…`),
 * and its JSON body when it says more (how many jobs, which limit). `target` is the email of the
 * person an admin change names by account id, read before the change. Undefined for paths that
 * change nothing (tests, refresh).
 */
export function describeWrite(
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
  target?: string
): { action: string; conn?: string; queue?: string; detail?: string } | undefined {
  // Only plain values from the body; anything else reads as empty.
  const f = (k: string) => {
    const v = body?.[k]
    return typeof v === 'string' || typeof v === 'number' ? String(v) : ''
  }
  const p = path.replace(/^\/api/, '')
  if (/\/test$|\/queues\/refresh$/.test(p)) return undefined
  const dec = (s: string) => {
    try {
      return decodeURIComponent(s)
    } catch {
      return s
    }
  }
  const q = /^\/c\/([^/]+)\/queues\/([^/]+)(\/.*)?$/.exec(p)
  if (q) {
    const [, conn, queue, rest = ''] = q
    const where = { conn: dec(conn), queue: dec(queue) }
    let m: RegExpExecArray | null
    if ((m = /^\/jobs\/([^/]+)\/(retry|promote|remove|duplicate)$/.exec(rest)))
      return { ...where, action: `${m[2]} job`, detail: `job ${dec(m[1])}` }
    if (rest === '/jobs' && method === 'POST')
      return {
        ...where,
        action: 'add job',
        detail: [f('name'), f('delay') && `delay ${f('delay')} ms`, f('priority') && `priority ${f('priority')}`]
          .filter(Boolean)
          .join(', '),
      }
    if ((m = /^\/jobs\/([^/]+)$/.exec(rest)) && method === 'PATCH')
      return {
        ...where,
        action: 'change job',
        detail: [
          `job ${dec(m[1])}`,
          f('delay') && `delay ${f('delay')} ms`,
          f('priority') && `priority ${f('priority')}`,
        ]
          .filter(Boolean)
          .join(', '),
      }
    if ((m = /^\/jobs\/([^/]+)\/data$/.exec(rest)))
      return { ...where, action: 'edit job data', detail: `job ${dec(m[1])}` }
    if ((m = /^\/jobs-bulk\/(retry|promote|remove)$/.exec(rest))) {
      const ids = Array.isArray(body?.ids) ? body.ids.length : undefined
      return {
        ...where,
        action: `${m[1]} jobs`,
        detail: ids !== undefined ? `${ids} selected` : `every job matching a filter in ${f('tab') || 'all'}`,
      }
    }
    if ((m = /^\/bulk\/(retry|promote|clean|drain)$/.exec(rest)))
      return { ...where, action: `${m[1]} queue`, detail: body?.all === true ? 'all, in steps of 1,000' : undefined }
    if ((m = /^\/schedulers\/([^/]+)(\/run)?$/.exec(rest)))
      return { ...where, action: m[2] ? 'run scheduler' : 'remove scheduler', detail: dec(m[1]) }
    if (rest === '/settings/limits')
      return {
        ...where,
        action: `set ${f('kind') || 'a'} limit`,
        detail:
          f('value') && f('value') !== '0'
            ? `${f('value')}${f('duration') ? ` per ${f('duration')} ms` : ''}`
            : 'removed',
      }
    if (rest === '/error-groups/state') {
      const verbs: Record<string, string> = {
        resolve: 'resolve error',
        reopen: 'reopen error',
        mute: 'mute error',
        unmute: 'unmute error',
        restore: 'undo error change',
      }
      const how: Record<string, string> = {
        '1h': 'for 1 hour',
        '24h': 'for 24 hours',
        worse: 'until it gets worse',
        forever: 'until unmuted',
      }
      // How long goes with the verb, ahead of the fingerprint, which is long and truncates.
      const action = [verbs[f('action')] ?? 'change error', f('action') === 'mute' && how[f('mode')]]
      return { ...where, action: action.filter(Boolean).join(' '), detail: f('fp') || undefined }
    }
    if (rest === '/attention')
      return {
        ...where,
        action: body?.dismissed === false ? 'restore to Needs attention' : 'dismiss from Needs attention',
      }
    if (rest === '/pause' || rest === '/resume' || rest === '/obliterate')
      return { ...where, action: `${rest.slice(1)} queue` }
    return { ...where, action: `${method} ${rest}` }
  }
  let m: RegExpExecArray | null
  // Revokes are recorded by their route, which knows the token's name before it is gone.
  if (/^\/tokens(\/|$)/.test(p))
    return method === 'POST'
      ? {
          action: body?.service === true ? 'add service token' : 'add API token',
          detail: [f('name'), f('role')].filter(Boolean).join(', ') || undefined,
        }
      : undefined
  if ((m = /^\/c\/([^/]+)\/alerts(?:\/([^/]+))?(\/mute)?$/.exec(p))) {
    const action = m[3] ? (body?.until ? 'mute alert rule' : 'unmute alert rule') : `${verb(method)} alert rule`
    return { action, conn: dec(m[1]), detail: f('name') || m[2] || undefined }
  }
  if (p === '/settings/redaction')
    return {
      action: 'change redaction',
      detail: `${Array.isArray(body?.fields) ? body.fields.length : 0} fields${body?.defaults === false ? ', common secret names off' : ''}`,
    }
  if ((m = /^\/c\/([^/]+)\/settings\/grouping$/.exec(p))) return { action: 'change queue grouping', conn: dec(m[1]) }
  if ((m = /^\/connections(?:\/([^/]+))?$/.exec(p)))
    return { action: `${verb(method)} connection`, conn: m[1] ? dec(m[1]) : f('name') || undefined }
  if ((m = /^\/destinations(?:\/([^/]+))?$/.exec(p)))
    return { action: `${verb(method)} alert destination`, detail: f('label') || m[1] || undefined }
  if (p === '/auth/update-user' && typeof body?.name === 'string')
    return { action: 'change own name', detail: f('name') }
  // Never the passwords themselves: only whether other sessions were signed out.
  if (p === '/auth/change-password')
    return {
      action: 'change own password',
      detail: body?.revokeOtherSessions === true ? 'signed out other sessions' : undefined,
    }
  if (p === '/auth/set-password') return { action: 'set own password' }
  if (p === '/auth/change-email') return { action: 'change own email', detail: f('newEmail') || undefined }
  if ((m = /^\/auth\/admin\/(create-user|set-role|remove-user|set-user-password|ban-user|unban-user)$/.exec(p))) {
    // By email, which still says who it was once the account (and its id) is gone.
    const who = f('email') || target || f('userId')
    const what: Record<string, string> = {
      'create-user': 'add person',
      'set-role': `set role to ${f('role')}`,
      'remove-user': 'remove person',
      'set-user-password': 'reset password',
      'ban-user': 'ban person',
      'unban-user': 'unban person',
    }
    return { action: what[m[1]], detail: who || undefined }
  }
  return undefined
}

const verb = (method: string) => (method === 'POST' ? 'add' : method === 'DELETE' ? 'remove' : 'change')

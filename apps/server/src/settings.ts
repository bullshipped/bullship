// Per-connection settings that the app edits, such as queue grouping. Connections from the
// environment have no saved entry, so settings live in their own file, keyed by connection id:
//   <dataDir>/settings.json, next to connections.json
//   { "version": 1, "connections": { "<id>": { "grouping": { "on", "sep", "depth" } } } }
// The whole file is a few hundred bytes per connection; it is read once and rewritten atomically.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_GROUPING, GROUP_SEPS, type GroupingSettings } from '@bullship/shared'

interface ConnectionSettings {
  grouping?: GroupingSettings
}

interface SettingsFile {
  version: 1
  connections: Record<string, ConnectionSettings>
}

export class SettingsError extends Error {}

export class SettingsStore {
  private readonly dir: string
  private readonly file: string
  private data: SettingsFile

  constructor(dir: string) {
    this.dir = dir
    this.file = join(dir, 'settings.json')
    this.data = { version: 1, connections: {} }
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as SettingsFile
      if (parsed && typeof parsed.connections === 'object') this.data = { version: 1, connections: parsed.connections }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`Ignoring unreadable ${this.file}: ${(e as Error).message}`)
    }
  }

  grouping(connectionId: string): GroupingSettings {
    return { ...DEFAULT_GROUPING, ...this.data.connections[connectionId]?.grouping }
  }

  setGrouping(connectionId: string, input: unknown): GroupingSettings {
    const g = parseGrouping(input)
    this.data.connections[connectionId] = { ...this.data.connections[connectionId], grouping: g }
    this.save()
    return g
  }

  /** Drops a connection's settings, for when a saved connection is removed. */
  remove(connectionId: string) {
    if (!(connectionId in this.data.connections)) return
    delete this.data.connections[connectionId]
    this.save()
  }

  private save() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmp, this.file)
  }
}

function parseGrouping(input: unknown): GroupingSettings {
  const o = (input ?? {}) as Record<string, unknown>
  if (typeof o.on !== 'boolean') throw new SettingsError('on must be true or false')
  if (!(GROUP_SEPS as readonly unknown[]).includes(o.sep)) throw new SettingsError(`sep must be one of ${GROUP_SEPS.join(' ')}`)
  if (o.depth !== 1 && o.depth !== 2) throw new SettingsError('depth must be 1 or 2')
  return { on: o.on, sep: o.sep as GroupingSettings['sep'], depth: o.depth }
}

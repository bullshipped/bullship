import { homedir } from 'node:os'
import { join } from 'node:path'

export interface ConnectionConfig {
  id: string
  name: string
  url: string
  prefix: string
}

export interface Config {
  port: number
  host: string
  /** Connections from environment variables; connections added in the app are in the data dir. */
  connections: ConnectionConfig[]
  /** Where connections added in the app are saved (connections.json). */
  dataDir: string
  /** Encrypts saved connection URLs when set. */
  secretKey?: string
  /** False locks connections to the environment: the app cannot add or remove any. */
  connectionsEditable: boolean
}

const URL_VAR = /^BULLSHIP_REDIS_URL_([A-Z0-9_]+)$/

/**
 * Connections come from the environment:
 *   BULLSHIP_REDIS_URL_<NAME>=redis://host:6379
 *   BULLSHIP_REDIS_URL_<NAME>_PREFIX=bull   (optional, default "bull")
 * REDIS_URL alone gives one connection named "default". With neither, Bullship starts with no
 * connections and the app asks for one.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const connections: ConnectionConfig[] = []
  for (const [key, value] of Object.entries(env)) {
    const match = URL_VAR.exec(key)
    if (!match || !value || key.endsWith('_PREFIX')) continue
    const name = match[1]
    connections.push({
      id: name.toLowerCase().replace(/_/g, '-'),
      name: name.charAt(0) + name.slice(1).toLowerCase().replace(/_/g, ' '),
      url: value,
      prefix: env[`${key}_PREFIX`] || 'bull',
    })
  }
  if (connections.length === 0 && env.REDIS_URL) {
    connections.push({
      id: 'default',
      name: 'Default',
      url: env.REDIS_URL,
      prefix: env.BULLSHIP_PREFIX || 'bull',
    })
  }
  connections.sort((a, b) => a.name.localeCompare(b.name))
  return {
    port: Number(env.PORT) || 3200,
    host: env.HOST || '0.0.0.0',
    connections,
    dataDir: env.BULLSHIP_DATA_DIR || join(homedir(), '.bullship'),
    secretKey: env.BULLSHIP_SECRET_KEY || undefined,
    connectionsEditable: env.BULLSHIP_CONNECTIONS_EDITABLE !== 'false',
  }
}

// BULLSHIP_BLOCK_PRIVATE_ADDRESSES=true: Redis connections and alert destinations added in the
// app may not reach loopback, private, link-local (cloud metadata) or other non-public addresses,
// for a Bullship whose admins shouldn't see into the network it runs in, such as a hosted one.
// The address is checked when the name is resolved for the connection itself, so a DNS answer
// that changes between a check and the connect can't get past it.
import { lookup } from 'node:dns/promises'
import type { LookupFunction } from 'node:net'
import { BlockList, isIP } from 'node:net'
import { Redis, type RedisOptions } from 'ioredis'

let blocking = false

/** Turns the check on or off for the whole process (from BULLSHIP_BLOCK_PRIVATE_ADDRESSES). */
export function blockPrivateAddresses(on: boolean) {
  blocking = on
}

export class BlockedAddressError extends Error {}

const blocked = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  blocked.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  blocked.addSubnet(net, bits, 'ipv6')

/** True for an address Bullship may not reach while blocking is on. */
export function isBlocked(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1]
  if (mapped) return blocked.check(mapped, 'ipv4')
  const family = isIP(address)
  return family === 0 || blocked.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

/** Resolves a host name to one address it may reach, or throws BlockedAddressError. */
async function publicAddress(host: string): Promise<{ address: string; family: number }> {
  const bare = host.replace(/^\[(.*)\]$/, '$1')
  const all = isIP(bare) ? [{ address: bare, family: isIP(bare) }] : await lookup(bare, { all: true })
  // Every address the name has must be public: a client may pick any of them.
  const bad = all.find((a) => isBlocked(a.address))
  if (!all.length || bad)
    throw new BlockedAddressError(
      `${host}${bad && bad.address !== bare ? ` (${bad.address})` : ''} is a private or local address, which this Bullship doesn't connect to`
    )
  return all[0]!
}

/**
 * Throws BlockedAddressError for a URL's host that is a blocked IP address. Node calls an HTTP
 * request's lookup only for names, so addresses written as such are checked here.
 */
export function assertAllowedAddress(hostname: string) {
  const bare = hostname.replace(/^\[(.*)\]$/, '$1')
  if (blocking && isIP(bare) && isBlocked(bare))
    throw new BlockedAddressError(`${hostname} is a private or local address, which this Bullship doesn't connect to`)
}

/** A node:net lookup that refuses blocked addresses, for HTTP requests to names. Undefined while blocking is off. */
export function guardedLookup(): LookupFunction | undefined {
  if (!blocking) return undefined
  return (hostname, options, callback) => {
    publicAddress(hostname).then(
      ({ address, family }) => (options.all ? callback(null, [{ address, family }]) : callback(null, address, family)),
      (error: Error) => callback(Object.assign(error, { code: 'EBLOCKED' }), '', 0)
    )
  }
}

/**
 * A client for a Redis URL entered in the app. While blocking is on, the host is resolved and
 * checked first and the client connects to that address (TLS still checks the certificate for the
 * name), so it keeps reaching the address that was checked when it reconnects. guard false is
 * for URLs from the environment, which whoever runs Bullship set.
 */
export async function redisClient(url: string, options: RedisOptions, guard = true): Promise<Redis> {
  if (!blocking || !guard) return new Redis(url, options)
  const u = new URL(url)
  const bare = u.hostname.replace(/^\[(.*)\]$/, '$1')
  const { address, family } = await publicAddress(bare)
  const db = Number(u.pathname.slice(1))
  return new Redis({
    ...options,
    host: address,
    family,
    port: Number(u.port) || 6379,
    ...(u.username && { username: decodeURIComponent(u.username) }),
    ...(u.password && { password: decodeURIComponent(u.password) }),
    ...(Number.isInteger(db) && db > 0 && { db }),
    ...(u.protocol === 'rediss:' && { tls: isIP(bare) ? {} : { servername: bare } }),
  })
}

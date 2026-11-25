// Connections added in the app: saved to <dataDir>/connections.json, against a real Redis
// (REDIS_URL, default redis://localhost:6379).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { ConnectionStore } from '../src/connections.ts'
import { RedisPool } from '../src/redis-pool.ts'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const dir = mkdtempSync(join(tmpdir(), 'bullship-conn-'))
const dataDir = join(dir, 'data')
const env = [{ id: 'staging', name: 'Staging', url: 'redis://staging.example:6379', prefix: 'bull' }]
const pools: RedisPool[] = []
const open = (opts: { secretKey?: string; editable?: boolean } = {}) => {
  const pool = new RedisPool(env)
  pools.push(pool)
  return { pool, store: new ConnectionStore(env, pool, { dataDir, editable: true, ...opts }) }
}

after(async () => {
  await Promise.all(pools.map((p) => p.close()))
  rmSync(dir, { recursive: true, force: true })
})

test('a Redis that does not answer is not saved, and the error says why', async () => {
  const { store } = open()
  await assert.rejects(store.add({ name: 'Down', url: 'redis://127.0.0.1:1' }), /ECONNREFUSED/)
  assert.deepEqual(
    store.list().map((c) => c.id),
    ['staging']
  )
})

test('saved connections survive a restart, encrypted and readable only by the owner', async () => {
  const first = open({ secretKey: 'k1' })
  await first.store.add({ name: 'Prod EU', url, prefix: 'jobs' })
  const file = join(dataDir, 'connections.json')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(dataDir).mode & 0o777, 0o700)
  assert.ok(!readFileSync(file, 'utf8').includes(new URL(url).host), 'URL is stored encrypted')

  const restarted = open({ secretKey: 'k1' })
  const prod = restarted.store.list().find((c) => c.id === 'prod-eu')
  assert.deepEqual(prod, { id: 'prod-eu', name: 'Prod EU', url, prefix: 'jobs' })
  assert.equal(await (await restarted.pool.get('prod-eu')).ping(), 'PONG')
  assert.equal(restarted.store.info(prod!).source, 'saved')
  assert.equal(restarted.store.info(prod!).host, `${new URL(url).hostname}:${new URL(url).port || 6379}`)

  // Grouping is part of the saved connection; env connections can't change theirs here.
  restarted.store.setGrouping('prod-eu', { on: true, sep: ':', depth: 2 })
  assert.throws(
    () => restarted.store.setGrouping('staging', { on: false, sep: '.', depth: 1 }),
    /environment variables/
  )
  assert.deepEqual(open({ secretKey: 'k1' }).store.grouping('prod-eu'), { on: true, sep: ':', depth: 2 })

  const wrongKey = open({ secretKey: 'k2' })
  assert.deepEqual(
    wrongKey.store.list().map((c) => c.id),
    ['staging']
  )
})

test('saved connections can be removed; environment ones cannot, and the lock blocks both', async () => {
  const locked = open({ secretKey: 'k1', editable: false })
  await assert.rejects(locked.store.add({ name: 'Other', url }), (e: Error & { status?: number }) => e.status === 403)
  await assert.rejects(locked.store.remove('prod-eu'), (e: Error & { status?: number }) => e.status === 403)

  const { store, pool } = open({ secretKey: 'k1' })
  await assert.rejects(store.remove('staging'), /environment variable/)
  await store.remove('prod-eu')
  assert.equal(pool.connection('prod-eu'), undefined)
  assert.deepEqual(
    open({ secretKey: 'k1' })
      .store.list()
      .map((c) => c.id),
    ['staging']
  )
})

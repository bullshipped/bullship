// Connections added in the app: saved to <dataDir>/connections.json, against a real Redis
// (REDIS_URL, default redis://localhost:6379).
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { connectionProblems } from '@bullship/shared'
import { AlertService } from '../src/alerts.ts'
import { testConnection } from '../src/connection-health.ts'
import { ConnectionStore } from '../src/connections.ts'
import { blockPrivateAddresses, isBlocked } from '../src/net-guard.ts'
import { QueueService } from '../src/queues.ts'
import { RedisPool } from '../src/redis-pool.ts'

const url = process.env.REDIS_URL || 'redis://localhost:6379'
const dir = mkdtempSync(join(tmpdir(), 'bullship-conn-'))
const dataDir = join(dir, 'data')
const env = [{ id: 'staging', name: 'Staging', url: 'redis://staging.example:6379', prefix: 'bull' }]
const pools: RedisPool[] = []
const open = async (opts: { secretKey?: string; editable?: boolean } = {}) => {
  const pool = new RedisPool(env)
  pools.push(pool)
  return { pool, store: await ConnectionStore.open(env, pool, { dataDir, editable: true, ...opts }) }
}

after(async () => {
  await Promise.all(pools.map((p) => p.close()))
  rmSync(dir, { recursive: true, force: true })
})

test('a Redis that does not answer is not saved, and the error says why', async () => {
  const { store } = await open()
  await assert.rejects(store.add({ name: 'Down', url: 'redis://127.0.0.1:1' }), /ECONNREFUSED/)
  assert.deepEqual(
    store.list().map((c) => c.id),
    ['staging']
  )
})

test('saved connections survive a restart, encrypted and readable only by the owner', async () => {
  const first = await open({ secretKey: 'k1' })
  await first.store.add({ name: 'Prod EU', url, prefix: 'jobs' })
  const file = join(dataDir, 'connections.json')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(dataDir).mode & 0o777, 0o700)
  assert.ok(!readFileSync(file, 'utf8').includes(new URL(url).host), 'URL is stored encrypted')

  const restarted = await open({ secretKey: 'k1' })
  const prod = restarted.store.list().find((c) => c.id === 'prod-eu')
  assert.deepEqual(
    { ...prod, addedAt: undefined },
    { id: 'prod-eu', name: 'Prod EU', url, prefix: 'jobs', addedAt: undefined }
  )
  assert.ok(prod!.addedAt! > 0, 'when it was added is saved too')
  assert.equal(await (await restarted.pool.get('prod-eu')).ping(), 'PONG')
  assert.equal(restarted.store.info(prod!).source, 'saved')
  assert.equal(restarted.store.info(prod!).host, `${new URL(url).hostname}:${new URL(url).port || 6379}`)

  // Grouping is part of the saved connection; env connections can't change theirs here.
  await restarted.store.setGrouping('prod-eu', { on: true, sep: ':', depth: 2 })
  await assert.rejects(
    restarted.store.setGrouping('staging', { on: false, sep: '.', depth: 1 }),
    /environment variables/
  )
  assert.deepEqual((await open({ secretKey: 'k1' })).store.grouping('prod-eu'), { on: true, sep: ':', depth: 2 })

  const wrongKey = await open({ secretKey: 'k2' })
  assert.deepEqual(
    wrongKey.store.list().map((c) => c.id),
    ['staging']
  )
})

test('saved connections can be removed; environment ones cannot, and the lock blocks both', async () => {
  const locked = await open({ secretKey: 'k1', editable: false })
  await assert.rejects(locked.store.add({ name: 'Other', url }), (e: Error & { status?: number }) => e.status === 403)
  await assert.rejects(locked.store.remove('prod-eu'), (e: Error & { status?: number }) => e.status === 403)

  const { store, pool } = await open({ secretKey: 'k1' })
  await assert.rejects(store.remove('staging'), /environment variable/)
  await store.remove('prod-eu')
  assert.equal(pool.connection('prod-eu'), undefined)
  assert.deepEqual(
    (await open({ secretKey: 'k1' })).store.list().map((c) => c.id),
    ['staging']
  )
})

test('editing keeps the saved password when the masked URL comes back, and info never carries it', async () => {
  const { store } = await open()
  const withPassword = url.replace(/^(rediss?:\/\/)/, '$1:not-a-real-password@')
  // Redis without requirepass accepts AUTH-less clients only, so test the masking on a saved entry directly.
  const added = await store.add({ name: 'Masked', url })
  Object.assign(added, { url: withPassword })
  const info = store.info(added)
  assert.equal(info.masked.includes('not-a-real-password'), false)
  assert.equal(JSON.stringify(info).includes('not-a-real-password'), false)
  const renamed = await store.update(added.id, { name: 'Masked 2', url: info.masked, prefix: 'jobs' })
  assert.equal(renamed.id, added.id)
  assert.equal(renamed.name, 'Masked 2')
  assert.equal(renamed.prefix, 'jobs')
  assert.equal(renamed.url, withPassword)
  await store.remove(added.id)
})

test('each install seals URLs with its own salt, and URLs sealed by older versions are sealed again', async () => {
  // As versions before the salt file sealed them: scrypt of the key with a fixed salt, then AES-256-GCM.
  const oldKey = scryptSync('k1', 'bullship-connections-v1', 32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', oldKey, iv)
  const body = Buffer.concat([cipher.update(url, 'utf8'), cipher.final()])
  const sealed = ['v1', iv, cipher.getAuthTag(), body].map((p) => (typeof p === 'string' ? p : p.toString('base64')))
  const legacyDir = join(dir, 'legacy')
  mkdirSync(legacyDir, { mode: 0o700 })
  const file = join(legacyDir, 'connections.json')
  writeFileSync(
    file,
    JSON.stringify({ connections: [{ id: 'old', name: 'Old', prefix: 'bull', encryptedUrl: sealed.join('.') }] })
  )

  const pool = new RedisPool([])
  pools.push(pool)
  const store = await ConnectionStore.open([], pool, { dataDir: legacyDir, secretKey: 'k1', editable: true })
  assert.equal(store.list()[0]?.url, url)
  const resealed = JSON.parse(readFileSync(file, 'utf8')).connections[0].encryptedUrl as string
  assert.match(resealed, /^v2\./)
  assert.equal(statSync(join(legacyDir, 'secret-salt')).mode & 0o777, 0o600)

  // The same key on another install has another salt, so it opens nothing from this one.
  const otherDir = join(dir, 'other')
  mkdirSync(otherDir, { mode: 0o700 })
  writeFileSync(join(otherDir, 'connections.json'), readFileSync(file))
  const other = await ConnectionStore.open([], pool, { dataDir: otherDir, secretKey: 'k1', editable: true })
  assert.deepEqual(other.list(), [])
})

test('BullMQ warns about any eviction policy but noeviction, and Redis before 6.2; Redis Cluster is not supported', () => {
  assert.deepEqual(connectionProblems({ version: '6.2.0', policy: 'noeviction' }), [])
  assert.deepEqual(connectionProblems({ version: '6.0.16', policy: 'noeviction' }), ['version'])
  assert.deepEqual(connectionProblems({ version: '7.2.4', policy: 'allkeys-lru' }), ['eviction'])
  assert.deepEqual(connectionProblems({ version: '7.2.4', policy: 'noeviction', mode: 'cluster' }), ['cluster'])
  assert.deepEqual(connectionProblems({ version: '7.2.4', policy: 'noeviction', mode: 'standalone' }), [])
  // Managed hosts that hide INFO fields are not flagged for what they hide.
  assert.deepEqual(connectionProblems({}), [])
})

test('BULLSHIP_BLOCK_PRIVATE_ADDRESSES keeps app-added connections and webhooks off local networks', async () => {
  for (const a of [
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '::1',
    'fd00:ec2::254',
    '::ffff:10.0.0.1',
  ])
    assert.ok(isBlocked(a), a)
  for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '172.32.0.1']) assert.ok(!isBlocked(a), a)

  const { pool, store } = await open()
  const alerts = await AlertService.open(pool, new QueueService(pool), { dataDir: join(dir, 'alerts') })
  blockPrivateAddresses(true)
  try {
    // A name is checked by what it resolves to, not by how it looks; nothing is connected to.
    for (const target of ['redis://127.0.0.1:6379', 'redis://localhost:6379']) {
      assert.match((await testConnection(target, 'bull')).error ?? '', /private or local address/, target)
      await assert.rejects(store.add({ name: `Local ${target.length}`, url: target }), /private or local address/)
    }
    for (const target of ['http://127.0.0.1:9/hook', 'http://localhost:9/hook', 'http://[::1]:9/hook']) {
      const hook = await alerts.testUnsaved({ kind: 'webhook', target })
      assert.equal(hook.ok, false)
      assert.match(hook.error ?? '', /private or local address/, target)
    }
    // The environment's own connections are whoever runs Bullship's choice, and still connect.
    const envPool = new RedisPool([{ id: 'env', name: 'Env', url, prefix: 'bull', envVar: 'REDIS_URL' }])
    pools.push(envPool)
    assert.equal(await (await envPool.get('env')).ping(), 'PONG')
    assert.equal((await testConnection(url, 'bull', false)).ok, true)
  } finally {
    blockPrivateAddresses(false)
  }
})

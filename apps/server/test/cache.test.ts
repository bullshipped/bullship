// SharedResults' refresh-ahead, on mocked timers: polls of a busy key never wait for the computation,
// and a key polled rarely, or no longer polled, costs no background reads.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { SharedResults } from '../src/cache.ts'

const settle = () => new Promise((resolve) => setImmediate(resolve))

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }))
afterEach(() => mock.timers.reset())

function counted() {
  let calls = 0
  return {
    compute: async () => ({ call: ++calls, at: Date.now() }),
    calls: () => calls,
  }
}

/** Moves the clock to `ms` in 100 ms steps, letting each step's timers and promises run, as real time would. */
async function at(ms: number) {
  while (Date.now() < ms) {
    mock.timers.tick(Math.min(100, ms - Date.now()))
    await settle()
  }
}

test('a key polled every 3 s is refreshed just before each poll: polls never wait, and it costs no extra reads', async () => {
  const results = new SharedResults<{ call: number; at: number }>({ max: 8, ttlMs: 2_000, refreshAhead: 4_000 })
  const { compute, calls } = counted()
  await results.run('k', compute)
  await at(3_000)
  await results.run('k', compute) // the second poll: now the key counts as polled
  assert.equal(calls(), 2)

  const polls = [6_000, 9_000, 12_000, 15_000, 18_000, 21_000, 24_000, 27_000, 30_000]
  for (const poll of polls) {
    await at(poll)
    const before = calls()
    const value = await results.run('k', compute)
    assert.equal(calls(), before, `the poll at ${poll} ms started no computation of its own`)
    assert.ok(poll - value.at < 2_000, `the poll at ${poll} ms got a value ${poll - value.at} ms old`)
  }
  // One computation per poll, as without refreshing ahead (a fixed 2 s cycle would make 14).
  assert.equal(calls(), 2 + polls.length)

  // Polls stop: at most the one refresh planned for the poll that never came.
  await at(60_000)
  assert.ok(calls() <= 3 + polls.length, `${calls()} computations`)
})

test('a key polled every 10 s is computed only when read', async () => {
  const results = new SharedResults<{ call: number; at: number }>({ max: 8, ttlMs: 2_000, refreshAhead: 4_000 })
  const { compute, calls } = counted()
  for (const poll of [0, 10_000, 20_000, 30_000]) {
    await at(poll)
    assert.equal((await results.run('k', compute)).at, poll)
  }
  await at(60_000)
  assert.equal(calls(), 4)
})

test('a poll during a background refresh waits for it; a refresh that ends after an invalidation is dropped', async () => {
  const results = new SharedResults<{ call: number; at: number }>({ max: 8, ttlMs: 2_000, refreshAhead: 4_000 })
  let release: (() => void) | undefined
  let calls = 0
  let slow = false
  const compute = async () => {
    const call = ++calls
    if (slow) await new Promise<void>((resolve) => (release = resolve))
    return { call, at: Date.now() }
  }
  await results.run('k', compute)
  await at(3_000)
  await results.run('k', compute)
  slow = true
  await at(5_800) // the refresh ahead of the poll due at 6 s starts, and waits on Redis
  assert.equal(calls, 3)
  const during = results.run('k', compute)
  assert.equal(calls, 3, 'the poll did not start a second read')
  results.invalidate('k') // a write
  release!()
  assert.equal((await during).call, 3)
  slow = false
  const value = await results.run('k', compute)
  assert.equal(value.call, 4)
})

test(
  'with staleMs, a stale value is served at once while one read replaces it; past staleMs reads wait',
  { timeout: 5_000 },
  async () => {
    const results = new SharedResults<{ call: number; at: number }>({ max: 8, ttlMs: 10_000, staleMs: 600_000 })
    let release: (() => void) | undefined
    let calls = 0
    let slow = false
    const compute = async () => {
      const call = ++calls
      if (slow) await new Promise<void>((resolve) => (release = resolve))
      return { call, at: Date.now() }
    }
    await results.run('k', compute)
    slow = true
    await at(15_000)
    // Both callers get the stale value without waiting on the read it started, and share that one read.
    const [first, second] = await Promise.all([results.run('k', compute), results.run('k', compute)])
    assert.deepEqual([first.call, second.call, calls], [1, 1, 2])
    release!()
    await settle()
    assert.equal((await results.run('k', compute)).call, 2)

    slow = false
    await at(135_000) // unused for two minutes, still within staleMs: served at once
    assert.equal((await results.run('k', compute)).call, 2)
    await settle()
    await at(135_000 + 700_000) // past staleMs: this caller waits for a fresh read
    assert.equal((await results.run('k', compute)).call, 4)
  }
)

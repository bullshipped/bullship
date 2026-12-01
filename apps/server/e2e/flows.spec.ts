// The main flows, signed in as the admin, on the queues e2e/serve.ts seeds. They run in order:
// later flows see the jobs earlier ones retried or added.
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { expect, open, test } from './fixtures.ts'

test('the queue list puts the queue that needs attention first, and filters by name', async ({ page, shot }) => {
  await open(page, '#/c/default', 'Queues')
  const main = page.getByRole('main')
  await expect(main.getByRole('region', { name: 'Queues that need attention' })).toContainText('reports.daily')
  const rows = main.getByRole('link', { name: /^(reports\.daily|email\.send) / })
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText('reports.daily')
  await expect(rows.first()).toContainText('Stalled')
  await shot('queue-list')

  await main.getByPlaceholder('Filter by name').fill('email')
  await expect(rows).toHaveCount(1)
  await rows.first().click()
  await expect(page.getByRole('heading', { level: 1, name: 'email.send' })).toBeVisible()
})

test('the attention badge shows only while a queue needs attention, and never moves the page', async ({
  page,
  shot,
}, info) => {
  test.setTimeout(180_000)
  await open(page, '#/c/default', 'Queues')
  const main = page.getByRole('main')
  const badge = main.getByRole('region', { name: 'Queues that need attention' })
  await expect(badge).toContainText('1 queue needs attention')
  // Where the overview's top edge sits on every frame from here on.
  await page.evaluate(() => {
    const w = globalThis as any
    w.tops = new Set<number>()
    const sample = () => {
      w.tops.add(w.document.querySelector('[aria-label="Overview"]').getBoundingClientRect().top)
      w.requestAnimationFrame(sample)
    }
    sample()
  })

  // reports.daily stalls on its waiting jobs; with them gone every queue is fine, and nothing says so.
  const connection = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: null })
  const reports = new Queue('reports.daily', { connection, prefix: `bse2e${info.project.name}` })
  try {
    // A drain adds no event to the queue's stream, so the queue list keeps a quiet queue's counts
    // until the minute turns: the badge goes up to a minute later, plus a poll.
    await reports.drain()
    await expect(badge).toHaveCount(0, { timeout: 90_000 })
    await expect(main).not.toContainText(/queues? needs? attention/)
    await shot('queue-list-healthy')
  } finally {
    for (let i = 1; i <= 3; i++) await reports.add('daily', { day: i })
    await reports.close()
    await connection.quit()
  }
  await expect(badge).toContainText('1 queue needs attention', { timeout: 60_000 })
  expect(await page.evaluate(() => [...(globalThis as any).tops]), 'the overview never moved').toHaveLength(1)
})

test('the queue page lists each state, and a filter narrows the failed jobs', async ({ page, shot }) => {
  await open(page, '#/c/default/q/email.send', 'email.send')
  const states = page.getByRole('tablist', { name: 'Job states' })
  await expect(states.getByRole('tab', { name: 'Failed 6' })).toBeVisible()
  await expect(states.getByRole('tab', { name: 'Completed 4' })).toBeVisible()
  await expect(states.getByRole('tab', { name: 'Delayed 1' })).toBeVisible()
  await shot('queue-page')

  await states.getByRole('tab', { name: /^Failed/ }).click()
  const jobs = page.getByRole('row', { name: /^Select job / })
  await expect(jobs).toHaveCount(6)
  await page.getByRole('textbox', { name: 'Search jobs by ID or name' }).fill('4')
  await expect(jobs).toHaveCount(1)
  await expect(jobs.first()).toContainText('user4@example.com')
  await shot('queue-page-filtered')
})

test('a failed job shows its error, and Retry sends it back to waiting', async ({ page, shot }) => {
  await open(page, '#/c/default/q/email.send/j/6', /6/)
  await expect(page.getByRole('main')).toContainText('SMTPError: 421 try again later for user6@example.com')
  await expect(page.getByRole('complementary')).toContainText('Failed')
  await shot('job-page')

  await page
    .getByRole('button', { name: /^Retry/ })
    .first()
    .click()
  await expect(page.getByRole('complementary').getByRole('definition').first()).toHaveText('Waiting')
  await shot('job-page-retried')
})

test('Add job adds a job the queue then counts as waiting', async ({ page, shot }) => {
  await open(page, '#/c/default/q/email.send', 'email.send')
  await page.getByRole('button', { name: 'Add job' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add job' })
  await dialog.getByRole('combobox', { name: /^Name/ }).fill('welcome')
  await dialog.getByRole('textbox', { name: 'Data JSON' }).fill('{"to":"new@example.com"}')
  await shot('add-job')
  await dialog.getByRole('button', { name: 'Add job' }).click()
  const added = page.getByRole('dialog', { name: 'Job added' })
  await expect(added).toContainText('is in email.send')
  await shot('job-added')
  await added.getByRole('button', { name: 'Open job' }).click()
  await expect(page.getByRole('complementary').getByRole('definition').first()).toHaveText('Waiting')
  await page.getByRole('tab', { name: 'Data' }).click()
  await expect(page.getByRole('main')).toContainText('new@example.com')
  // Job 6, retried above, waits too. (The state tabs keep the counts their rows were read with,
  // and show new arrivals in a pill, so the header is where the count moves.)
  await open(page, '#/c/default/q/email.send', 'email.send')
  await expect(page.getByRole('region', { name: 'Queue health' })).toContainText(/Waiting\s*2/)
})

test('one click on a column header sorts a list too long to sort in the browser, and nothing else moves', async ({
  page,
  shot,
}, info) => {
  test.setTimeout(120_000)
  // Over 50 queues, so the server sorts and pages the list (fewer are sorted in the browser).
  const prefix = `bse2e${info.project.name}`
  const connection = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: null })
  const extra = Array.from(
    { length: 60 },
    (_, i) => new Queue(`sort.q${String(i).padStart(2, '0')}`, { connection, prefix })
  )
  try {
    for (const q of extra) await q.add('x', {})
    // Bullship rediscovers queues every 10 s; open the list once it has all 62.
    await expect
      .poll(async () => ((await (await page.request.get('/api/c/default/queues?pageSize=1')).json()) as any).total, {
        timeout: 30_000,
      })
      .toBe(62)
    await open(page, '#/c/default', 'Queues')
    const main = page.getByRole('main')
    const rows = main.locator('.qtable a.qrow')
    await expect(rows).toHaveCount(50, { timeout: 30_000 })
    // Worst first, so sort.q59 (one waiting job, the last name) is not first until the list sorts by name, Z to A.
    await expect(rows.first()).not.toContainText('sort.q59')
    // Where the table sits on the page on every frame from here on (clicks may scroll the page).
    await page.evaluate(() => {
      const w = globalThis as any
      w.tops = new Set<number>()
      const sample = () => {
        w.tops.add(Math.round(w.document.querySelector('.qtable').getBoundingClientRect().top + w.scrollY))
        w.requestAnimationFrame(sample)
      }
      sample()
    })

    // Each click shows its order before the next 3-second refresh, though the pointer and focus stay on the table.
    const header = (name: string) => main.locator('.qtable .sorth').filter({ hasText: name })
    await header('Queue').getByRole('button').click()
    await expect(header('Queue')).toHaveAttribute('aria-sort', 'ascending')
    await expect(rows.first()).toContainText('email.send', { timeout: 2_000 })
    await header('Queue').getByRole('button').click()
    await expect(header('Queue')).toHaveAttribute('aria-sort', 'descending')
    await expect(rows.first()).toContainText('sort.q59', { timeout: 2_000 })
    await header('Failed').getByRole('button').click()
    await expect(header('Failed')).toHaveAttribute('aria-sort', 'descending')
    await expect(rows.first()).toContainText('email.send', { timeout: 2_000 })
    await shot('queue-list-sorted')
    await expect(main).not.toContainText('Loading')
    expect(await page.evaluate(() => [...(globalThis as any).tops]), 'the table never moved').toHaveLength(1)
  } finally {
    await page.goto('about:blank')
    for (const q of extra) await q.obliterate({ force: true })
    for (const q of extra) await q.close()
    await connection.quit()
  }
  // The flows after this one see the two seeded queues again once Bullship rediscovers queues.
  await expect
    .poll(async () => ((await (await page.request.get('/api/c/default/queues?pageSize=1')).json()) as any).total, {
      timeout: 30_000,
    })
    .toBe(2)
})

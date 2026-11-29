// The main flows, signed in as the admin, on the queues e2e/serve.ts seeds. They run in order:
// later flows see the jobs earlier ones retried or added.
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

test('Recommendations lists every check, and says which wait for more history', async ({ page, shot }) => {
  await open(page, '#/c/default', 'Queues')
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: /^Recommendations/ })
    .click()
  await expect(page.getByRole('heading', { level: 1, name: 'Recommendations' })).toBeVisible()
  const main = page.getByRole('main')
  // The seeded queues give no check anything to say, and a new server has minutes of history.
  await expect(main.getByRole('button', { name: 'Open 0' })).toBeVisible()
  await expect(main).toContainText('Nothing to change yet, and still learning')
  for (const check of ['Worker concurrency', 'Errors retries never fix', 'Redis eviction policy'])
    await expect(main.getByRole('listitem').filter({ hasText: check })).toBeVisible()
  await expect(main.getByRole('listitem').filter({ hasText: 'Worker concurrency' })).toContainText('runs in')
  await shot('recommendations')
})

// BULLSHIP_AUTH=viewer: visitors read everything with no sign-in, and every action that changes a
// queue or job stays visible but disabled.
import { expect, open, test } from './fixtures.ts'

test('a visitor sees the queues and jobs, and no action that changes them is enabled', async ({ page, shot }) => {
  await open(page, '#/c/default', 'Queues')
  await expect(page.getByRole('main').getByRole('link', { name: /^email\.send / })).toBeVisible()
  await shot('queue-list')

  await open(page, '#/c/default/q/email.send', 'email.send')
  const health = page.getByRole('region', { name: 'Queue health' })
  for (const name of [/^Retry \d+ failed/, /^Add job/, /^Pause/])
    await expect(health.getByRole('button', { name })).toBeDisabled()
  await shot('queue-page')

  await open(page, '#/c/default/q/email.send/j/6', /6/)
  await expect(page.getByRole('main')).toContainText('SMTPError')
  await expect(page.getByRole('button', { name: /^Retry/ }).first()).toBeDisabled()
  await shot('job-page')
})

test('a visitor reads Recommendations', async ({ page, shot }) => {
  await open(page, '#/c/default/recommendations', 'Recommendations')
  await expect(page.getByRole('main')).toContainText('Redis eviction policy')
  await shot('recommendations')
})

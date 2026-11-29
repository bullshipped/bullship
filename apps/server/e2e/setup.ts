// First run: the welcome screen creates the admin account, who lands on the queue list. The
// session is saved for the flows that follow (signing in is rate limited, so it happens once).
import { join } from 'node:path'
import { expect, test } from './fixtures.ts'

test('the first person to open Bullship creates the admin account', async ({ page, shot }, info) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Welcome to Bullship' })).toBeVisible()
  await shot('welcome')
  await page.getByLabel('Name').fill('Ada Lovelace')
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByLabel(/^Password/).fill('correct horse battery')
  await page.getByRole('button', { name: 'Create admin account' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Queues' })).toBeVisible()
  await page.context().storageState({ path: join(import.meta.dirname, '.auth', `${info.project.name.slice(6)}.json`) })
})

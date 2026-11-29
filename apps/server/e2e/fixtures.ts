// The page every flow uses fails its test on any console error or uncaught exception, and `shot`
// saves a screenshot of the screen as it is to e2e-screens/<project>/<name>.png.
import { join } from 'node:path'
import { test as base, expect, type Page } from '@playwright/test'

export const test = base.extend<{ shot: (name: string) => Promise<void> }>({
  page: async ({ page }, use) => {
    const errors: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console: ${m.text()}`)
    })
    page.on('pageerror', (e) => errors.push(`uncaught: ${e.message}`))
    await use(page)
    expect(errors, 'the page logged no errors').toEqual([])
  },
  shot: async ({ page }, use, info) => {
    await use(async (name) => {
      // Let enter animations settle, so the picture is of the screen people see.
      await page.waitForTimeout(400)
      const path = join(import.meta.dirname, '../e2e-screens', info.project.name, `${name}.png`)
      await page.screenshot({ path, fullPage: true })
      await info.attach(name, { path, contentType: 'image/png' })
    })
  },
})
export { expect }

/** Opens a hash route and waits for its main heading. */
export async function open(page: Page, hash: string, heading: string | RegExp) {
  await page.goto(`/${hash}`)
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()
}

// The sidebar collapses to an icon rail on a desktop, stays collapsed across visits without the page
// shifting as it loads, and keeps every queue and count within reach. Phones keep the full sidebar.
import { expect, open, test } from './fixtures.ts'

test('the sidebar collapses to a rail whose queues and counts stay within reach', async ({ page, shot }, info) => {
  test.skip(info.project.name !== 'desktop', 'the rail is for wider screens')
  await open(page, '#/c/default', 'Queues')
  const sidebar = page.getByRole('navigation', { name: 'Main' })
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await expect.poll(async () => (await sidebar.boundingBox())?.width).toBe(49)

  // Each queue is still a link named after it; its tooltip has the failed count and health.
  const queue = sidebar.getByRole('link', { name: 'email.send' })
  await expect(queue).toBeVisible()
  await queue.hover()
  const tip = page.getByRole('tooltip')
  await expect(tip).toContainText('email.send')
  await expect(tip).toContainText((await queue.locator('.count').textContent())!)
  await shot('sidebar-rail')
  await queue.click()
  await expect(page.getByRole('heading', { level: 1, name: 'email.send' })).toBeVisible()
  await expect(sidebar.getByRole('link', { name: 'email.send' })).toHaveAttribute('aria-current', 'page')

  // [ expands it again, and collapses it, but not while typing.
  await page.keyboard.press('[')
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible()
  await page.keyboard.press('[')
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible()
  await page.getByRole('textbox', { name: 'Search jobs by ID or name' }).press('[')
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible()
})

test('a collapsed sidebar is collapsed from the first frame of the next visit', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'the rail is for wider screens')
  await page.addInitScript(() => {
    // Runs before the page's own scripts: note the sidebar's width in every frame while it loads.
    const w = globalThis as any
    w.__sidebarWidths = []
    const frame = () => {
      const el = w.document.querySelector('.sidebar')
      if (el) w.__sidebarWidths.push(el.getBoundingClientRect().width)
      if (w.__sidebarWidths.length < 30) w.requestAnimationFrame(frame)
    }
    w.requestAnimationFrame(frame)
  })
  await open(page, '#/c/default', 'Queues')
  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => (globalThis as any).__sidebarWidths.length)).toBe(30)
  const widths: number[] = await page.evaluate(() => (globalThis as any).__sidebarWidths)
  expect(new Set(widths), 'the sidebar was 49 px wide in every frame').toEqual(new Set([49]))

  await page.getByRole('button', { name: 'Expand sidebar' }).click()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Collapse sidebar' })).toBeVisible()
})

test('a phone keeps the full sidebar, even when a desktop collapsed it', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone', 'phones only')
  await page.addInitScript(() => (globalThis as any).localStorage.setItem('bullship-sidebar', 'rail'))
  await open(page, '#/c/default', 'Queues')
  await expect(page.getByRole('button', { name: /sidebar$/ })).toBeHidden()
  const sidebar = await page.getByRole('navigation', { name: 'Main' }).boundingBox()
  expect(sidebar!.width, 'the sidebar spans the screen').toBeGreaterThan(300)
})

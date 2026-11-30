// Settings › Members, as the admin: every person's row fits the table, and the menu beside Reset
// password opens in full on top of the page, even on the last row.
import type { Locator } from '@playwright/test'
import { expect, open, test } from './fixtures.ts'

/** Fails unless the whole element is painted on top: nothing clips it or covers any of its sides. */
async function expectOnTop(el: Locator) {
  await expect(el).toBeVisible()
  const hidden = await el.evaluate((node: any) => {
    const w = globalThis as any
    // Scroll the page only: scrollIntoView would also scroll a clipping box and hide what's wrong.
    let r = node.getBoundingClientRect()
    if (r.top < 0 || r.bottom > w.innerHeight) w.scrollBy(0, r.top - w.innerHeight / 2)
    r = node.getBoundingClientRect()
    // The middle of each edge, just inside it (a rounded corner lets the point through to what's under it).
    const [x, y] = [(r.left + r.right) / 2, (r.top + r.bottom) / 2]
    const points: number[][] = [
      [r.left + 2, y],
      [r.right - 2, y],
      [x, r.top + 2],
      [x, r.bottom - 2],
    ]
    return points.filter(([px, py]) => !node.contains(w.document.elementFromPoint(px, py))).map((p) => p.join(','))
  })
  expect(hidden, 'points hidden behind something else').toEqual([])
}

test('the menu beside Reset password opens in full on the last member', async ({ page, shot, baseURL }) => {
  for (const [name, role] of [
    ['Grace Hopper', 'operator'],
    ['Alan Turing', 'viewer'],
  ]) {
    const email = `${name.split(' ')[0]!.toLowerCase()}@example.com`
    const res = await page.request.post('/api/auth/admin/create-user', {
      headers: { origin: baseURL! },
      data: { name, email, password: 'correct horse battery', role },
    })
    expect(res.ok(), await res.text()).toBe(true)
  }
  await open(page, '#/c/default/settings/members', 'Settings')
  const last = page.getByRole('row').last()
  await expect(last).toContainText('Alan Turing')
  await expectOnTop(last.getByRole('button', { name: 'Reset password' }))
  const more = last.getByRole('button', { name: 'More for Alan Turing' })
  await expectOnTop(more)

  await more.click()
  await expectOnTop(page.getByRole('menu'))
  await shot('members-menu')
  await page.getByRole('menuitem', { name: 'Remove' }).click()
  await expect(page.getByRole('dialog', { name: 'Remove Alan Turing?' })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(last).toContainText('Alan Turing')
})

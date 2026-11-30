// The ⋯ menus at the end of rows open in full on top of the page and inside the window, even
// where the row's table or card clips what overflows it: on Settings › Members (with every
// person's row fitting the table), on Schedulers, and on a queue's Errors tab, whose menu is
// taller than the room under its button.
import type { Locator } from '@playwright/test'
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { expect, open, test } from './fixtures.ts'

/**
 * Fails unless the whole element is painted on top: nothing clips it or covers any of its sides.
 * With scroll, the page first scrolls it into the window; an open menu must already be there.
 */
async function expectOnTop(el: Locator, { scroll = true } = {}) {
  await expect(el).toBeVisible()
  const hidden = await el.evaluate((node: any, scroll: boolean) => {
    const w = globalThis as any
    // Scroll the page only: scrollIntoView would also scroll a clipping box and hide what's wrong.
    let r = node.getBoundingClientRect()
    if (scroll && (r.top < 0 || r.bottom > w.innerHeight)) w.scrollBy(0, r.top - w.innerHeight / 2)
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
  }, scroll)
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
  await expectOnTop(page.getByRole('menu'), { scroll: false })
  await shot('members-menu')
  await page.getByRole('menuitem', { name: 'Remove' }).click()
  await expect(page.getByRole('dialog', { name: 'Remove Alan Turing?' })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(last).toContainText('Alan Turing')
})

test("a scheduler's menu opens in full on the last row", async ({ page, shot }, info) => {
  // The seeded queues have no schedulers, so this adds two the way an app would, and removes them after.
  const connection = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: null })
  const queue = new Queue('reports.daily', { connection, prefix: `bse2e${info.project.name}` })
  await queue.upsertJobScheduler('hourly-digest', { every: 3_600_000 }, { name: 'digest' })
  await queue.upsertJobScheduler('nightly-report', { pattern: '0 3 * * *' }, { name: 'nightly' })
  try {
    await open(page, '#/c/default/schedulers', 'Schedulers')
    const more = page.getByRole('button', { name: 'More actions', exact: true })
    await expect(more).toHaveCount(2)
    await more.last().click()
    await expectOnTop(page.getByRole('menu'), { scroll: false })
    await expectOnTop(page.getByRole('menuitem', { name: 'Remove scheduler' }), { scroll: false })
    await shot('schedulers-menu')
  } finally {
    await queue.removeJobScheduler('hourly-digest')
    await queue.removeJobScheduler('nightly-report')
    await queue.close()
    await connection.quit()
  }
})

test("an error type's menu opens in full, and Escape closes it", async ({ page, shot }) => {
  await open(page, '#/c/default/q/email.send?view=errors', 'email.send')
  const more = page.getByRole('button', { name: 'More actions', exact: true })
  await more.click()
  // Taller than the room under the button, it opens above it rather than past the window's end.
  const menu = page.getByRole('menu')
  await expectOnTop(menu, { scroll: false })
  await expectOnTop(menu.getByRole('menuitem', { name: /^Delete \d+ failed jobs/ }), { scroll: false })
  await shot('errors-menu')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'email.send' })).toBeVisible()
})

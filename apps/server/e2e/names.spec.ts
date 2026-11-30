// Production queue names run long and share a prefix. Where a row has no room, the name gives up its
// middle, so two such queues still look different, while its accessible name and title stay whole and
// the health caption beside it in the palette is never pushed out of the row.
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { expect, test } from './fixtures.ts'

const PREFIX = 'prod.eu-west-1.billing-service.invoices.'
const NAMES = [`${PREFIX}reconcile-stripe-webhooks`, `${PREFIX}send-payment-reminders`]
// A right-to-left override would draw this as "RTLlive"; it is drawn as an escape instead.
const BIDI = 'RTL\u202Eevil'

test('a long queue name keeps its end, its full name and its row in the palette', async ({ page, shot }, info) => {
  // Waits up to 30 s for the server's next scan to find the new queues.
  test.setTimeout(60_000)
  const connection = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: null })
  const queues = [...NAMES, BIDI].map((n) => new Queue(n, { connection, prefix: `bse2e${info.project.name}` }))
  for (const q of queues) await q.add('job', {})
  try {
    await page.goto('/#/c/default')
    await expect(page.getByRole('heading', { level: 1, name: 'Queues' })).toBeVisible()
    // The server finds new queues on its next scan; the sidebar shows them once it has.
    const sidebar = page.getByRole('navigation', { name: 'Main' })
    for (const name of NAMES) await expect(sidebar.getByRole('link', { name })).toBeVisible({ timeout: 30_000 })
    await page.keyboard.press('ControlOrMeta+k')
    const palette = page.getByRole('dialog', { name: 'Search' })

    for (const name of NAMES) {
      const option = palette.getByRole('option', { name: new RegExp(`^${name.replaceAll('.', '\\.')}`) })
      await expect(option).toBeVisible()
      await expect(option.locator('.qn')).toHaveAttribute('title', name)
      const fit = await option.evaluate((row: any) => {
        const box = row.getBoundingClientRect()
        const caption = row.querySelector('.caption').getBoundingClientRect()
        const tail = row.querySelector('.qn-tail')
        return {
          height: box.height,
          captionInside: caption.left >= box.left && caption.right <= box.right + 0.5,
          tail: tail.textContent,
          tailWhole: tail.scrollWidth <= tail.clientWidth,
        }
      })
      expect(fit.height, 'the row stays one line').toBe(34)
      expect(fit.captionInside, 'the health caption stays inside the row').toBe(true)
      // The end that tells the two apart is shown whole; the shared prefix is what gets cut.
      expect(name.endsWith(fit.tail)).toBe(true)
      expect(fit.tailWhole, `"${fit.tail}" is shown whole`).toBe(true)
    }
    await shot('palette-long-names')
    await expect(palette.locator('.qn', { hasText: 'RTL\\u202Eevil' })).toBeVisible()

    // What was typed is the start of the end it keeps, highlighted.
    await page.keyboard.type('stripe')
    const match = palette.getByRole('option', { name: NAMES[0] })
    await expect(palette.getByRole('option')).toHaveCount(1)
    await expect(match.locator('mark')).toHaveText('stripe')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { level: 1, name: NAMES[0] })).toBeVisible()

    // The sidebar link and the breadcrumb are still named after the whole queue.
    await expect(sidebar.getByRole('link', { name: NAMES[0] })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(NAMES[0])
  } finally {
    for (const q of queues) {
      await q.obliterate({ force: true })
      await q.close()
    }
    await connection.quit()
  }
})

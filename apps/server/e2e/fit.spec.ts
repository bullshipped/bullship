// On a phone every main screen fits the screen's width: nothing makes the page scroll sideways.
// Wide content such as the jobs table has to scroll inside its own box instead.
import { expect, open, test } from './fixtures.ts'

const SCREENS: Array<[string, string, string | RegExp]> = [
  ['queue list', '#/c/default', 'Queues'],
  ['queue page', '#/c/default/q/email.send', 'email.send'],
  ['job page', '#/c/default/q/email.send/j/1', /1/],
  ['metrics', '#/c/default/metrics', 'Metrics'],
  ['alerts', '#/c/default/alerts', 'Alerts'],
  ['recommendations', '#/c/default/recommendations', 'Recommendations'],
  ['settings', '#/c/default/settings/general', /Settings|General/],
]

// Screens that are wider than a phone today, and what sticks out. Each runs as an expected
// failure, so CI stays green; once a layout fix makes one fit, its test fails until it leaves here.
const KNOWN: Record<string, string> = {
  'queue page': 'the jobs table, about 1,070 px wide, makes the whole page 1,040 px',
  'job page': 'the attempts timeline (.ji-cell) reaches 508 px',
  metrics: 'the header toolbar (.gs-head) reaches 472 px',
}

for (const [name, hash, heading] of SCREENS)
  test(`the ${name} fits a phone's width`, async ({ page }) => {
    test.fail(name in KNOWN, KNOWN[name])
    await open(page, hash, heading)
    await page.waitForTimeout(500)
    // Runs in the page; the server's TypeScript has no DOM types, so it reaches them untyped.
    const { width, screen, widest } = await page.evaluate(() => {
      const { document: doc, innerWidth } = globalThis as any
      return {
        width: doc.documentElement.scrollWidth as number,
        screen: innerWidth as number,
        widest: [...doc.querySelectorAll('main *')]
          .map((e: any) => [Math.round(e.getBoundingClientRect().right), `${e.tagName.toLowerCase()}.${e.className}`])
          .filter(([right]) => right > innerWidth + 1)
          .slice(0, 3),
      }
    })
    expect(width, `wider than the ${screen}px screen: ${JSON.stringify(widest)}`).toBeLessThanOrEqual(screen)
  })

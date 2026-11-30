// Browser tests of the main flows (e2e/*.spec.ts), in Chromium, against Bullship from this checkout
// with the built UI (pnpm build first). Each project gets its own server, Redis prefix and data
// directory (see e2e/serve.ts), so a retry on the phone doesn't change what the desktop sees:
//   desktop, phone   signed in as the admin that e2e/setup.ts creates on the welcome screen
//   visitor          BULLSHIP_AUTH=viewer: nobody signs in and nothing can be changed
// Screenshots of every screen a flow passes go to e2e-screens/<project>/.
import { defineConfig, devices } from '@playwright/test'

const servers = { desktop: 3301, phone: 3302, visitor: 3303 } as const
const server = (name: keyof typeof servers, env: Record<string, string> = {}) => ({
  command: 'node e2e/serve.ts',
  port: servers[name],
  reuseExistingServer: false,
  timeout: 60_000,
  stdout: 'ignore' as const,
  env: {
    PORT: String(servers[name]),
    REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
    BULLSHIP_PREFIX: `bse2e${name}`,
    ...env,
  },
})
const base = (name: keyof typeof servers) => `http://localhost:${servers[name]}`
const desktop = { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } }
// A phone's width and touch, without the browser zooming out a page that is wider than the
// screen: e2e/fit.spec.ts checks that each screen fits instead.
const phone = { ...devices['Pixel 7'], isMobile: false }

export default defineConfig({
  testDir: 'e2e',
  // One browser at a time: the flows in a file build on each other's changes to the queues.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure', actionTimeout: 10_000 },
  webServer: [server('desktop'), server('phone'), server('visitor', { BULLSHIP_AUTH: 'viewer' })],
  projects: [
    { name: 'setup-desktop', testMatch: 'setup.ts', use: { ...desktop, baseURL: base('desktop') } },
    { name: 'setup-phone', testMatch: 'setup.ts', use: { ...phone, baseURL: base('phone') } },
    {
      name: 'desktop',
      testMatch: /(flows|sidebar|menus|names)\.spec\.ts/,
      dependencies: ['setup-desktop'],
      use: { ...desktop, baseURL: base('desktop'), storageState: 'e2e/.auth/desktop.json' },
    },
    {
      name: 'phone',
      testMatch: /(flows|fit|sidebar|menus|names)\.spec\.ts/,
      dependencies: ['setup-phone'],
      use: { ...phone, baseURL: base('phone'), storageState: 'e2e/.auth/phone.json' },
    },
    { name: 'visitor', testMatch: 'visitor.spec.ts', use: { ...desktop, baseURL: base('visitor') } },
  ],
})

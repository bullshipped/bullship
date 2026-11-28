// `pnpm release <version>`: cuts a release from an up-to-date, clean main. It moves the CHANGELOG's
// Unreleased entries under the new version, sets `version` in apps/server/package.json, commits,
// tags v<version> and pushes both. The tag runs .github/workflows/release-image.yml, which checks
// the tag and then, once a `release` reviewer approves, publishes the image, npm, the MCP Registry
// entry and the demo. `--dry-run` checks everything and shows the changes without making them.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const PACKAGE = 'apps/server/package.json'
const CHANGELOG = 'CHANGELOG.md'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const version = args.find((a) => !a.startsWith('-'))

try {
  release()
} catch (error) {
  console.error(`pnpm release: ${(error as Error).message}`)
  process.exit(1)
}

function release() {
  if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version))
    throw new Error('give the new version, such as `pnpm release 0.1.3` (add --dry-run to try it)')
  const tag = `v${version}`

  const pkg = readFileSync(PACKAGE, 'utf8')
  const current = (JSON.parse(pkg) as { version: string }).version
  if (compare(version, current) <= 0) throw new Error(`${version} isn't newer than the current version ${current}`)

  if (git('branch', '--show-current') !== 'main') throw new Error('switch to main first')
  if (git('status', '--porcelain')) throw new Error('commit or stash your changes first')
  git('fetch', '--quiet', 'origin', 'main', '--tags')
  if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main'))
    throw new Error('main differs from origin/main: run `git pull --rebase origin main` first')
  if (git('tag', '--list', tag)) throw new Error(`${tag} already exists`)

  const changelog = readFileSync(CHANGELOG, 'utf8')
  const unreleased = /^## Unreleased\n([\s\S]*?)(?=^## )/m.exec(changelog)
  if (!unreleased) throw new Error(`${CHANGELOG} has no "## Unreleased" section above the last release`)
  if (!/^- /m.test(unreleased[1]))
    throw new Error(`${CHANGELOG}'s Unreleased section has no entries: say what ${version} changes first`)
  const heading = `## ${version} (${new Date().toISOString().slice(0, 10)})`

  console.log(`Releasing ${current} → ${version}`)
  console.log(`  ${PACKAGE}: version ${version}`)
  console.log(`  ${CHANGELOG}: "## Unreleased" becomes "${heading}", with:\n`)
  console.log(unreleased[1].trim().replace(/^/gm, '    '))
  if (dryRun) {
    console.log(`\nDry run: nothing changed. Without --dry-run this commits, tags ${tag} and pushes both.`)
    return
  }

  writeFileSync(PACKAGE, pkg.replace(/("version":\s*")[^"]+(")/, `$1${version}$2`))
  writeFileSync(CHANGELOG, changelog.replace(/^## Unreleased\n/m, `${heading}\n`))
  git('commit', '--quiet', '-m', `Release ${version}`, '--', PACKAGE, CHANGELOG)
  git('tag', '--annotate', tag, '-m', `Bullship ${version}`)
  // Atomic: the commit and the tag land together or neither does.
  git('push', '--atomic', 'origin', 'main', tag)

  const repo = /github\.com[/:]([^/]+\/[^/.]+)/.exec(git('remote', 'get-url', 'origin'))?.[1]
  console.log(`\nPushed ${tag}. CI runs first; then approve the release jobs under Review deployments:`)
  console.log(
    `  ${repo ? `https://github.com/${repo}/actions/workflows/release-image.yml` : 'the Release image workflow'}`
  )
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** Compares semver versions: x.y.z first, then a release above its own prereleases. */
function compare(a: string, b: string): number {
  const [ma, pa = ''] = a.split('-', 2)
  const [mb, pb = ''] = b.split('-', 2)
  const na = ma.split('.').map(Number)
  const nb = mb.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (na[i] !== nb[i]) return na[i] - nb[i]
  if (pa === pb) return 0
  if (!pa) return 1
  if (!pb) return -1
  return pa.localeCompare(pb, 'en', { numeric: true })
}

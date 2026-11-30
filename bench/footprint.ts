// What each dashboard costs to install: its npm package with everything it depends on, installed
// fresh into an empty directory (production dependencies only), and its published Docker image.
//
//   node bench/footprint.ts
//
// Needs npm and network access; Docker images are measured when docker is on PATH. Image sizes
// are as Docker reports them once pulled (uncompressed, linux/amd64); the download is smaller.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface Tool {
  name: string
  /** The packages a standalone install takes, as its docs give them. */
  npm?: string[]
  image?: string
}

const tools: Tool[] = [
  { name: 'Bullship', npm: ['bullship'], image: 'ghcr.io/bullshipped/bullship:latest' },
  { name: 'Bull Board', npm: ['@bull-board/cli'], image: 'ghcr.io/felixmosh/bull-board:latest' },
  { name: 'Durabull', image: 'ghcr.io/durabullhq/durabull:latest' },
  { name: 'Bullstudio', npm: ['bullstudio'], image: 'emirce/bullstudio:latest' },
  { name: 'Bullpane', npm: ['bullpane'], image: 'ghcr.io/madmorett/bullpane:latest' },
  { name: 'QueueDash', image: 'ghcr.io/alexbudure/queuedash:latest' },
  { name: 'Workbench', image: 'ghcr.io/pontusab/workbench-standalone:latest' },
  // Arena has no CLI: it is mounted in your Express app, which brings its own express and bullmq.
  { name: 'Arena', npm: ['bull-arena', 'bullmq@5', 'express'] },
]

/** Bytes in a directory tree, counting each file's size (not blocks on disk). */
function size(dir: string): number {
  let bytes = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) bytes += size(path)
    else if (entry.isFile()) bytes += statSync(path).size
  }
  return bytes
}

function npmInstall(packages: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'footprint-'))
  try {
    execFileSync('npm', ['init', '-y'], { cwd: dir, stdio: 'ignore' })
    execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', ...packages], {
      cwd: dir,
      stdio: 'ignore',
    })
    const tree = JSON.parse(execFileSync('npm', ['ls', '--all', '--json'], { cwd: dir, encoding: 'utf8' })) as {
      dependencies?: Record<string, { version: string; dependencies?: object }>
    }
    const names = new Set<string>()
    const walk = (deps: Record<string, { version: string; dependencies?: object }> = {}) => {
      for (const [name, dep] of Object.entries(deps)) {
        names.add(`${name}@${dep.version}`)
        walk(dep.dependencies as typeof deps)
      }
    }
    walk(tree.dependencies)
    const versions = packages.map(
      (p) => `${p.replace(/@[^@/]*$/, '')}@${tree.dependencies?.[p.replace(/(.)@.*$/, '$1')]?.version}`
    )
    return { mb: size(join(dir, 'node_modules')) / 1e6, packages: names.size, versions }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function imageMB(image: string): number | undefined {
  try {
    execFileSync('docker', ['pull', '-q', image], { stdio: 'ignore' })
    return Number(execFileSync('docker', ['image', 'inspect', '-f', '{{.Size}}', image], { encoding: 'utf8' })) / 1e6
  } catch {
    return undefined
  }
}

console.log('| Tool | npm install (MB) | Packages installed | Installed | Docker image (MB) |')
console.log('| --- | ---: | ---: | --- | ---: |')
for (const tool of tools) {
  const npm = tool.npm && npmInstall(tool.npm)
  const image = tool.image && imageMB(tool.image)
  console.log(
    `| ${tool.name} | ${npm ? npm.mb.toFixed(0) : 'no npm package'} | ${npm ? npm.packages : ''} | ${npm ? npm.versions.join(', ') : ''} | ${image ? image.toFixed(0) : tool.image ? 'pull failed' : 'no image'} |`
  )
}

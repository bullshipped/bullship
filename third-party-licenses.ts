// A build plugin for the server (Rolldown) and the UI (Vite, which runs on Rolldown).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
/** The part of a Rolldown/Vite plugin this needs; typed here so neither package imports the other's types. */
interface Plugin {
  name: string
  generateBundle(
    this: { emitFile(file: { type: 'asset'; fileName: string; source: string }): string },
    options: unknown,
    bundle: Record<string, { type: string; moduleIds?: string[]; originalFileNames?: string[] }>
  ): void
}

/**
 * Writes THIRD_PARTY_LICENSES.txt: the name, version and license text of every package whose code
 * is in the bundle. Minifying drops their license comments, and MIT and similar licenses ask that
 * the notice travel with the code.
 */
export function thirdPartyLicenses(): Plugin {
  return {
    name: 'third-party-licenses',
    generateBundle(_options, bundle) {
      const packages = new Map<string, string>()
      for (const chunk of Object.values(bundle)) {
        // Code, and files such as fonts that come from a package.
        for (const id of [...(chunk.moduleIds ?? []), ...(chunk.originalFileNames ?? [])]) {
          if (!id.includes('/node_modules/')) continue
          // The package root: the nearest folder up from the module with a package.json naming it.
          let dir = dirname(id)
          const named = (d: string) =>
            existsSync(join(d, 'package.json')) && !!JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).name
          while (!named(dir) && dirname(dir) !== dir) dir = dirname(dir)
          if (named(dir)) packages.set(dir, dir)
        }
      }
      const entries = [...packages.keys()]
        .map((dir) => {
          const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
            name: string
            version: string
            license?: string
          }
          const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f))
          const text = file ? readFileSync(join(dir, file), 'utf8').trim() : `License: ${pkg.license ?? 'unknown'}`
          return { id: `${pkg.name}@${pkg.version}`, license: pkg.license ?? 'unknown', text }
        })
        .filter((e, i, all) => all.findIndex((x) => x.id === e.id) === i)
        .sort((a, b) => a.id.localeCompare(b.id))
      this.emitFile({
        type: 'asset',
        fileName: 'THIRD_PARTY_LICENSES.txt',
        source: `Bullship bundles code from these packages.\n\n${entries.map((e) => `${'='.repeat(72)}\n${e.id} (${e.license})\n\n${e.text}\n`).join('\n')}`,
      })
    },
  }
}

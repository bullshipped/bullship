import { defineConfig } from 'rolldown'
import { thirdPartyLicenses } from '../../third-party-licenses.ts'

// Bundles the server and everything it imports into dist/, so running it needs Node and
// nothing else: no node_modules, no install step. The shebang starts Node with a small young
// generation: Bullship's requests are short, and V8's default sizing raised peak memory by a fifth
// to a third with no gain in speed. `env -S` and npm's Windows shim both pass the flag on.
export default defineConfig({
  input: { server: 'src/index.ts' },
  plugins: [thirdPartyLicenses()],
  platform: 'node',
  output: {
    dir: 'dist',
    format: 'esm',
    banner: (chunk) => (chunk.isEntry ? '#!/usr/bin/env -S node --max-semi-space-size=1 --enable-source-maps' : ''),
    minify: true,
    // Stack traces name the source file and line, not a column in the minified bundle.
    sourcemap: true,
    cleanDir: true,
  },
})

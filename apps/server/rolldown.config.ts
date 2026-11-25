import { defineConfig } from 'rolldown'

// Bundles the server and everything it imports into dist/, so running it needs Node and
// nothing else: no node_modules, no install step. The shebang starts Node with a small young
// generation: Bullship's requests are short, and V8's default sizing raised peak memory by a fifth
// to a third with no gain in speed. `env -S` and npm's Windows shim both pass the flag on.
export default defineConfig({
  input: { server: 'src/index.ts' },
  platform: 'node',
  output: {
    dir: 'dist',
    format: 'esm',
    banner: (chunk) => (chunk.isEntry ? '#!/usr/bin/env -S node --max-semi-space-size=1' : ''),
    minify: true,
    cleanDir: true,
  },
})

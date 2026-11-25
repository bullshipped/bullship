import { defineConfig } from 'rolldown'

// Bundles the server and everything it imports into dist/, so running it needs Node and
// nothing else: no node_modules, no install step.
export default defineConfig({
  input: { server: 'src/index.ts' },
  platform: 'node',
  output: { dir: 'dist', format: 'esm', banner: (chunk) => (chunk.isEntry ? '#!/usr/bin/env node' : ''), minify: true, cleanDir: true },
})

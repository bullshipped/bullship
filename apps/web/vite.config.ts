import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { thirdPartyLicenses } from '../../third-party-licenses.ts'

/**
 * Preloads the fonts from index.html. Otherwise the browser finds them only once the CSS has
 * loaded, so the first screen draws in the fallback font and moves when Geist swaps in.
 */
const preloadFonts = (): Plugin => ({
  name: 'preload-fonts',
  transformIndexHtml: (_html, ctx) =>
    Object.keys(ctx.bundle ?? {})
      .filter((file) => file.endsWith('.woff2'))
      .map((file) => ({
        tag: 'link',
        attrs: { rel: 'preload', href: `/${file}`, as: 'font', type: 'font/woff2', crossorigin: '' },
        injectTo: 'head' as const,
      })),
})

export default defineConfig({
  plugins: [react(), thirdPartyLicenses(), preloadFonts()],
  server: { port: 5173, proxy: { '/api': 'http://localhost:3200' } },
})

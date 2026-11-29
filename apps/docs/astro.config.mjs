// The Bullship docs: Starlight, styled with the app's and the landing page's Geist tokens.
// They're served at bullship.app/docs by the landing page's Worker: the build writes into the
// landing page's static files, so one `wrangler deploy` in apps/landing ships both.
import starlight from '@astrojs/starlight'
import { defineConfig } from 'astro/config'
import { sidebar } from './sidebar.mjs'

export default defineConfig({
  site: 'https://bullship.app',
  base: '/docs',
  outDir: '../landing/public/docs',
  trailingSlash: 'ignore',
  integrations: [
    starlight({
      title: 'Bullship',
      description: 'Run, configure and secure Bullship, the self-hosted BullMQ dashboard whose memory stays flat.',
      favicon: '/favicon.svg',
      customCss: ['./src/styles/bullship.css'],
      // Fetch Geist alongside the stylesheet, not after it, so the first paint already has it
      // instead of showing the fallback font and swapping.
      head: [
        ...['Geist-Variable', 'GeistMono-Variable'].map((name) => ({
          tag: 'link',
          attrs: { rel: 'preload', href: `/docs/fonts/${name}.woff2`, as: 'font', type: 'font/woff2', crossorigin: '' },
        })),
        // The landing page's link preview, the logo and the headline, served from its public/.
        { tag: 'meta', attrs: { property: 'og:image', content: 'https://bullship.app/social-preview.png' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: 'https://bullship.app/social-preview.png' } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1280' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '640' } },
      ],
      components: {
        SiteTitle: './src/components/SiteTitle.astro',
        SocialIcons: './src/components/SocialIcons.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
      },
      expressiveCode: {
        themes: ['github-dark-default', 'github-light-default'],
        useStarlightUiThemeColors: true,
        // The landing page's plain code panel: no terminal window chrome around shell commands.
        defaultProps: { frame: 'code' },
        styleOverrides: {
          borderRadius: '10px',
          borderColor: 'var(--sl-color-hairline)',
          codeFontFamily: 'var(--sl-font-mono)',
          codeFontSize: '0.8125rem',
          uiFontFamily: 'var(--sl-font)',
          frames: { frameBoxShadowCssValue: 'none' },
        },
      },
      sidebar,
    }),
  ],
})

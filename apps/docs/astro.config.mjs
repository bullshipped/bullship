// The Bullship docs: Starlight, styled with the app's and the landing page's Geist tokens.
// They're served at bullship.app/docs by the landing page's Worker: the build writes into the
// landing page's static files, so one `wrangler deploy` in apps/landing ships both.
import starlight from '@astrojs/starlight'
import { defineConfig } from 'astro/config'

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
      head: ['Geist-Variable', 'GeistMono-Variable'].map((name) => ({
        tag: 'link',
        attrs: { rel: 'preload', href: `/docs/fonts/${name}.woff2`, as: 'font', type: 'font/woff2', crossorigin: '' },
      })),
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
      sidebar: [
        {
          label: 'Start',
          items: ['index', 'quick-start', 'install'],
        },
        {
          label: 'Configure',
          items: ['configuration', 'connections', 'reverse-proxy', 'data-and-backups'],
        },
        {
          label: 'People and access',
          items: ['auth-and-roles', 'read-only-mode', 'api-tokens', 'mcp'],
        },
        {
          label: 'Monitor',
          items: ['alerts', 'webhooks', 'metrics-history', 'prometheus'],
        },
        {
          label: 'Operate',
          items: ['redaction', 'security', 'redis', 'upgrading'],
        },
      ],
    }),
  ],
})

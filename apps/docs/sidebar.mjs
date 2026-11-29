// The docs' sidebar, in reading order. astro.config.mjs gives it to Starlight, and llms.txt lists
// the pages in the same order.
export const sidebar = [
  {
    label: 'Start',
    items: ['index', 'quick-start', 'install', 'agent-setup'],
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
    items: ['alerts', 'webhooks', 'metrics-history', 'recommendations', 'traces', 'prometheus'],
  },
  {
    label: 'Operate',
    items: ['redaction', 'security', 'redis', 'upgrading'],
  },
]

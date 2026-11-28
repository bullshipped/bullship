// /docs/llms.txt: an index of every docs page as Markdown, grouped like the sidebar.
import type { APIRoute } from 'astro'
import { sidebar } from '../../sidebar.mjs'
import { markdownResponse, mdUrl, pages } from '../markdown.ts'

export const GET: APIRoute = async () => {
  const all = await pages()
  const out = [
    '# Bullship docs',
    '',
    '> How to run, configure and secure Bullship, the open-source, self-hosted BullMQ dashboard with an MCP server for AI agents.',
    '',
    `Every page below is Markdown. [llms-full.txt](https://bullship.app/docs/llms-full.txt) has them all in one file.`,
  ]
  const listed = new Set<string>()
  for (const group of sidebar) {
    out.push('', `## ${group.label}`, '')
    for (const id of group.items) {
      const page = all.find((p) => p.id === id)
      if (!page) continue
      listed.add(id)
      out.push(`- [${page.data.title}](${mdUrl(id)}): ${page.data.description ?? ''}`.trimEnd())
    }
  }
  const rest = all.filter((p) => !listed.has(p.id))
  if (rest.length) {
    out.push('', '## Other', '')
    for (const page of rest)
      out.push(`- [${page.data.title}](${mdUrl(page.id)}): ${page.data.description ?? ''}`.trimEnd())
  }
  return markdownResponse(out.join('\n') + '\n', 'text/plain')
}

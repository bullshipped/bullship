// Each docs page as plain Markdown, for coding agents and llms.txt. Pages are written in Markdown and
// MDX; this keeps the text and code as written, turns Starlight's components into plain Markdown
// (tabs become bold labels, link cards a list), and makes links absolute .md URLs, so an agent can
// read one page and follow its links without HTML.
import { getCollection, type CollectionEntry } from 'astro:content'
import { sidebar } from '../sidebar.mjs'

export type Page = CollectionEntry<'docs'>

const SITE = 'https://bullship.app'

/** The Markdown URL of a page id, such as `mcp` → https://bullship.app/docs/mcp.md. */
export const mdUrl = (id: string) => `${SITE}/docs/${id}.md`

/** Every page in sidebar order; pages missing from the sidebar come last. */
export async function pages(): Promise<Page[]> {
  const all = await getCollection('docs')
  const order: string[] = sidebar.flatMap((group) => group.items)
  const rank = (p: Page) => (order.includes(p.id) ? order.indexOf(p.id) : order.length)
  return all.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
}

/** `](/docs/x/#a)` → `](https://bullship.app/docs/x.md#a)`, and `/docs/` itself → index.md. */
const absoluteLinks = (text: string) =>
  text.replace(
    /(\]\(|href=")\/docs\/([a-z0-9-]*)\/?(#[^)"]*)?/g,
    (_, open, id, hash = '') => `${open}${mdUrl(id || 'index')}${hash}`
  )

const attr = (tag: string, name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? ''

export function toMarkdown(page: Page): string {
  const { title, description, hero } = page.data
  const out = [`# ${title}`, '']
  if (description) out.push(`> ${description}`, '')
  if (hero?.tagline) out.push(hero.tagline, '')

  const lines = (page.body ?? '').split('\n')
  let fence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    if (fence || /^\s*(```|~~~)/.test(line)) {
      out.push(line)
      continue
    }
    if (/^import .* from '@astrojs\/starlight\/components'/.test(line)) continue
    // The index page's install command, drawn as a styled box: emit it as a shell block.
    if (line.startsWith('<div class="bs-cmd"')) {
      const body: string[] = []
      while (i + 1 < lines.length && !lines[++i].startsWith('</div>')) body.push(lines[i])
      const cmd = body
        .join(' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\{' '\}/g, ' ')
        .replace(/^\s*\$\s*/, '')
        .replace(/\s+/g, ' ')
        .trim()
      out.push('```sh', cmd, '```')
      continue
    }
    // A link card spans several lines of attributes: gather them into one list item.
    if (line.trim().startsWith('<LinkCard')) {
      let tag = line
      while (!tag.includes('/>') && i + 1 < lines.length) tag += ' ' + lines[++i]
      out.push(`- [${attr(tag, 'title')}](${attr(tag, 'href')}): ${attr(tag, 'description')}`)
      continue
    }
    const tab = line.match(/^\s*<TabItem label="([^"]*)">\s*$/)
    if (tab) {
      out.push(`**${tab[1]}**`)
      continue
    }
    if (/^\s*<\/?(Tabs|TabItem|Steps|CardGrid)>\s*$/.test(line)) continue
    out.push(line)
  }
  return absoluteLinks(out.join('\n').replace(/\n{3,}/g, '\n\n')).trim() + '\n'
}

export const markdownResponse = (body: string, type = 'text/markdown') =>
  new Response(body, { headers: { 'Content-Type': `${type}; charset=utf-8` } })

// /docs/<page>.md: each docs page as Markdown, so agents read it without the HTML around it.
import type { APIRoute, GetStaticPaths } from 'astro'
import { markdownResponse, pages, toMarkdown, type Page } from '../markdown.ts'

export const getStaticPaths = (async () =>
  (await pages()).map((page) => ({ params: { slug: page.id }, props: { page } }))) satisfies GetStaticPaths

export const GET: APIRoute<{ page: Page }> = ({ props }) => markdownResponse(toMarkdown(props.page))

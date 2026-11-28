// /docs/llms-full.txt: every docs page as Markdown in one file, in sidebar order.
import type { APIRoute } from 'astro'
import { markdownResponse, pages, toMarkdown } from '../markdown.ts'

export const GET: APIRoute = async () =>
  markdownResponse((await pages()).map(toMarkdown).join('\n---\n\n'), 'text/plain')

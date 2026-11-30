// A local stand-in for Google's and GitHub's OAuth servers, so sign-in with either runs end to end
// without a real OAuth app: the authorize redirect, the code exchange with PKCE and the client
// secret, Google's ID token, and GitHub's user, emails and organization membership. It checks what
// the real ones check (client, redirect URI, code verifier, one use per code), so a request
// Bullship builds wrongly fails here as it would there.
//
// routeProviders() points Bullship's server-side fetches at it; a browser test routes the two
// authorize pages to it the same way (e2e).
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface GoogleIdentity {
  sub: string
  email: string
  email_verified: boolean
  name: string
  /** The Google Workspace domain; absent for a personal Google account. */
  hd?: string
}
export interface GitHubIdentity {
  id: number
  login: string
  name: string | null
  emails: Array<{ email: string; primary: boolean; verified: boolean }>
  /** Organizations the person is an active member of. */
  orgs?: string[]
  /** Organizations that invited the person, who hasn't accepted yet. */
  invitedTo?: string[]
}
type Pending = { provider: 'google' | 'github'; identity: GoogleIdentity | GitHubIdentity; scope: string }

export const CLIENTS = {
  google: { clientId: 'stand-in-google.apps.googleusercontent.com', clientSecret: 'stand-in-google-secret' },
  github: { clientId: 'Iv1.standingithub', clientSecret: 'stand-in-github-secret' },
}

/** People to sign in as in a browser: two at acme.dev, and one from outside it on each provider. */
export const PEOPLE = {
  google: [
    { sub: '1001', email: 'ada@acme.dev', email_verified: true, name: 'Ada Lovelace', hd: 'acme.dev' },
    { sub: '1002', email: 'grace@acme.dev', email_verified: true, name: 'Grace Hopper', hd: 'acme.dev' },
    { sub: '1003', email: 'mallory@gmail.com', email_verified: true, name: 'Mallory' },
  ] satisfies GoogleIdentity[],
  github: [
    {
      id: 2001,
      login: 'ada',
      name: 'Ada Lovelace',
      emails: [{ email: 'ada@acme.dev', primary: true, verified: true }],
      orgs: ['acme'],
    },
    {
      id: 2003,
      login: 'mallory',
      name: 'Mallory',
      emails: [{ email: 'mallory@example.com', primary: true, verified: true }],
    },
  ] satisfies GitHubIdentity[],
}

export interface StandIn {
  origin: string
  /** Who signs in at the provider's next authorize request; null means they press Cancel. */
  next(provider: 'google', identity: GoogleIdentity | null): void
  next(provider: 'github', identity: GitHubIdentity | null): void
  /** Follows an authorize URL as the browser would, and returns where the provider sends it back. */
  authorize(url: string): Promise<string>
  /** Every request the stand-in got, as "METHOD /path". */
  requests: string[]
  close(): Promise<void>
}

const REAL = {
  'https://accounts.google.com/o/oauth2/v2/auth': '/google/authorize',
  'https://oauth2.googleapis.com/token': '/google/token',
  'https://github.com/login/oauth/authorize': '/github/authorize',
  'https://github.com/login/oauth/access_token': '/github/token',
  'https://api.github.com/': '/github/api/',
}

/** The stand-in's address for a real provider URL, or undefined for any other URL. */
export function standInUrl(origin: string, url: string): string | undefined {
  for (const [real, local] of Object.entries(REAL))
    if (url.startsWith(real)) return origin + local + url.slice(real.length)
  return undefined
}

export async function startStandIn(
  opts: { port?: number; people?: { google?: GoogleIdentity[]; github?: GitHubIdentity[] } } = {}
): Promise<StandIn> {
  const people = opts.people ?? {}
  const queued: Record<string, GoogleIdentity | GitHubIdentity | null | undefined> = {}
  const codes = new Map<string, Pending & { clientId: string; redirectUri: string; challenge: string }>()
  const tokens = new Map<string, Pending>()
  const requests: string[] = []

  const server = createServer((req, res) => {
    void handle(req, res).catch((e: Error) => send(res, 500, { error: e.message }))
  })
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, 'http://stand-in')
    requests.push(`${req.method} ${url.pathname}`)
    const body = new URLSearchParams(req.method === 'POST' ? await text(req) : '')
    const [, provider, step, ...rest] = url.pathname.split('/') as [string, 'google' | 'github', string, ...string[]]
    const client = CLIENTS[provider]
    if (!client) return send(res, 404, { error: 'not_found' })

    if (step === 'authorize') {
      const q = url.searchParams
      if (q.get('client_id') !== client.clientId) return send(res, 400, { error: 'invalid_client' })
      if (q.get('response_type') !== 'code' || !q.get('state')) return send(res, 400, { error: 'invalid_request' })
      if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge'))
        return send(res, 400, { error: 'invalid_request', error_description: 'PKCE is required' })
      const redirectUri = q.get('redirect_uri')!
      const back = new URL(redirectUri)
      back.searchParams.set('state', q.get('state')!)
      let identity = queued[provider]
      delete queued[provider]
      // In a browser, with nobody queued: a chooser of the people given at start, like Google's own.
      const as = q.get('as')
      if (identity === undefined && as !== null) identity = as === 'cancel' ? null : people[provider]?.[Number(as)]
      if (identity === undefined) {
        if (!people[provider]?.length) return send(res, 400, { error: 'nobody is signing in: call next() first' })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(chooser(provider, url, people[provider]))
        return
      }
      if (identity === null) back.searchParams.set('error', 'access_denied')
      else {
        const code = randomBytes(16).toString('hex')
        codes.set(code, {
          provider,
          identity,
          scope: q.get('scope') ?? '',
          clientId: client.clientId,
          redirectUri,
          challenge: q.get('code_challenge')!,
        })
        back.searchParams.set('code', code)
      }
      res.writeHead(302, { location: back.toString() }).end()
      return
    }

    if (step === 'token' && req.method === 'POST') {
      const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')?.[1]
      const [id, secret] = basic
        ? Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent)
        : [body.get('client_id'), body.get('client_secret')]
      if (id !== client.clientId || secret !== client.clientSecret) return send(res, 401, { error: 'invalid_client' })
      const code = codes.get(body.get('code') ?? '')
      codes.delete(body.get('code') ?? '')
      const verifier = body.get('code_verifier') ?? ''
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      if (
        !code ||
        code.provider !== provider ||
        code.redirectUri !== body.get('redirect_uri') ||
        code.challenge !== challenge
      )
        return send(res, 400, { error: 'invalid_grant' })
      const accessToken = randomBytes(16).toString('hex')
      tokens.set(accessToken, code)
      const out: Record<string, unknown> = { access_token: accessToken, token_type: 'bearer', scope: '' }
      if (provider === 'google') {
        const claims = {
          iss: 'https://accounts.google.com',
          aud: client.clientId,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
          ...(code.identity as GoogleIdentity),
        }
        // Signed with nothing: Bullship takes it straight from the token endpoint, over TLS, as
        // OpenID Connect allows, and never from the browser.
        out.id_token = `${b64({ alg: 'RS256', kid: 'stand-in' })}.${b64(claims)}.c2lnbmF0dXJl`
        out.expires_in = 3599
      }
      return send(res, 200, out)
    }

    if (provider === 'github' && step === 'api') {
      const who = tokens.get(/^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '')
      if (!who) return send(res, 401, { message: 'Bad credentials' })
      const gh = who.identity as GitHubIdentity
      const path = rest.join('/')
      if (path === 'user')
        return send(res, 200, { id: gh.id, login: gh.login, name: gh.name, email: null, avatar_url: '' })
      if (path === 'user/emails') return send(res, 200, gh.emails)
      const org = /^user\/memberships\/orgs\/([^/]+)$/.exec(path)?.[1]
      // As GitHub: an organization's private members are hidden from a token without read:org.
      if (org && !who.scope.split(/[ ,]/).includes('read:org')) return send(res, 404, { message: 'Not Found' })
      if (org)
        return gh.orgs?.includes(org) || gh.invitedTo?.includes(org)
          ? send(res, 200, {
              state: gh.orgs?.includes(org) ? 'active' : 'pending',
              role: 'member',
              organization: { login: org },
            })
          : send(res, 404, { message: 'Not Found' })
    }
    send(res, 404, { error: 'not_found' })
  }

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    origin,
    requests,
    next(provider: 'google' | 'github', identity: GoogleIdentity | GitHubIdentity | null) {
      queued[provider] = identity
    },
    async authorize(url) {
      const res = await fetch(standInUrl(origin, url) ?? url, { redirect: 'manual' })
      const location = res.headers.get('location')
      if (!location) throw new Error(`The stand-in refused the authorize request: ${await res.text()}`)
      return location
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/** Sends this process's requests for Google's and GitHub's servers to the stand-in instead. */
export function routeProviders(origin: string): () => void {
  const real = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const local = standInUrl(origin, url)
    if (!local) return real(input, init)
    return input instanceof Request ? real(new Request(local, input), init) : real(local, init)
  }
  return () => {
    globalThis.fetch = real
  }
}

/** The account chooser: one link per person, and Cancel, each back to this authorize URL with as=. */
function chooser(provider: 'google' | 'github', url: URL, list: Array<GoogleIdentity | GitHubIdentity>) {
  const link = (as: string) => {
    const to = new URL(url)
    to.searchParams.set('as', as)
    return escape(to.pathname + to.search)
  }
  const label = (p: GoogleIdentity | GitHubIdentity) =>
    'sub' in p ? `${p.name} · ${p.email}${p.hd ? '' : ' (personal)'}` : `${p.login} · ${p.emails[0]?.email ?? ''}`
  return `<!doctype html><title>Stand-in ${provider}</title>
<style>body{font:14px system-ui;max-width:420px;margin:12vh auto;padding:0 20px}a{display:block;padding:12px;margin:8px 0;border:1px solid #ccc;border-radius:8px;color:inherit;text-decoration:none}a:hover{background:#f4f4f4}</style>
<h1>Stand-in ${provider === 'google' ? 'Google' : 'GitHub'}</h1><p>Choose who signs in. This is a local test server, not ${provider}.com.</p>
${list.map((p, i) => `<a href="${link(String(i))}">${escape(label(p))}</a>`).join('')}
<a href="${link('cancel')}">Cancel</a>`
}
const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}
async function text(req: IncomingMessage) {
  let out = ''
  for await (const chunk of req) out += chunk
  return out
}

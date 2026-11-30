// Who someone is at Google or GitHub, and whether this Bullship lets them in: the profile lookups
// Better Auth runs after a sign-in or Connect comes back, with Bullship's checks added.
//
// - An email counts only when the provider says it is verified: Google's email_verified, GitHub's
//   verified primary address.
// - With BULLSHIP_GOOGLE_DOMAINS, only Google Workspace accounts of those domains get through, by the
//   ID token's hd claim. An email's domain is no proof: a personal Google account can carry a work
//   address, and keeps it after its owner leaves.
// - With BULLSHIP_GITHUB_ORG, only active members of that organization get through (not pending
//   invitations), asked of GitHub at every sign-in, so leaving the organization stops the next one.
//
// A refusal returns null, which ends the sign-in; `refuse` says why, so the page can.

import type { GithubOptions, GithubProfile, GoogleOptions, GoogleProfile } from 'better-auth/social-providers'

export type Refusal = 'not_allowed' | 'email_not_verified'

export function googleUserInfo(opts: {
  clientId: string
  domains?: string[]
  refuse: (why: Refusal) => null
}): NonNullable<GoogleOptions['getUserInfo']> {
  return async ({ idToken }) => {
    // Straight from Google's token endpoint, over TLS, in exchange for the client secret and the
    // PKCE verifier, so OpenID Connect lets it be read without checking its signature.
    let claims: Record<string, unknown>
    try {
      claims = JSON.parse(Buffer.from(idToken?.split('.')[1] ?? '', 'base64url').toString())
    } catch {
      return null
    }
    if (claims.aud !== opts.clientId || typeof claims.sub !== 'string' || typeof claims.email !== 'string') return null
    if (claims.email_verified !== true) return opts.refuse('email_not_verified')
    if (opts.domains && !(typeof claims.hd === 'string' && opts.domains.includes(claims.hd.toLowerCase())))
      return opts.refuse('not_allowed')
    return {
      user: {
        name: typeof claims.name === 'string' && claims.name ? claims.name : claims.email,
        email: claims.email,
        image: typeof claims.picture === 'string' ? claims.picture : undefined,
        emailVerified: true,
      },
      data: claims as unknown as GoogleProfile,
    }
  }
}

let warnedBlocked = false

export function githubUserInfo(opts: {
  org?: string
  refuse: (why: Refusal) => null
}): NonNullable<GithubOptions['getUserInfo']> {
  return async ({ accessToken }) => {
    const get = (path: string) =>
      fetch(`https://api.github.com/${path}`, {
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'bullship',
        },
        redirect: 'error',
      })
    const profileRes = await get('user')
    if (!profileRes.ok) return null
    const profile = (await profileRes.json()) as {
      id: number
      login: string
      name?: string | null
      avatar_url?: string
    }
    const emailsRes = await get('user/emails')
    const emails = emailsRes.ok
      ? ((await emailsRes.json()) as Array<{ email: string; primary: boolean; verified: boolean }>)
      : []
    const primary = emails.find((e) => e.primary && e.verified)
    if (!primary) return opts.refuse('email_not_verified')
    if (opts.org) {
      const res = await get(`user/memberships/orgs/${encodeURIComponent(opts.org)}`)
      if (res.status === 403 && !warnedBlocked) {
        warnedBlocked = true
        console.warn(
          `GitHub refused to say whether ${profile.login} is in ${opts.org}: the organization restricts OAuth apps. Have the organization own the OAuth app, or approve it in the organization's settings.`
        )
      }
      const membership = res.ok ? ((await res.json()) as { state?: string }) : undefined
      if (membership?.state !== 'active') return opts.refuse('not_allowed')
    }
    return {
      user: {
        name: profile.name || profile.login,
        email: primary.email,
        image: profile.avatar_url,
        emailVerified: true,
      },
      data: profile as unknown as GithubProfile,
    }
  }
}

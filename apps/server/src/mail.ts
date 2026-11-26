// Email through the SMTP server in BULLSHIP_SMTP_URL, for alert destinations and password resets.
// nodemailer is plain JavaScript and loaded on the first send, so Bullship without SMTP doesn't pay for it.
import type { Transporter } from 'nodemailer'

export type Mailer = (to: string, subject: string, text: string) => Promise<void>

/** A mailer for smtp://user:pass@host:587 (STARTTLS when offered) or smtps://…:465, or undefined without a URL. */
export function createMailer(url: string | undefined, from: string | undefined): Mailer | undefined {
  if (!url) return undefined
  let transport: Promise<Transporter> | undefined
  const sender = from || `Bullship <bullship@${hostOf(url)}>`
  return async (to, subject, text) => {
    transport ??= import('nodemailer').then((m) =>
      m.createTransport({ url, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 })
    )
    await (await transport).sendMail({ from: sender, to, subject, text })
  }
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname
  } catch {
    return 'localhost'
  }
}

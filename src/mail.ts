// Mail, straight to a mail service with a free plan: the installation's own
// account there, set in the installer (MAIL_CONFIG). Plain text only.
import type { Env } from './env';

interface MailConfig {
  provider: 'brevo' | 'resend';
  apiKey: string;
  fromAddress: string;
  fromName?: string;
}
export interface Mail {
  to: string;
  subject: string;
  text: string;
  // Unless the installer has a name set.
  fromName: string;
}

export function mailConfig(env: Env): MailConfig | null {
  if (!env.MAIL_CONFIG) return null;
  try {
    const c = JSON.parse(env.MAIL_CONFIG) as MailConfig;
    return (c.provider === 'brevo' || c.provider === 'resend') && c.apiKey && c.fromAddress ? c : null;
  } catch {
    return null;
  }
}

const line = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

// Null: it went. Else why not, in the service's own words.
export async function sendMail(env: Env, mail: Mail): Promise<string | null> {
  const config = mailConfig(env);
  if (!config) return 'no mail set up';
  const name = line(config.fromName || mail.fromName);
  const subject = line(mail.subject);
  const [url, headers, body]: [string, Record<string, string>, unknown] =
    config.provider === 'brevo'
      ? ['https://api.brevo.com/v3/smtp/email', { 'api-key': config.apiKey }, { sender: { email: config.fromAddress, name }, to: [{ email: mail.to }], subject, textContent: mail.text }]
      : ['https://api.resend.com/emails', { Authorization: `Bearer ${config.apiKey}` }, { from: `"${name.replace(/["\\<>]/g, '')}" <${config.fromAddress}>`, to: [mail.to], subject, text: mail.text }];
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (res.ok) return null;
    const answer = (await res.json().catch(() => null)) as { message?: unknown } | null;
    return `${res.status}${typeof answer?.message === 'string' ? ` ${answer.message.slice(0, 200)}` : ''}`;
  } catch (err) {
    return String(err).slice(0, 200);
  }
}

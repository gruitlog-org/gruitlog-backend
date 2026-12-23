// The invitation by mail, in the brewery's language, and the installer's test
// of it:
//
//   POST /organizations/mail-test { to? }   an admin of the installation
import type { Env } from '../env';
import { errorJson } from '../errors';
import { json, readBody } from '../http';
import { mailConfig, sendMail, type Mail } from '../mail';
import { extractCaller } from './auth';
import { isInstanceAdmin } from './instance-admins';
import type { OrgRole } from './types';

interface Copy {
  roles: Record<OrgRole, string>;
  subject: (brewery: string) => string;
  text: (p: { brewery: string; role: string; email: string; url: string }) => string;
  test: string;
}
const COPY: Record<string, Copy> = {
  nl: {
    roles: { admin: 'beheerder', brewer: 'brouwer', viewer: 'lezer' },
    subject: (brewery) => `Uitnodiging voor ${brewery} op gruitlog`,
    text: (p) => `Hallo,\n\nJe bent uitgenodigd bij ${p.brewery} op gruitlog, als ${p.role}. Daar houdt de brouwerij haar brouwsels, voorraad en aangiften bij.\n\nMeld je aan met het e-mailadres ${p.email}:\n${p.url}\n\nKen je deze brouwerij niet, dan mag je deze mail negeren.`,
    test: 'Dit is een test. Zo ziet een uitnodiging eruit:',
  },
  fr: {
    roles: { admin: 'administrateur', brewer: 'brasseur', viewer: 'lecteur' },
    subject: (brewery) => `Invitation à rejoindre ${brewery} sur gruitlog`,
    text: (p) => `Bonjour,\n\nVous êtes invité(e) à rejoindre ${p.brewery} sur gruitlog, comme ${p.role}. La brasserie y tient ses brassins, son stock et ses déclarations.\n\nConnectez-vous avec l’adresse e-mail ${p.email} :\n${p.url}\n\nSi vous ne connaissez pas cette brasserie, ignorez ce message.`,
    test: 'Ceci est un test. Voici à quoi ressemble une invitation :',
  },
  en: {
    roles: { admin: 'an administrator', brewer: 'a brewer', viewer: 'a reader' },
    subject: (brewery) => `Invitation to ${brewery} on gruitlog`,
    text: (p) => `Hello,\n\nYou have been invited to ${p.brewery} on gruitlog, as ${p.role}. The brewery keeps its brews, stock and returns there.\n\nSign in with the email address ${p.email}:\n${p.url}\n\nIf you do not know this brewery, you can ignore this email.`,
    test: 'This is a test. An invitation looks like this:',
  },
};

function invitation(env: Env, brewery: { name: string; locale: string }, email: string, role: OrgRole): Mail & { copy: Copy } {
  const copy = COPY[brewery.locale] ?? COPY.nl;
  return { copy, to: email, fromName: brewery.name, subject: copy.subject(brewery.name), text: copy.text({ brewery: brewery.name, role: copy.roles[role], email, url: `${env.PUBLIC_BASE_URL}/console` }) };
}

// Whether it went. The invitation itself stands either way. Nothing leaves a
// demo or a copy to practise in.
export async function mailInvitation(env: Env, orgId: string, email: string, role: OrgRole): Promise<boolean> {
  if (!mailConfig(env)) return false;
  const org = await env.DB.prepare('SELECT name, locale FROM organizations WHERE id = ? AND demo_expires_at IS NULL AND copy_of IS NULL').bind(orgId).first<{ name: string; locale: string }>();
  if (!org) return false;
  const problem = await sendMail(env, invitation(env, org, email, role));
  if (problem) console.error('Invitation not mailed', problem);
  return !problem;
}

// Counted in this isolate only: enough to keep it from being a mail cannon.
const PER_HOUR = 10;
let sent: number[] = [];

export async function testMail(request: Request, env: Env): Promise<Response> {
  const caller = extractCaller(request);
  if (!caller) return json({ error: 'Unauthorized' }, 401);
  if (!isInstanceAdmin(env, caller)) return json({ error: 'Forbidden' }, 403);
  if (!mailConfig(env)) return errorJson('mail_not_set', 409);
  const body = await readBody(request);
  const to = typeof body.to === 'string' && body.to.trim() ? body.to.trim() : caller.email;
  if (!/^[^@\s,<>"]+@[^@\s,<>"]+$/.test(to)) return errorJson('email_invalid', 400);
  const now = Date.now();
  sent = sent.filter((t) => now - t < 3_600_000);
  if (sent.length >= PER_HOUR) return errorJson('mail_too_many', 429);
  sent.push(now);
  const org = await env.DB.prepare('SELECT name, locale FROM organizations WHERE copy_of IS NULL ORDER BY created_at LIMIT 1').first<{ name: string; locale: string }>();
  const mail = invitation(env, org ?? { name: 'gruitlog', locale: 'nl' }, to, 'brewer');
  const reason = await sendMail(env, { ...mail, text: `${mail.copy.test}\n\n${mail.text}` });
  return reason ? errorJson('mail_failed', 502, { reason }) : json({ ok: true, to });
}

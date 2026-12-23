// What is due by mail, for whom has no use for a notification on a phone:
//
//   GET  mail   { offered, on, address }
//   POST mail   { on, locale }
import type { Env } from '../env';
import { json, readBody } from '../http';
import { mailConfig } from '../mail';
import { requireRole } from '../organizations/auth';
import { isLocale } from '../organizations/locale';

export async function dispatchMailRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const [, org] = pathname.match(/^\/organizations\/([^/]+)\/mail$/) ?? [];
  if (!org || !['GET', 'POST'].includes(request.method)) return null;
  const access = await requireRole(request, env, org, ['admin', 'brewer']);
  if (access instanceof Response) return access;
  const { issuer, sub } = access.caller;
  if (request.method === 'GET') {
    const row = (await env.DB.prepare('SELECT demo_expires_at IS NULL AND copy_of IS NULL AS own, EXISTS (SELECT 1 FROM mail_reminders WHERE org_id = ?1 AND issuer = ?2 AND user_sub = ?3) AS is_on FROM organizations WHERE id = ?1').bind(org, issuer, sub).first<{ own: number; is_on: number }>())!;
    return json({ offered: row.own === 1 && mailConfig(env) !== null, on: row.is_on === 1, address: access.membership.invited_email });
  }
  const body = await readBody(request);
  if (body.on === true)
    await env.DB.prepare('INSERT OR REPLACE INTO mail_reminders (org_id, issuer, user_sub, locale, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(org, issuer, sub, isLocale(body.locale) ? body.locale : 'nl', new Date().toISOString())
      .run();
  else await env.DB.prepare('DELETE FROM mail_reminders WHERE org_id = ? AND issuer = ? AND user_sub = ?').bind(org, issuer, sub).run();
  return json({ ok: true });
}

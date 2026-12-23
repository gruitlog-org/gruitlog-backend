// Someone's own phone or computer, for this brewery:
//
//   GET    push          { publicKey }: what a browser subscribes with; null: not offered
//   POST   push          { subscription, locale }: on, and a first message to prove it
//   POST   push/known    { endpoint } → { on }
//   DELETE push          { endpoint }: off
//
// For who records: a reader has nothing to do.
import type { Env } from '../env';
import { errorJson } from '../errors';
import { json, readBody } from '../http';
import { requireRole } from '../organizations/auth';
import { isLocale } from '../organizations/locale';
import { textsIn } from './texts';
import { parseSubscription, sendPush, webPushPublicKey } from './web-push';

export async function dispatchDevicesRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const [, org, known] = pathname.match(/^\/organizations\/([^/]+)\/push(\/known)?$/) ?? [];
  if (!org || !(known ? ['POST'] : ['GET', 'POST', 'DELETE']).includes(request.method)) return null;
  const access = await requireRole(request, env, org, ['admin', 'brewer']);
  if (access instanceof Response) return access;

  if (request.method === 'GET') {
    // A demo is gone before the next morning, and in a copy nothing is due.
    const row = await env.DB.prepare('SELECT demo_expires_at IS NOT NULL OR copy_of IS NOT NULL AS demo FROM organizations WHERE id = ?').bind(org).first<{ demo: number }>();
    return json({ publicKey: row?.demo ? null : await webPushPublicKey(env) });
  }

  const body = await readBody(request);
  const { issuer, sub } = access.caller;
  const mine = [org, String(body.endpoint ?? ''), issuer, sub];
  if (known) return json({ on: Boolean(await env.DB.prepare('SELECT 1 FROM push_devices WHERE org_id = ? AND endpoint = ? AND issuer = ? AND user_sub = ?').bind(...mine).first()) });
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM push_devices WHERE org_id = ? AND endpoint = ? AND issuer = ? AND user_sub = ?').bind(...mine).run();
    return json({ ok: true });
  }

  const subscription = parseSubscription(body.subscription);
  if (!subscription) return errorJson('push_not_possible', 400);
  const locale = isLocale(body.locale) ? body.locale : 'nl';
  const t = textsIn(locale);
  const sent = await sendPush(env, subscription, { title: t.welcomeTitle, body: t.welcome, url: '/', tag: 'welcome' });
  if (!sent.ok) {
    console.error('Push refused', sent.error);
    return errorJson('push_not_possible', 502);
  }
  // The same browser with someone else signed in: theirs from now on.
  await env.DB.prepare('INSERT OR REPLACE INTO push_devices (org_id, endpoint, p256dh, auth, issuer, user_sub, locale, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(org, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, issuer, sub, locale, new Date().toISOString())
    .run();
  return json({ ok: true });
}

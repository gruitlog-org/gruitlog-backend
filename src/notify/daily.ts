// Once a day, what is due, to the phones and the mailboxes that asked for it. The installer
// calls this in the morning, from the scheduled task it has anyway:
//
//   POST /internal/notify   X-Installer-Key: <INSTALLER_INTERNAL_KEY>
//     → 200 { sent, left }: a few per request, again while some are left
//
// Calling again the same day sends nothing twice.
import type { Env } from '../env';
import { workOutTasks, type Task } from '../excise/tasks';
import { json } from '../http';
import { sameKey } from '../keys';
import { mailConfig, sendMail } from '../mail';
import { today } from '../register/validate';
import { line, textsIn, type Notified } from './texts';
import { sendPush } from './web-push';

// Encrypting and signing takes CPU, of which the Free plan gives 10 ms.
const PER_REQUEST = 4;
const LINES = 4;
const MAIL_LINES = 20;
// Who hears what: the papers are for admins, who file them.
const FOR: Record<Notified, readonly string[]> = { return: ['admin'], declaration: ['admin', 'brewer'], declaration_send: ['admin'], reading: ['admin', 'brewer'] };

const daysTo = (due: string, now: string) => Math.round((Date.parse(due) - Date.parse(now)) / 86_400_000);

// The day before, the day itself, the day after, and then once a week: a
// message every morning is soon switched off.
export function isTold(task: Task, now: string): boolean {
  if (!Object.hasOwn(FOR, task.kind) || !task.due) return false;
  const days = daysTo(task.due, now);
  if (days === 1) return task.kind !== 'reading';
  return days === 0 || (days < 0 && -days % 7 === 1);
}

interface Device {
  endpoint: string;
  p256dh: string;
  auth: string;
  locale: string;
  role: string | null;
}

export async function dispatchDailyRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  if (pathname !== '/internal/notify' || request.method !== 'POST') return null;
  if (!env.INSTALLER_INTERNAL_KEY || request.headers.has('X-Forwarded-By')) return null;
  if (!sameKey(request.headers.get('X-Installer-Key') ?? '', env.INSTALLER_INTERNAL_KEY)) return json({ error: 'Unauthorized' }, 401);

  const now = today();
  // Phones first, then mail; one brewery of one of them at a time.
  const sent = (await toDevices(env, now)) ?? (await toMailboxes(env, now)) ?? 0;
  const [devices, mails] = await env.DB.batch<{ n: number }>(['push_devices', 'mail_reminders'].map((t) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${WAITING}`).bind(now)));
  return json({ sent, left: devices.results[0].n + (mailConfig(env) ? mails.results[0].n : 0) });
}

const WAITING = '(notified_on IS NULL OR notified_on < ?1)';
const nextBrewery = (env: Env, table: 'push_devices' | 'mail_reminders', now: string) =>
  env.DB.prepare(`SELECT o.id, o.name, o.practising FROM ${table} w JOIN organizations o ON o.id = w.org_id WHERE ${WAITING} ORDER BY o.id LIMIT 1`).bind(now).first<{ id: string; name: string; practising: number }>();
const due = async (env: Env, org: string, now: string) => (await workOutTasks({ db: env.DB, org, by: '', now: new Date().toISOString() })).tasks.filter((t) => isTold(t, now));

// What this person hears about, a line each; null: nothing, or not theirs any more.
function told(tasks: Task[], role: string | null, locale: string, now: string, max: number) {
  const mine = tasks.filter((t) => FOR[t.kind as Notified].includes(role ?? ''));
  if (!mine.length) return null;
  const t = textsIn(locale);
  return { t, mine, lines: [...mine.slice(0, max).map((task) => line(t, task, daysTo(task.due!, now))), ...(mine.length > max ? [`+ ${mine.length - max}`] : [])] };
}
const records = (role: string | null) => role === 'admin' || role === 'brewer';

async function toDevices(env: Env, now: string): Promise<number | null> {
  const org = await nextBrewery(env, 'push_devices', now);
  if (!org) return null;
  const { results: devices } = await env.DB.prepare(
    `SELECT w.endpoint, w.p256dh, w.auth, w.locale, m.role FROM push_devices w
     LEFT JOIN memberships m ON m.org_id = w.org_id AND m.issuer = w.issuer AND m.user_sub = w.user_sub AND m.status = 'active'
     WHERE w.org_id = ?2 AND ${WAITING} LIMIT ?3`
  )
    .bind(now, org.id, PER_REQUEST)
    .all<Device>();
  // Before anything goes out: cut off halfway, someone misses one message
  // rather than getting it over and over.
  await env.DB.prepare('UPDATE push_devices SET notified_on = ? WHERE org_id = ? AND endpoint IN (SELECT value FROM json_each(?))').bind(now, org.id, JSON.stringify(devices.map((d) => d.endpoint))).run();

  const tasks = await due(env, org.id, now);
  const gone: string[] = [];
  let sent = 0;
  for (const d of devices) {
    // No longer a member, or only a reader now.
    if (!records(d.role)) {
      gone.push(d.endpoint);
      continue;
    }
    const message = told(tasks, d.role, d.locale, now, LINES);
    if (!message) continue;
    const { t, mine, lines } = message;
    const result = await sendPush(
      env,
      { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
      { title: org.practising ? `${t.title} (${t.practice})` : t.title, body: lines.join('\n'), url: mine.every((x) => x.kind === 'reading') ? '/' : '/console', tag: 'daily' }
    );
    if (result.ok) sent++;
    else if (result.gone) gone.push(d.endpoint);
    else console.error('Push failed', result.error);
  }
  await env.DB.prepare('DELETE FROM push_devices WHERE org_id = ? AND endpoint IN (SELECT value FROM json_each(?))').bind(org.id, JSON.stringify(gone)).run();
  return sent;
}

async function toMailboxes(env: Env, now: string): Promise<number | null> {
  const org = mailConfig(env) && (await nextBrewery(env, 'mail_reminders', now));
  if (!org) return null;
  const { results: people } = await env.DB.prepare(
    `SELECT w.issuer, w.user_sub AS sub, w.locale, m.role, m.invited_email AS email FROM mail_reminders w
     LEFT JOIN memberships m ON m.org_id = w.org_id AND m.issuer = w.issuer AND m.user_sub = w.user_sub AND m.status = 'active'
     WHERE w.org_id = ?2 AND ${WAITING} LIMIT ?3`
  )
    .bind(now, org.id, PER_REQUEST)
    .all<{ issuer: string; sub: string; locale: string; role: string | null; email: string }>();
  await env.DB.batch(people.map((p) => env.DB.prepare(records(p.role) ? 'UPDATE mail_reminders SET notified_on = ?1 WHERE org_id = ?2 AND issuer = ?3 AND user_sub = ?4' : 'DELETE FROM mail_reminders WHERE ?1 <> \'\' AND org_id = ?2 AND issuer = ?3 AND user_sub = ?4').bind(now, org.id, p.issuer, p.sub)));
  const tasks = await due(env, org.id, now);
  let sent = 0;
  for (const p of people) {
    const message = told(tasks, p.role, p.locale, now, MAIL_LINES);
    if (!message) continue;
    const { t, lines } = message;
    const problem = await sendMail(env, {
      to: p.email,
      fromName: org.name,
      subject: `${org.practising ? `(${t.practice}) ` : ''}${t.title}: ${org.name}`,
      text: `${lines.map((l) => `- ${l}`).join('\n')}\n\n${env.PUBLIC_BASE_URL}/console\n\n${t.mailOff}`,
    });
    if (problem) console.error('Mail failed', problem);
    else sent++;
  }
  return sent;
}

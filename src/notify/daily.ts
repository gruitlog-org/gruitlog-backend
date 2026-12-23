// Once a day, what is due, to the phones that asked for it. The installer
// calls this in the morning, from the scheduled task it has anyway:
//
//   POST /internal/notify   X-Installer-Key: <INSTALLER_INTERNAL_KEY>
//     → 200 { sent, left }: a few devices per request, again while some are left
//
// Calling again the same day sends nothing twice.
import type { Env } from '../env';
import { workOutTasks, type Task } from '../excise/tasks';
import { json } from '../http';
import { sameKey } from '../keys';
import { today } from '../register/validate';
import { line, textsIn, type Notified } from './texts';
import { sendPush } from './web-push';

// Encrypting and signing takes CPU, of which the Free plan gives 10 ms.
const PER_REQUEST = 4;
const LINES = 4;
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
  const waiting = '(notified_on IS NULL OR notified_on < ?1)';
  const first = await env.DB.prepare(`SELECT org_id AS org, (SELECT practising FROM organizations WHERE id = org_id) AS practising FROM push_devices WHERE ${waiting} ORDER BY org_id LIMIT 1`).bind(now).first<{ org: string; practising: number }>();
  if (!first) return json({ sent: 0, left: 0 });

  const { results: devices } = await env.DB.prepare(
    `SELECT d.endpoint, d.p256dh, d.auth, d.locale, m.role FROM push_devices d
     LEFT JOIN memberships m ON m.org_id = d.org_id AND m.issuer = d.issuer AND m.user_sub = d.user_sub AND m.status = 'active'
     WHERE d.org_id = ?2 AND ${waiting.replace(/notified_on/g, 'd.notified_on')} LIMIT ?3`
  )
    .bind(now, first.org, PER_REQUEST)
    .all<Device>();
  // Before anything goes out: cut off halfway, someone misses one message
  // rather than getting it over and over.
  await env.DB.prepare('UPDATE push_devices SET notified_on = ? WHERE org_id = ? AND endpoint IN (SELECT value FROM json_each(?))').bind(now, first.org, JSON.stringify(devices.map((d) => d.endpoint))).run();

  const tasks = (await workOutTasks({ db: env.DB, org: first.org, by: '', now: new Date().toISOString() })).tasks.filter((t) => isTold(t, now));
  const gone: string[] = [];
  let sent = 0;
  for (const d of devices) {
    // No longer a member, or only a reader now.
    if (d.role !== 'admin' && d.role !== 'brewer') {
      gone.push(d.endpoint);
      continue;
    }
    const mine = tasks.filter((t) => FOR[t.kind as Notified].includes(d.role!));
    if (!mine.length) continue;
    const t = textsIn(d.locale);
    const lines = mine.slice(0, LINES).map((task) => line(t, task, daysTo(task.due!, now)));
    const result = await sendPush(
      env,
      { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
      { title: first.practising ? `${t.title} (${t.practice})` : t.title, body: [...lines, ...(mine.length > LINES ? [`+ ${mine.length - LINES}`] : [])].join('\n'), url: mine.every((x) => x.kind === 'reading') ? '/' : '/console', tag: 'daily' }
    );
    if (result.ok) sent++;
    else if (result.gone) gone.push(d.endpoint);
    else console.error('Push failed', result.error);
  }
  const [, left] = await env.DB.batch<{ n: number }>([
    env.DB.prepare('DELETE FROM push_devices WHERE org_id = ? AND endpoint IN (SELECT value FROM json_each(?))').bind(first.org, JSON.stringify(gone)),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM push_devices WHERE ${waiting}`).bind(now),
  ]);
  return json({ sent, left: left.results[0].n });
}

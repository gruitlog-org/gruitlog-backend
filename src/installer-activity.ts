// The installer's quiet check before an automatic update: it updates at
// night, and only when nobody is recording anything.
//
//   GET /internal/activity   X-Installer-Key: <INSTALLER_INTERNAL_KEY>
//     → 200 { lastActivityAt }
//
// lastActivityAt: the last stock movement or brew of any brewery, or null.
// A brew that is under way doesn't count: it can stay so for a day, and an
// update loses nothing (a phone sends again what got no answer, with the
// same requestId). Without INSTALLER_INTERNAL_KEY the route doesn't exist.
// radjow-bff never forwards here; what it forwards carries X-Forwarded-By.
import type { Env } from './env';
import { json } from './http';

// Compared in constant time: how long it takes says nothing about the key.
function sameKey(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export async function dispatchInstallerActivityRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  if (pathname !== '/internal/activity' || request.method !== 'GET') return null;
  if (!env.INSTALLER_INTERNAL_KEY || request.headers.has('X-Forwarded-By')) return null;
  if (!sameKey(request.headers.get('X-Installer-Key') ?? '', env.INSTALLER_INTERNAL_KEY)) return json({ error: 'Unauthorized' }, 401);
  // By rowid, the newest row, not MAX(): that would read the whole table.
  const row = await env.DB.prepare(
    `SELECT (SELECT recorded_at FROM stock_movements ORDER BY rowid DESC LIMIT 1) AS movement,
            (SELECT created_at FROM brews ORDER BY rowid DESC LIMIT 1) AS brew`
  ).first<{ movement: string | null; brew: string | null }>();
  const times = [row?.movement, row?.brew].map((t) => Date.parse(t ?? '')).filter(Number.isFinite);
  return json({ lastActivityAt: times.length ? new Date(Math.max(...times)).toISOString() : null });
}

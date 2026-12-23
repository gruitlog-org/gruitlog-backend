// The public demo (ORG_CREATION=internal), one installation among all the
// others: radjow-bootstrapper asks for a demo brewery for a visitor. It comes
// filled with an example and is deleted some hours later.
//
//   POST /internal/demo-orgs          { sub, email, name?, locale? }
//     → 201 { orgId, expiresAt, created } | 200 the one they still have
//     → 429 when there are too many at once
//   POST /internal/demo-orgs/expired  deletes one that is over
//     → 200 { deleted, left }: again while something is left
//
// Bearer BOOTSTRAP_API_KEY. On any other installation the routes don't exist.
// radjow-bff never forwards here; what it forwards carries X-Forwarded-By.
import type { Env } from '../env';
import { json, readBody } from '../http';
import { sameKey } from '../keys';
import { syncAddresses } from '../organizations/client-access';
import { isLocale } from '../organizations/locale';
import { addDays, mondayOf } from '../excise/days';
import { today } from '../register/validate';
import snapshot from './snapshot.json';

const HOURS = 4;
const MAX_LIVE = 20;
const BREWERY = 'Brouwerij De Proef'; // as on the declarations in the snapshot

export const isDemoInstallation = (env: Env): boolean => env.ORG_CREATION?.trim().toLowerCase() === 'internal';

export async function dispatchDemoRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  if (request.method !== 'POST' || !/^\/internal\/demo-orgs(\/expired)?$/.test(pathname)) return null;
  if (!isDemoInstallation(env) || !env.BOOTSTRAP_API_KEY || request.headers.has('X-Forwarded-By')) return null;
  if (!sameKey(request.headers.get('Authorization') ?? '', `Bearer ${env.BOOTSTRAP_API_KEY}`)) return json({ error: 'Unauthorized' }, 401);
  return pathname.endsWith('/expired') ? deleteExpired(env) : createDemo(request, env);
}

type Row = (string | number | null)[];
const TABLES = snapshot.tables as { name: string; columns: string[]; rows: Row[] }[];
const DAY = /\b(\d{4}-\d\d-\d\d)(?=T|$|")/g;

// The snapshot's rows for one brewery: ids of its own, and every day moved
// with whole weeks, so that a Thursday stays one, up to this week. When a row
// was recorded is always now.
export function demoRows(orgId: string, now: Date): { name: string; columns: string[]; rows: Row[] }[] {
  const day = today(now);
  const shift = Math.round((Date.parse(mondayOf(day)) - Date.parse(snapshot.monday)) / 86_400_000);
  const family = crypto.randomUUID().slice(0, 24);
  const text = (value: string) => value.replace(/#org\b/g, orgId).replace(/#(\d+)/g, (_, n: string) => family + Number(n).toString(16).padStart(12, '0'));
  return TABLES.map(({ name, columns, rows }) => ({
    name,
    columns,
    rows: rows.map((row) =>
      row.map((value, i) => {
        const column = columns[i];
        if (column === 'created_at' || column === 'recorded_at') return now.toISOString();
        if (typeof value !== 'string') return value;
        // The excise rules a return was made with: their dates are the law's.
        if (column === 'rules_snapshot' || column === 'rules_version') return value;
        return text(value).replace(DAY, (d) => addDays(d, shift));
      })
    ),
  }));
}

async function createDemo(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  const field = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const sub = field(body.sub);
  const email = field(body.email).toLowerCase();
  const issuer = env.DEFAULT_IDP_ISSUER_URL?.trim();
  if (!sub || !email.includes('@') || !issuer) return json({ error: 'sub and email are required' }, 400);

  const now = new Date();
  const at = now.toISOString();
  const [mine, live] = await env.DB.batch<{ id: string; expiresAt: string; n: number }>([
    env.DB.prepare(
      `SELECT o.id, o.demo_expires_at AS expiresAt FROM organizations o JOIN memberships m ON m.org_id = o.id
       WHERE m.issuer = ? AND m.user_sub = ? AND o.demo_expires_at > ? ORDER BY o.demo_expires_at DESC LIMIT 1`
    ).bind(issuer, sub, at),
    env.DB.prepare('SELECT COUNT(*) AS n FROM organizations WHERE demo_expires_at > ?').bind(at),
  ]);
  if (mine.results[0]) return json({ orgId: mine.results[0].id, expiresAt: mine.results[0].expiresAt, created: false });
  if (live.results[0].n >= MAX_LIVE) return json({ error: 'Too many demos', code: 'demo_limit_reached' }, 429);

  const orgId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + HOURS * 3_600_000).toISOString();
  const rows = demoRows(orgId, now);
  // One statement per table: the Free plan allows 50 queries per request.
  const insert = ({ name, columns, rows }: { name: string; columns: string[]; rows: Row[] }) =>
    env.DB.prepare(`INSERT INTO ${name} (org_id, ${columns.join(', ')}) SELECT ?1, ${columns.map((c, i) => (name === 'ac4_returns' && c === 'status' ? "'draft'" : `json_extract(value, '$[${i}]')`)).join(', ')} FROM json_each(?2)`).bind(orgId, JSON.stringify(rows));
  const day = today(now);
  // Next year's rate stays to be confirmed: one of the tasks to see.
  const years = [...new Set([addDays(day, -90), day].map((d) => Number(d.slice(0, 4))))];
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO organizations (id, name, locale, address, warehousekeeper_no, warehouse_no, created_at, created_by_sub, demo_expires_at)
       VALUES (?, ?, ?, 'Voorbeeldstraat 1, 9000 Gent', 'VOORBEELD-1', 'VOORBEELD-2', ?, ?, ?)`
    ).bind(orgId, BREWERY, isLocale(body.locale) ? body.locale : 'nl', at, sub, expiresAt),
    env.DB.prepare("INSERT INTO memberships (id, org_id, user_sub, issuer, invited_email, role, status, invited_at, accepted_at) VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?)").bind(crypto.randomUUID(), orgId, sub, issuer, email, at, at),
    ...rows.filter((t) => t.rows.length).map(insert),
    // Filed only now: a filed return takes no more lines.
    env.DB.prepare("UPDATE ac4_returns SET status = 'filed' WHERE org_id = ?").bind(orgId),
    env.DB.prepare("INSERT INTO yearly_rates (org_id, year, bracket, confirmed_by, confirmed_at) SELECT ?, value, '12500', 'Voorbeelddata', ? FROM json_each(?)").bind(orgId, at, JSON.stringify(years)),
  ]);
  // A login provider with restricted clients lets them in only now.
  await syncAddresses(env, [email]);
  return json({ orgId, expiresAt, created: true }, 201);
}

async function deleteExpired(env: Env): Promise<Response> {
  const at = new Date().toISOString();
  const { results } = await env.DB.prepare('SELECT id FROM organizations WHERE demo_expires_at <= ? ORDER BY demo_expires_at').bind(at).all<{ id: string }>();
  if (!results.length) return json({ deleted: 0, left: 0 });
  const id = results[0].id;
  const members = (await env.DB.prepare('SELECT invited_email AS email FROM memberships WHERE org_id = ?').bind(id).all<{ email: string }>()).results;
  // What points at something goes before it. A reversal points at a movement
  // of its own table: those first.
  await env.DB.batch([
    ...['push_devices', 'restore_rows', 'ac4_movements', 'ac4_lines', 'ac4_returns', 'declaration_brews', 'declarations'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE org_id = ?`).bind(id)),
    env.DB.prepare('DELETE FROM stock_movements WHERE org_id = ? AND reverses_id IS NOT NULL').bind(id),
    ...['stock_movements', 'yearly_rates', 'documents', 'lot_brews', 'finished_lots', 'brew_readings', 'brew_vessels', 'brews', 'material_lots', 'recipe_lines', 'recipe_versions', 'beers', 'formats', 'vessels', 'materials', 'partners', 'memberships'].map((t) =>
      env.DB.prepare(`DELETE FROM ${t} WHERE org_id = ?`).bind(id)
    ),
    env.DB.prepare('DELETE FROM organizations WHERE id = ? AND demo_expires_at IS NOT NULL').bind(id),
  ]);
  await syncAddresses(env, members.map((m) => m.email));
  return json({ deleted: 1, left: results.length - 1 });
}

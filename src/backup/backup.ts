// A brewery's whole register as one file, and that file back into an empty
// brewery. The screen does the heavy lifting, in pieces: a Worker on the Free
// plan has 10 ms of CPU and 50 queries per request, a register can be years.
//
//   GET  backup               what there is: tables, columns, row counts
//   GET  backup/<table>?after=<n>   a page of rows, made by the database itself
//   POST backup/made          a complete file was saved: the reminder waits
//   POST restore              start: only into a brewery without a register
//   POST restore/rows         { position, table, rows }: a piece, set aside
//   POST restore/finish       { brewery, counts }: all of it at once, or nothing
//
// Admins only.
import type { Env } from '../env';
import { errorJson } from '../errors';
import { json, readBody } from '../http';
import { requireRole } from '../organizations/auth';
import { isLocale } from '../organizations/locale';
import { HOLDS_ANYTHING, TABLES, tableNamed } from './tables';

const MAX_ROWS = 1000;
const MAX_TEXT = 500_000;
const DETAIL = 200;

export async function dispatchBackupRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const [, org, rest] = pathname.match(/^\/organizations\/([^/]+)\/((?:backup|restore)(?:\/[a-z0-9_]+)?)$/) ?? [];
  if (!org) return null;
  const route = `${request.method} ${rest}`;
  const page = request.method === 'GET' ? tableNamed(rest.match(/^backup\/(.+)$/)?.[1]) : undefined;
  if (!page && !['GET backup', 'POST backup/made', 'POST restore', 'POST restore/rows', 'POST restore/finish'].includes(route)) return null;
  const access = await requireRole(request, env, org, ['admin']);
  if (access instanceof Response) return access;

  if (page) return readPage(env, org, page, Number(new URL(request.url).searchParams.get('after')) || 0);
  if (route === 'GET backup') return readContents(env, org);
  if (route === 'POST backup/made') {
    await env.DB.prepare('UPDATE organizations SET last_backup_at = ? WHERE id = ?').bind(new Date().toISOString(), org).run();
    return json({ ok: true });
  }
  if (route === 'POST restore') return start(env, org);
  const body = await readBody(request);
  return route === 'POST restore/rows' ? setAside(env, org, body) : finish(env, org, body);
}

async function readContents(env: Env, org: string): Promise<Response> {
  const counts = TABLES.map((t) => `(SELECT COUNT(*) FROM ${t.name} WHERE org_id = ?1) AS ${t.name}`).join(', ');
  const row = (await env.DB.prepare(`SELECT last_backup_at, first_brew_no, ${counts} FROM organizations WHERE id = ?1`).bind(org).first<Record<string, number | string | null>>())!;
  return json({ lastBackupAt: row.last_backup_at, firstBrewNo: row.first_brew_no, tables: TABLES.map((t) => ({ name: t.name, columns: t.columns, rows: row[t.name] })) });
}

// The database writes the JSON and the Worker only passes it on.
async function readPage(env: Env, org: string, table: (typeof TABLES)[number], after: number): Promise<Response> {
  const page = await env.DB.prepare(
    `SELECT json_group_array(json_array(${table.columns.join(', ')})) AS rows, MAX(place) AS last, COUNT(*) AS n
     FROM (SELECT rowid AS place, * FROM ${table.name} WHERE org_id = ? AND rowid > ? ORDER BY rowid LIMIT ?)`
  )
    .bind(org, after, table.page)
    .first<{ rows: string; last: number | null; n: number }>();
  return new Response(`{"rows":${page!.rows},"next":${page!.n === table.page ? page!.last : null}}`, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

const holdsAnything = async (env: Env, org: string) => Boolean((await env.DB.prepare(`SELECT ${HOLDS_ANYTHING} AS yes`).bind(org).first<{ yes: number }>())!.yes);

async function start(env: Env, org: string): Promise<Response> {
  if (await holdsAnything(env, org)) return errorJson('restore_not_empty', 409);
  await env.DB.prepare('DELETE FROM restore_rows WHERE org_id = ?').bind(org).run();
  return json({ ok: true });
}

async function setAside(env: Env, org: string, body: Record<string, unknown>): Promise<Response> {
  const table = tableNamed(body.table);
  const { position, rows } = body;
  const fits = (value: unknown, integer: boolean) => value === null || (integer ? Number.isSafeInteger(value) : typeof value === 'string' && value.length <= MAX_TEXT);
  if (!table || !Number.isSafeInteger(position) || (position as number) < 0 || !Array.isArray(rows) || rows.length > MAX_ROWS) return errorJson('backup_damaged', 400);
  const firstInteger = table.texts.length;
  if (!rows.every((row) => Array.isArray(row) && row.length === table.columns.length && row.every((v, i) => fits(v, i >= firstInteger)))) return errorJson('backup_damaged', 400);
  await env.DB.prepare('INSERT OR REPLACE INTO restore_rows (org_id, position, table_name, rows) VALUES (?, ?, ?, ?)').bind(org, position, table.name, JSON.stringify(rows)).run();
  return json({ ok: true });
}

async function finish(env: Env, org: string, body: Record<string, unknown>): Promise<Response> {
  const brewery = (body.brewery && typeof body.brewery === 'object' ? body.brewery : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, DETAIL) || null : null);
  const name = text(brewery.name);
  if (!name) return errorJson('backup_damaged', 400);

  // A practice stays one, and may not end up in a real register: what was
  // "filed" in it never was. A backup from before there was practising is real.
  // Into a copy to practise in, everything is a practice.
  const now = await env.DB.prepare('SELECT practising, copy_of FROM organizations WHERE id = ?').bind(org).first<{ practising: number; copy_of: string | null }>();
  const practising = brewery.practising === true || now!.copy_of !== null;
  if (practising && !now!.practising) return errorJson('restore_practice', 409);
  const firstBrewNo = Number.isSafeInteger(brewery.firstBrewNo) && (brewery.firstBrewNo as number) > 0 ? brewery.firstBrewNo : 1;

  // Did every piece arrive?
  const counts = (body.counts && typeof body.counts === 'object' ? body.counts : {}) as Record<string, unknown>;
  const { results } = await env.DB.prepare('SELECT table_name AS name, SUM(json_array_length(rows)) AS n FROM restore_rows WHERE org_id = ? GROUP BY table_name').bind(org).all<{ name: string; n: number }>();
  const arrived = new Map(results.map((r) => [r.name, r.n]));
  if (TABLES.some((t) => (arrived.get(t.name) ?? 0) !== (counts[t.name] ?? 0))) return errorJson('backup_damaged', 400);

  const db = env.DB;
  // One transaction. A condition that must hold is a row that may not be
  // written: it breaks restore_rows' own check, and then nothing happened.
  const refuseIf = (position: number, condition: string) => db.prepare(`INSERT INTO restore_rows (org_id, position, table_name, rows, fine) SELECT ?1, ${position}, '', '[]', 0 WHERE ${condition}`).bind(org);
  // Rows of another brewery, on an installation with several, are never
  // pointed at, whatever a file says.
  const strangers = TABLES.flatMap((t) =>
    Object.entries(t.refs).map(([column, other]) => `EXISTS (SELECT 1 FROM ${t.name} x WHERE x.org_id = ?1 AND x.${column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${other} y WHERE y.id = x.${column} AND y.org_id = ?1))`)
  ).join(' OR ');
  try {
    await db.batch([
      refuseIf(-1, HOLDS_ANYTHING),
      ...TABLES.map((t) =>
        db
          .prepare(
            // In the order it was recorded: the ledger checks every movement
            // against the stock before it, exactly as it did then. A filed
            // return is filed last: it takes no more lines after that.
            `INSERT INTO ${t.name} (org_id, ${t.columns.join(', ')})
             SELECT ?1, ${t.columns.map((c, i) => (t.name === 'ac4_returns' && c === 'status' ? "'draft'" : `json_extract(r.value, '$[${i}]')`)).join(', ')}
             FROM restore_rows s, json_each(s.rows) r WHERE s.org_id = ?1 AND s.table_name = ?2 ORDER BY s.position, r.key`
          )
          .bind(org, t.name)
      ),
      db
        .prepare(
          `UPDATE ac4_returns SET status = 'filed' WHERE org_id = ?1 AND id IN
             (SELECT json_extract(r.value, '$[0]') FROM restore_rows s, json_each(s.rows) r WHERE s.org_id = ?1 AND s.table_name = 'ac4_returns' AND json_extract(r.value, '$[${tableNamed('ac4_returns')!.columns.indexOf('status')}]') = 'filed')`
        )
        .bind(org),
      refuseIf(-2, strangers),
      db
        .prepare('UPDATE organizations SET name = ?, locale = ?, address = ?, warehousekeeper_no = ?, warehouse_no = ?, payment_mode = ?, practising = ?, started_on = ?, first_brew_no = ? WHERE id = ?')
        .bind(name, isLocale(brewery.locale) ? brewery.locale : 'nl', text(brewery.address), text(brewery.warehousekeeperNo), text(brewery.warehouseNo), brewery.paymentMode === 'periodic' ? 'periodic' : 'immediate', practising ? 1 : 0, practising ? null : text(brewery.startedOn), firstBrewNo, org),
      db.prepare('DELETE FROM restore_rows WHERE org_id = ?').bind(org),
    ]);
  } catch (err) {
    console.error('Restore refused', err);
    if (await holdsAnything(env, org)) return errorJson('restore_not_empty', 409);
    return /UNIQUE constraint failed: \w+\.id\b/.test(String(err)) ? errorJson('restore_already_here', 409) : errorJson('backup_damaged', 400);
  }
  return json({ ok: true });
}

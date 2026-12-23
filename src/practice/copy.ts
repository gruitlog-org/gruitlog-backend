// The lab ("labo" on the screens): a copy of a real brewery to try things
// out in, next to it, in the same
// installation. Nothing in it counts, everything printed says so, and it
// goes as a whole. One at a time; it never becomes a real one.
//
//   GET    practice/copy                → { id, madeAt } | { id: null }
//   POST   practice/copy { keep: 'all' | 'lists' } → { id }
//   DELETE practice/copy
//
// Asked of the real brewery, by its admins, who are the copy's admins too.
import { TABLES } from '../backup/tables';
import type { Env } from '../env';
import { errorJson } from '../errors';
import { json, readBody } from '../http';
import { textsIn } from '../notify/texts';
import { requireRole } from '../organizations/auth';
import { deleteBrewery } from '../organizations/delete';
import type { OrganizationRow } from '../organizations/types';
import { LISTS } from './practice';

export async function dispatchCopyRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const [, org] = pathname.match(/^\/organizations\/([^/]+)\/practice\/copy$/) ?? [];
  if (!org || !['GET', 'POST', 'DELETE'].includes(request.method)) return null;
  const access = await requireRole(request, env, org, ['admin']);
  if (access instanceof Response) return access;
  const db = env.DB;
  const copy = await db.prepare('SELECT id, created_at AS madeAt FROM organizations WHERE copy_of = ?').bind(org).first<{ id: string; madeAt: string }>();
  if (request.method === 'GET') return json(copy ?? { id: null });
  if (request.method === 'DELETE') {
    if (copy) await deleteBrewery(env, copy.id);
    return json({ ok: true });
  }

  const source = (await db.prepare('SELECT * FROM organizations WHERE id = ?').bind(org).first<OrganizationRow>())!;
  if (source.practising || source.copy_of || source.demo_expires_at) return errorJson('copy_only_real', 409);
  if (copy) return errorJson('copy_exists', 409);
  const { keep } = await readBody(request);
  if (keep !== 'all' && keep !== 'lists') return json({ error: 'unknown keep' }, 400);

  const id = crypto.randomUUID();
  // Its rows need ids of their own: the old one with this before it, and the
  // same in every column that points at one. So the database copies it by itself.
  const mark = `${id.slice(0, 8)}-`;
  const tables = TABLES.filter((t) => keep === 'all' || LISTS.includes(t.name));
  const now = new Date().toISOString();
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO organizations (id, name, locale, address, warehousekeeper_no, warehouse_no, payment_mode, created_at, created_by_sub, practising, copy_of, first_brew_no)
           SELECT ?1, name || ?2, locale, address, warehousekeeper_no, warehouse_no, payment_mode, ?3, ?4, 1, id,
             MAX(first_brew_no, (SELECT COALESCE(MAX(number), 0) + 1 FROM brews WHERE org_id = ?5)) FROM organizations WHERE id = ?5`
        )
        .bind(id, ` (${textsIn(source.locale).lab})`, now, access.caller.sub, org),
      db
        .prepare(
          `INSERT INTO memberships (id, org_id, user_sub, issuer, invited_email, role, status, invited_at, accepted_at)
           SELECT ?1 || id, ?2, user_sub, issuer, invited_email, role, status, ?3, ?3 FROM memberships WHERE org_id = ?4 AND role = 'admin' AND status = 'active'`
        )
        .bind(mark, id, now, org),
      // In the order it was recorded, as a restore does (backup.ts): the
      // ledger checks every movement again, and a return is filed last.
      ...tables.map((t) =>
        db
          .prepare(
            `INSERT INTO ${t.name} (org_id, ${t.columns.join(', ')})
             SELECT ?1, ${t.columns.map((c) => (c === 'id' || c in t.refs ? `?2 || ${c}` : t.name === 'ac4_returns' && c === 'status' ? "'draft'" : c)).join(', ')}
             FROM ${t.name} WHERE org_id = ?3 AND ?2 <> '' ORDER BY rowid`
          )
          .bind(id, mark, org)
      ),
      db.prepare("UPDATE ac4_returns SET status = 'filed' WHERE org_id = ?1 AND id IN (SELECT ?2 || id FROM ac4_returns WHERE org_id = ?3 AND status = 'filed')").bind(id, mark, org),
    ]);
  } catch (err) {
    // Two admins at once.
    if (String(err).includes('organizations.copy_of')) return errorJson('copy_exists', 409);
    throw err;
  }
  return json({ id }, 201);
}

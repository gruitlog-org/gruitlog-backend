// Practising: a new brewery tries gruitlog out before its register counts.
// Until it starts for real everything can be wiped, as often as it likes;
// after that nothing can (the triggers in schema.sql hold that, not this file).
//
//   POST practice/reset        { keep: 'lists' | 'nothing' }
//   POST practice/start        { keep: 'all' | 'lists', brewNumber?, filed? }
//
// `filed`: the id of a return or declaration that really went to customs. It
// stays; whatever else was filed while practising never was, and goes.
// Admins only.
import { TABLES } from '../backup/tables';
import type { Env } from '../env';
import { errorJson } from '../errors';
import { json, readBody } from '../http';
import { requireRole } from '../organizations/auth';
import { today } from '../register/validate';

// What someone sets up once, and wants to keep.
export const LISTS = ['partners', 'materials', 'vessels', 'beers', 'formats', 'recipe_versions', 'recipe_lines', 'yearly_rates'];
const PAPERS = ['ac4_movements', 'ac4_lines', 'ac4_returns', 'declaration_brews', 'declarations'];
const MAX_NUMBER = 1_000_000;
const PRACTISING = '(SELECT practising FROM organizations WHERE id = ?1) = 1';

// What points at something goes before it: the order of a backup, backwards.
function wipe(db: Env['DB'], org: string, tables: string[]): D1PreparedStatement[] {
  const gone = (table: string, only = '') => db.prepare(`DELETE FROM ${table} WHERE org_id = ?1 AND ${PRACTISING}${only}`).bind(org);
  return TABLES.map((t) => t.name)
    .filter((t) => tables.includes(t))
    .reverse()
    .flatMap((t) => (t === 'stock_movements' ? [gone(t, ' AND reverses_id IS NOT NULL'), gone(t)] : [gone(t)]));
}
const allBut = (kept: string[]) => TABLES.map((t) => t.name).filter((t) => !kept.includes(t));

export async function dispatchPracticeRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const [, org, action] = pathname.match(/^\/organizations\/([^/]+)\/practice\/(reset|start)$/) ?? [];
  if (!org || request.method !== 'POST') return null;
  const access = await requireRole(request, env, org, ['admin']);
  if (access instanceof Response) return access;
  const db = env.DB;
  const state = (await db.prepare('SELECT practising, copy_of, EXISTS (SELECT 1 FROM brews WHERE org_id = ?1) AS brews FROM organizations WHERE id = ?1').bind(org).first<{ practising: number; copy_of: string | null; brews: number }>())!;
  if (!state.practising) return errorJson('started_for_real', 409);
  const body = await readBody(request);
  const number = (value: unknown) => (Number.isInteger(value) && (value as number) > 0 && (value as number) <= MAX_NUMBER ? (value as number) : null);

  if (action === 'reset') {
    if (body.keep !== 'lists' && body.keep !== 'nothing') return json({ error: 'unknown keep' }, 400);
    await db.batch(wipe(db, org, allBut(body.keep === 'lists' ? LISTS : [])));
    return json({ ok: true });
  }

  if (state.copy_of) return errorJson('copy_stays', 409);
  if (body.keep !== 'all' && body.keep !== 'lists') return json({ error: 'unknown keep' }, 400);
  const first = body.brewNumber === undefined ? null : number(body.brewNumber);
  if (body.brewNumber !== undefined && !first) return errorJson('number_out_of_range', 400);
  const filed = body.keep === 'all' && typeof body.filed === 'string' ? body.filed : null;
  if (filed) {
    const real = await db
      .prepare("SELECT 1 FROM ac4_returns WHERE id = ?1 AND org_id = ?2 AND status = 'filed' UNION ALL SELECT 1 FROM declarations WHERE id = ?1 AND org_id = ?2 AND filed_on IS NOT NULL")
      .bind(filed, org)
      .first();
    if (!real) return errorJson('not_found', 404);
  }
  const papers = filed
    ? [
        ...['ac4_movements', 'ac4_lines'].map((t) => db.prepare(`DELETE FROM ${t} WHERE org_id = ?1 AND return_id <> ?2 AND ${PRACTISING}`).bind(org, filed)),
        db.prepare(`DELETE FROM ac4_returns WHERE org_id = ?1 AND id <> ?2 AND ${PRACTISING}`).bind(org, filed),
        db.prepare(`DELETE FROM declaration_brews WHERE org_id = ?1 AND declaration_id <> ?2 AND ${PRACTISING}`).bind(org, filed),
        db.prepare(`DELETE FROM declarations WHERE org_id = ?1 AND id <> ?2 AND ${PRACTISING}`).bind(org, filed),
      ]
    : wipe(db, org, PAPERS);
  await db.batch([
    ...(body.keep === 'lists' ? wipe(db, org, allBut(LISTS)) : papers),
    db
      .prepare('UPDATE organizations SET practising = 0, started_on = ?, started_by = ?, first_brew_no = COALESCE(?, first_brew_no) WHERE id = ?')
      .bind(today(), access.caller.name || access.caller.email, body.keep === 'lists' || !state.brews ? first : null, org),
  ]);
  return json({ ok: true });
}

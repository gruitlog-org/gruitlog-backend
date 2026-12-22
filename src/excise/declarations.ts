// The brewing declaration (brouwaangifte): which brews, and when. Due by the
// third day before mashing starts (brochure 2023, 4.7).
import type { Context } from '../register/context';
import { json } from '../http';
import { id, list, malformed, notFound, pastDay, refuse, today } from '../register/validate';
import { addDays, dayOf } from './days';

export const declarationDue = (mashAt: string) => addDays(dayOf(mashAt), -3);

interface BrewRow {
  id: string;
  number: number;
  beer: string;
  mashAt: string;
  wortAt: string | null;
  endAt: string | null;
  remarks: string | null;
}
const BREW = 'b.id, b.number, e.name AS beer, b.mash_at AS mashAt, b.wort_at AS wortAt, b.end_at AS endAt, b.remarks FROM brews b JOIN recipe_versions v ON v.id = b.recipe_id JOIN beers e ON e.id = v.beer_id';

export async function readDeclarations(c: Context): Promise<Response> {
  const [open, made, now] = await c.db.batch([
    // Not yet declared: planned, or already begun without one.
    c.db
      .prepare(`SELECT ${BREW} WHERE b.org_id = ? AND b.status IN ('planned', 'brewing', 'fermenting') AND NOT EXISTS (SELECT 1 FROM declaration_brews d WHERE d.brew_id = b.id) ORDER BY b.mash_at`)
      .bind(c.org),
    c.db.prepare('SELECT id, number, made_on AS madeOn, made_by AS madeBy, filed_on AS filedOn, snapshot FROM declarations WHERE org_id = ? ORDER BY number DESC LIMIT 500').bind(c.org),
    c.db.prepare('SELECT d.declaration_id AS declarationId, b.number, b.mash_at AS mashAt, b.status FROM declaration_brews d JOIN brews b ON b.id = d.brew_id WHERE d.org_id = ?').bind(c.org),
  ]);
  const current = now.results as { declarationId: string; number: number; mashAt: string; status: string }[];
  return json({
    open: (open.results as unknown as BrewRow[]).map((b) => ({ ...b, due: declarationDue(b.mashAt) })),
    made: (made.results as { id: string; snapshot: string }[]).map(({ snapshot, ...d }) => {
      const kept = JSON.parse(snapshot) as { brews: BrewRow[] };
      // The brew day moved, or was cancelled, after it was declared.
      const changed = current.some((b) => b.declarationId === d.id && (b.status === 'cancelled' || kept.brews.find((k) => k.number === b.number)?.mashAt !== b.mashAt));
      return { ...d, ...kept, changed };
    }),
  });
}

export async function makeDeclaration(c: Context, body: Record<string, unknown>): Promise<Response> {
  const wanted = list(body.brews, 'brews', (b) => id(b.id, 'id'));
  const [{ results: brews }, org] = await Promise.all([
    c.db.prepare(`SELECT ${BREW} WHERE b.org_id = ? AND b.status <> 'cancelled' AND b.id IN (SELECT value FROM json_each(?)) ORDER BY b.mash_at, b.number`).bind(c.org, JSON.stringify(wanted)).all<BrewRow>(),
    c.db.prepare('SELECT name, address, warehousekeeper_no AS warehousekeeperNo, warehouse_no AS warehouseNo FROM organizations WHERE id = ?').bind(c.org).first(),
  ]);
  if (brews.length !== new Set(wanted).size) throw notFound();
  const declarationId = crypto.randomUUID();
  try {
    await c.db.batch([
      c.db
        .prepare('INSERT INTO declarations (id, org_id, number, made_on, made_by, snapshot, created_at) SELECT ?1, ?2, (SELECT COALESCE(MAX(number), 0) + 1 FROM declarations WHERE org_id = ?2), ?3, ?4, ?5, ?6')
        .bind(declarationId, c.org, today(), c.by, JSON.stringify({ brewery: org, brews }), c.now),
      c.db.prepare('INSERT INTO declaration_brews (brew_id, declaration_id, org_id) SELECT value, ?1, ?2 FROM json_each(?3)').bind(declarationId, c.org, JSON.stringify(brews.map((b) => b.id))),
    ]);
  } catch (err) {
    if (String(err).includes('declaration_brews.brew_id')) throw refuse('brew_declared', 409);
    throw err;
  }
  return json({ id: declarationId }, 201);
}

// Handed in or sent.
export async function fileDeclaration(c: Context, declarationId: string, body: Record<string, unknown>): Promise<Response> {
  if (body.filedOn === undefined) throw malformed('nothing to change');
  const { meta } = await c.db.prepare('UPDATE declarations SET filed_on = ? WHERE id = ? AND org_id = ? AND filed_on IS NULL').bind(pastDay(body.filedOn, 'filedOn'), declarationId, c.org).run();
  if (meta.changes) return json({ ok: true });
  if (await c.db.prepare('SELECT 1 FROM declarations WHERE id = ? AND org_id = ?').bind(declarationId, c.org).first()) throw refuse('already_filed', 409);
  throw notFound();
}

// A filled-in Excel template, all at once (radjow-frontends reads the file):
//
//   POST import { partners, materials, formats, vessels, recipes, stock, note }
//     → { added: { partners: 3, … }, skipped: 2 }
//
// What is there already, by its name, stays as it is and is skipped: the same
// file again adds nothing twice. Recipes and stock point at the lists by name,
// in the file or in the brewery. Everything goes in, or nothing.
//
// Stock only while practising (src/practice): it is what a brewery begins
// with. After that beer and malt come in as they do in the brewery.
import type { Context } from './context';
import { json } from '../http';
import { insertMovements } from './ledger';
import { columnsOf, LIST_NAMES, LISTS, valuesOf } from './lists';
import { list, malformed, name, optionalDay, quantity, refuse, text, today, whole } from './validate';

const MAX = 500;
type Known = Map<string, string>;
// As SQLite's NOCASE, which guards the names: only a to z.
const key = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

export async function importAll(c: Context, body: Record<string, unknown>): Promise<Response> {
  const rowsOf = <T>(field: string, read: (row: Record<string, unknown>) => T) => list(body[field] ?? [], field, read, { min: 0, max: MAX });
  const lists = LIST_NAMES.map((which) => ({ which, rows: rowsOf(which, (row) => valuesOf(LISTS[which], row)) }));
  const recipes = rowsOf('recipes', (r) => ({
    name: name(r.name),
    targetPlatoC: whole(r.targetPlatoC, 'targetPlatoC', { min: 100, max: 4000 }),
    lines: list(r.lines, 'lines', (l) => ({ material: name(l.material), gPerHl: quantity(l.gPerHl) })),
  }));
  const stock = rowsOf('stock', (s) => {
    const supplierLot = text(s.supplierLot, 'supplierLot');
    if (!supplierLot && s.lotUnknown !== true) throw refuse('lot_required');
    return { material: name(s.material), supplier: name(s.supplier), supplierLot, bestBefore: optionalDay(s.bestBefore, 'bestBefore'), quantity: quantity(s.quantity) };
  });
  const note = text(body.note, 'note');

  const [org, beers, lots, ...there] = await c.db.batch<Record<string, string | number | null>>([
    c.db.prepare('SELECT practising FROM organizations WHERE id = ?').bind(c.org),
    c.db.prepare('SELECT id, name FROM beers WHERE org_id = ?').bind(c.org),
    c.db.prepare('SELECT material_id AS material, supplier_id AS supplier, supplier_lot AS lot FROM material_lots WHERE org_id = ?').bind(c.org),
    // Its name is a list's first field: a vessel's is its number.
    ...LIST_NAMES.map((which) => c.db.prepare(`SELECT id, ${columnsOf(LISTS[which])[0]} AS name${which === 'materials' ? ', unit' : ''} FROM ${LISTS[which].table} WHERE org_id = ?`).bind(c.org)),
  ]);
  if (stock.length && !org.results[0].practising) throw refuse('stock_only_practising', 409);

  const statements: D1PreparedStatement[] = [];
  const added: Record<string, number> = {};
  let skipped = 0;
  const known: Record<string, Known> = {};
  const units = new Map(there[LIST_NAMES.indexOf('materials')].results.map((m) => [m.id, m.unit]));
  lists.forEach(({ which, rows }, i) => {
    const names: Known = (known[which] = new Map(there[i].results.map((r) => [key(String(r.name)), String(r.id)])));
    const columns = columnsOf(LISTS[which]);
    const fresh = rows.flatMap((values) => {
      const its = key(String(values[0]));
      if (names.has(its)) return [];
      const id = crypto.randomUUID();
      names.set(its, id);
      if (which === 'materials') units.set(id, values[columns.indexOf('unit')]);
      return [[id, ...values]];
    });
    added[which] = fresh.length;
    skipped += rows.length - fresh.length;
    if (fresh.length)
      statements.push(
        c.db
          .prepare(`INSERT INTO ${LISTS[which].table} (org_id, id, ${columns.join(', ')}) SELECT ?1, ${['', ...columns].map((_, n) => `value->>${n}`).join(', ')} FROM json_each(?2)`)
          .bind(c.org, JSON.stringify(fresh))
      );
  });
  const find = (which: string, wanted: string) => {
    const id = known[which].get(key(wanted));
    if (!id) throw malformed(`${which} has no ${wanted}`);
    return id;
  };

  const brewed: Known = new Map(beers.results.map((b) => [key(String(b.name)), String(b.id)]));
  const newBeers = recipes.flatMap((r) => {
    if (brewed.has(key(r.name))) return [];
    const beer = { id: crypto.randomUUID(), recipeId: crypto.randomUUID(), name: r.name, targetPlatoC: r.targetPlatoC, lines: r.lines.map((l) => ({ materialId: find('materials', l.material), gPerHl: l.gPerHl })) };
    if (beer.lines.some((l) => units.get(l.materialId) !== 'g')) throw malformed('a recipe is in grams');
    brewed.set(key(r.name), beer.id);
    return [beer];
  });
  added.recipes = newBeers.length;
  skipped += recipes.length - newBeers.length;
  if (newBeers.length) {
    const lines = newBeers.flatMap((b) => b.lines.map((l, i) => ({ recipeId: b.recipeId, position: i + 1, ...l })));
    statements.push(
      c.db.prepare("INSERT INTO beers (id, org_id, name) SELECT value->>'id', ?1, value->>'name' FROM json_each(?2)").bind(c.org, JSON.stringify(newBeers)),
      c.db
        .prepare("INSERT INTO recipe_versions (id, org_id, beer_id, version, target_plato_c, created_at) SELECT value->>'recipeId', ?1, value->>'id', 1, value->>'targetPlatoC', ?2 FROM json_each(?3)")
        .bind(c.org, c.now, JSON.stringify(newBeers)),
      c.db.prepare("INSERT INTO recipe_lines (recipe_id, position, org_id, material_id, g_per_hl) SELECT value->>'recipeId', value->>'position', ?1, value->>'materialId', value->>'gPerHl' FROM json_each(?2)").bind(c.org, JSON.stringify(lines))
    );
  }

  // A lot of this supplier that is there already is not counted again.
  const lotKey = (material: unknown, supplier: unknown, lot: unknown) => JSON.stringify([material, supplier, lot]);
  const have = new Set(lots.results.map((l) => lotKey(l.material, l.supplier, l.lot)));
  const newLots = stock
    .map((s) => ({ ...s, id: crypto.randomUUID(), materialId: find('materials', s.material), supplierId: find('partners', s.supplier) }))
    .filter((s) => !have.has(lotKey(s.materialId, s.supplierId, s.supplierLot)));
  added.stock = newLots.length;
  skipped += stock.length - newLots.length;
  if (newLots.length) {
    const on = today();
    statements.push(
      c.db.prepare("UPDATE partners SET is_supplier = 1 WHERE org_id = ?1 AND is_supplier = 0 AND id IN (SELECT value->>'supplierId' FROM json_each(?2))").bind(c.org, JSON.stringify(newLots)),
      c.db
        .prepare(
          `INSERT INTO material_lots (id, org_id, material_id, supplier_id, supplier_lot, best_before, received_on, created_at)
           SELECT value->>'id', ?1, value->>'materialId', value->>'supplierId', value->>'supplierLot', value->>'bestBefore', ?2, ?3 FROM json_each(?4)`
        )
        .bind(c.org, on, c.now, JSON.stringify(newLots)),
      insertMovements(c, crypto.randomUUID(), on, newLots.map((s) => ({ kind: 'receipt', materialLotId: s.id, quantity: s.quantity, partnerId: s.supplierId, reason: note })))
    );
  }

  if (statements.length) {
    try {
      await c.db.batch(statements);
    } catch (err) {
      // Someone added the same name meanwhile.
      if (String(err).includes('UNIQUE')) throw refuse('import_changed', 409);
      throw err;
    }
  }
  return json({ added, skipped }, 201);
}

// From any lot number to where it came from and where it went. What was taken
// back does not count.
import type { Context } from './context';
import { json } from '../http';
import { ORIGIN } from './ledger';
import { notFound, text } from './validate';

const LIVE = 'NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_id = m.id)';

// Lots with this in their number, both sides. % and _ are just characters.
export async function searchLots(c: Context, query: unknown): Promise<Response> {
  const q = text(query, 'q', 100);
  if (!q) return json({ materialLots: [], finishedLots: [] });
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  const [materialLots, finishedLots] = await c.db.batch([
    c.db
      .prepare(
        `SELECT l.id, l.supplier_lot AS lotNo, t.name AS name, p.name AS detail, l.received_on AS "on" FROM material_lots l JOIN materials t ON t.id = l.material_id JOIN partners p ON p.id = l.supplier_id
         WHERE l.org_id = ?1 AND l.supplier_lot LIKE ?2 ESCAPE '\\' ORDER BY l.received_on DESC LIMIT 50`
      )
      .bind(c.org, like),
    c.db
      .prepare(
        `SELECT f.id, f.lot_no AS lotNo, e.name AS name, o.name AS detail, f.packaged_on AS "on" FROM finished_lots f JOIN beers e ON e.id = f.beer_id JOIN formats o ON o.id = f.format_id
         WHERE f.org_id = ?1 AND f.lot_no LIKE ?2 ESCAPE '\\' AND EXISTS (SELECT 1 FROM stock_movements m WHERE m.finished_lot_id = f.id AND ${ORIGIN}) ORDER BY f.packaged_on DESC LIMIT 50`
      )
      .bind(c.org, like),
  ]);
  return json({ materialLots: materialLots.results, finishedLots: finishedLots.results });
}

// The finished lots with what is left of them and who has the rest: a recall list.
const lotsWithCustomers = (c: Context, lots: string, bind: string) => [
  c.db
    .prepare(
      `SELECT f.id, f.lot_no AS lotNo, e.name AS beer, o.name AS format, f.packaged_on AS packagedOn, f.best_before AS bestBefore,
         (SELECT COALESCE(SUM(quantity), 0) FROM stock_movements m WHERE m.finished_lot_id = f.id AND ${ORIGIN}) AS packaged,
         (SELECT COALESCE(SUM(quantity), 0) FROM stock_movements WHERE finished_lot_id = f.id) AS here
       FROM finished_lots f JOIN beers e ON e.id = f.beer_id JOIN formats o ON o.id = f.format_id
       WHERE f.org_id = ?1 AND f.id IN (${lots}) AND EXISTS (SELECT 1 FROM stock_movements m WHERE m.finished_lot_id = f.id AND ${ORIGIN}) ORDER BY f.packaged_on, f.lot_no`
    )
    .bind(c.org, bind),
  c.db
    .prepare(
      `SELECT m.finished_lot_id AS lotId, m.partner_id AS partnerId, p.name AS partner, p.address, p.contact, -m.quantity AS units, m.occurred_on AS "on", d.number AS documentNo
       FROM stock_movements m LEFT JOIN partners p ON p.id = m.partner_id LEFT JOIN documents d ON d.id = m.document_id
       WHERE m.org_id = ?1 AND m.finished_lot_id IN (${lots}) AND m.kind IN ('sale', 'dispatch_suspended') AND ${LIVE} ORDER BY p.name COLLATE NOCASE, m.occurred_on, m.seq`
    )
    .bind(c.org, bind),
];
const joined = (lots: D1Result, sales: D1Result) => (lots.results as { id: string }[]).map((l) => ({ ...l, customers: (sales.results as { lotId: string }[]).filter((s) => s.lotId === l.id) }));

const MATERIAL = `l.id, l.supplier_lot AS supplierLot, t.name AS material, t.unit, p.name AS supplier, p.contact AS supplierContact, l.received_on AS receivedOn, l.best_before AS bestBefore`;
const MATERIAL_FROM = 'FROM material_lots l JOIN materials t ON t.id = l.material_id JOIN partners p ON p.id = l.supplier_id';

export async function traceMaterial(c: Context, lotId: string): Promise<Response> {
  const into = `SELECT lb.lot_id FROM stock_movements m JOIN lot_brews lb ON lb.brew_id = m.brew_id WHERE m.material_lot_id = ?2 AND m.kind = 'consumption' AND ${LIVE}
    UNION SELECT m.into_lot_id FROM stock_movements m WHERE m.material_lot_id = ?2 AND m.into_lot_id IS NOT NULL AND ${LIVE}`;
  const [lot, brews, lots, sales] = await c.db.batch([
    c.db.prepare(`SELECT ${MATERIAL}, (SELECT COALESCE(SUM(quantity), 0) FROM stock_movements WHERE material_lot_id = l.id) AS here ${MATERIAL_FROM} WHERE l.org_id = ?1 AND l.id = ?2`).bind(c.org, lotId),
    c.db
      .prepare(
        `SELECT b.id, b.number, e.name AS beer, b.status, b.mash_at AS mashAt, -SUM(m.quantity) AS quantity FROM stock_movements m JOIN brews b ON b.id = m.brew_id JOIN recipe_versions v ON v.id = b.recipe_id JOIN beers e ON e.id = v.beer_id
         WHERE m.org_id = ?1 AND m.material_lot_id = ?2 AND ${LIVE} GROUP BY b.id ORDER BY b.number`
      )
      .bind(c.org, lotId),
    ...lotsWithCustomers(c, into, lotId),
  ]);
  if (!lot.results.length) throw notFound();
  return json({ lot: lot.results[0], brews: brews.results, finishedLots: joined(lots, sales) });
}

export async function traceFinished(c: Context, lotId: string): Promise<Response> {
  const [lots, sales, brews, materials] = await c.db.batch([
    ...lotsWithCustomers(c, 'SELECT ?2', lotId),
    c.db.prepare('SELECT b.id, b.number, e.name AS beer, b.mash_at AS mashAt, lb.volume_ml AS volumeMl FROM lot_brews lb JOIN brews b ON b.id = lb.brew_id JOIN recipe_versions v ON v.id = b.recipe_id JOIN beers e ON e.id = v.beer_id WHERE lb.org_id = ? AND lb.lot_id = ? ORDER BY b.number').bind(c.org, lotId),
    c.db
      .prepare(
        `SELECT ${MATERIAL}, -SUM(m.quantity) AS quantity, b.number AS brewNo FROM stock_movements m JOIN material_lots l ON l.id = m.material_lot_id JOIN materials t ON t.id = l.material_id JOIN partners p ON p.id = l.supplier_id LEFT JOIN brews b ON b.id = m.brew_id
         WHERE m.org_id = ?1 AND m.kind = 'consumption' AND (m.into_lot_id = ?2 OR m.brew_id IN (SELECT brew_id FROM lot_brews WHERE lot_id = ?2)) AND ${LIVE} GROUP BY l.id, m.brew_id ORDER BY b.number IS NULL, b.number, t.name COLLATE NOCASE`
      )
      .bind(c.org, lotId),
  ]);
  if (!lots.results.length) throw notFound();
  return json({ lot: joined(lots, sales)[0], brews: brews.results, materials: materials.results });
}

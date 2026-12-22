// Raw materials coming in, and what there is of them.
import type { Context } from './context';
import { ownRows } from './context';
import { json } from '../http';
import { documentFor, insertMovements, movementsOf, record } from './ledger';
import { id, list, notFound, optionalDay, pastDay, quantity, refuse, text } from './validate';

export async function recordDelivery(c: Context, body: Record<string, unknown>): Promise<Response> {
  const requestId = id(body.requestId, 'requestId');
  const on = pastDay(body.on, 'on');
  const supplierId = id(body.supplierId, 'supplierId');
  const documentNo = text(body.documentNo, 'documentNo');
  const lines = list(body.lines, 'lines', (line) => {
    const supplierLot = text(line.supplierLot, 'supplierLot');
    // "Unknown" may be chosen, never forgotten.
    if (!supplierLot && line.lotUnknown !== true) throw refuse('lot_required');
    return { id: crypto.randomUUID(), materialId: id(line.materialId, 'materialId'), supplierLot, bestBefore: optionalDay(line.bestBefore, 'bestBefore'), quantity: quantity(line.quantity) };
  });
  return record(c, requestId, async () => {
    await ownRows(c, 'partners', [supplierId]);
    await ownRows(c, 'materials', lines.map((l) => l.materialId));
    const doc = documentFor(c, on, documentNo ? { kind: 'delivery_note', number: documentNo } : null);
    return [
      ...doc.statements,
      // Whoever delivers is a supplier from now on.
      c.db.prepare('UPDATE partners SET is_supplier = 1 WHERE id = ? AND is_supplier = 0').bind(supplierId),
      c.db
        .prepare(
          `INSERT INTO material_lots (id, org_id, material_id, supplier_id, supplier_lot, best_before, received_on, created_at)
           SELECT value->>'id', ?1, value->>'materialId', ?2, value->>'supplierLot', value->>'bestBefore', ?3, ?4 FROM json_each(?5)`
        )
        .bind(c.org, supplierId, on, c.now, JSON.stringify(lines)),
      insertMovements(c, requestId, on, lines.map((l) => ({ kind: 'receipt', materialLotId: l.id, quantity: l.quantity, partnerId: supplierId, documentId: doc.id }))),
    ];
  });
}

const LOT = `l.id, l.material_id AS materialId, m.name AS material, m.kind, m.unit, p.name AS supplier, l.supplier_lot AS supplierLot, l.best_before AS bestBefore, l.received_on AS receivedOn`;

// What is in stock, oldest first: the one to use first is on top. Empty lots
// only with ?all=1.
export async function materialStock(c: Context, all: boolean): Promise<Response> {
  const { results } = await c.db
    .prepare(
      `SELECT ${LOT}, COALESCE(SUM(s.quantity), 0) AS quantity
       FROM material_lots l JOIN materials m ON m.id = l.material_id JOIN partners p ON p.id = l.supplier_id LEFT JOIN stock_movements s ON s.material_lot_id = l.id
       WHERE l.org_id = ? GROUP BY l.id ${all ? '' : 'HAVING SUM(s.quantity) > 0'} ORDER BY l.received_on, l.rowid`
    )
    .bind(c.org)
    .all();
  return json(results);
}

export async function materialLot(c: Context, lotId: string): Promise<Response> {
  const lot = await c.db
    .prepare(`SELECT ${LOT} FROM material_lots l JOIN materials m ON m.id = l.material_id JOIN partners p ON p.id = l.supplier_id WHERE l.id = ? AND l.org_id = ?`)
    .bind(lotId, c.org)
    .first<Record<string, unknown>>();
  if (!lot) throw notFound();
  const movements = (await movementsOf(c, 'material', lotId)) as unknown as { quantity: number }[];
  return json({ ...lot, quantity: movements.reduce((sum, m) => sum + m.quantity, 0), movements });
}

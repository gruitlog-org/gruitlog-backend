// Finished beer: packaged, released, sold, shipped.
import type { Context } from './context';
import { ownRows } from './context';
import { json } from '../http';
import { ORIGIN, documentFor, insertMovements, movementsOf, record, type DocumentInput, type Movement } from './ledger';
import { id, list, malformed, notFound, oneOf, optionalDay, optionalId, pastDay, quantity, refuse, text, whole } from './validate';

export async function recordPackaging(c: Context, body: Record<string, unknown>): Promise<Response> {
  const requestId = id(body.requestId, 'requestId');
  const on = pastDay(body.on, 'on');
  const lotNo = text(body.lotNo, 'lotNo', 60);
  if (!lotNo) throw refuse('lot_required');
  const formatId = id(body.formatId, 'formatId');
  const units = quantity(body.units);
  // Of the finished beer, sugar at bottling included: what it is taxed on.
  const platoC = whole(body.platoC, 'platoC', { min: 1, max: 4000 });
  const abvC = whole(body.abvC, 'abvC', { min: 0, max: 3000 });
  const bestBefore = optionalDay(body.bestBefore, 'bestBefore');
  // One brew: all of it is that brew's. Several (a blend): how much of each.
  const from = list(body.brews, 'brews', (b) => ({ brewId: id(b.brewId, 'brewId'), volumeMl: b.volumeMl === undefined ? null : quantity(b.volumeMl) }), { max: 10 });
  if (from.length > 1 && from.some((b) => b.volumeMl === null)) throw malformed('a blend needs the volume of each brew');
  // What is on the label. Left out: the beer that was brewed.
  const labelled = optionalId(body.beerId, 'beerId');
  const used = list(body.lines ?? [], 'lines', (l) => ({ lotId: id(l.lotId, 'lotId'), quantity: quantity(l.quantity) }), { min: 0 });

  return record(c, requestId, async () => {
    const format = (await ownRows<{ id: string; unit_ml: number; levy: string }>(c, 'formats', [formatId], 'id, unit_ml, levy')).get(formatId)!;
    await ownRows(c, 'material_lots', used.map((l) => l.lotId));
    const { results: brews } = await c.db
      .prepare('SELECT b.id, b.status, r.beer_id AS beerId FROM brews b JOIN recipe_versions r ON r.id = b.recipe_id WHERE b.org_id = ? AND b.id IN (SELECT value FROM json_each(?))')
      .bind(c.org, JSON.stringify(from.map((b) => b.brewId)))
      .all<{ id: string; status: string; beerId: string }>();
    if (brews.length !== from.length) throw notFound();
    if (brews.some((b) => b.status === 'cancelled')) throw refuse('brew_cancelled', 409);
    await ownRows(c, 'beers', [labelled]);
    if (!labelled && new Set(brews.map((b) => b.beerId)).size > 1) throw refuse('different_beers', 409);

    // The number of a packaging that was taken back is free again.
    const taken = await c.db
      .prepare(
        `SELECT f.id, EXISTS (SELECT 1 FROM stock_movements m WHERE m.finished_lot_id = f.id AND ${ORIGIN}) AS live
         FROM finished_lots f WHERE f.org_id = ? AND f.lot_no = ? AND f.format_id = ?`
      )
      .bind(c.org, lotNo, formatId)
      .first<{ id: string; live: number }>();
    if (taken?.live) throw refuse('lot_no_taken', 409);

    const lotId = crypto.randomUUID();
    return [
      ...(taken ? [c.db.prepare('UPDATE finished_lots SET lot_no = lot_no || ? WHERE id = ?').bind(` (x${taken.id.slice(0, 6)})`, taken.id)] : []),
      c.db
        .prepare('INSERT INTO finished_lots (id, org_id, lot_no, beer_id, format_id, unit_ml, levy, plato_c, abv_c, packaged_on, best_before, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(lotId, c.org, lotNo, labelled ?? brews[0].beerId, formatId, format.unit_ml, format.levy, platoC, abvC, on, bestBefore, c.now),
      c.db
        .prepare("INSERT INTO lot_brews (lot_id, brew_id, org_id, volume_ml) SELECT ?1, value->>'brewId', ?2, value->>'volumeMl' FROM json_each(?3)")
        .bind(lotId, c.org, JSON.stringify(from.map((b) => ({ ...b, volumeMl: b.volumeMl ?? units * format.unit_ml })))),
      insertMovements(c, requestId, on, [
        { kind: 'packaging', finishedLotId: lotId, duty: 'suspended', quantity: units },
        ...used.map((l): Movement => ({ kind: 'consumption', materialLotId: l.lotId, quantity: -l.quantity, intoLotId: lotId })),
      ]),
    ];
  });
}

const LOT = `f.id, f.lot_no AS lotNo, e.id AS beerId, e.name AS beer, o.name AS format, f.unit_ml AS unitMl, f.levy, f.plato_c AS platoC, f.abv_c AS abvC, f.packaged_on AS packagedOn, f.best_before AS bestBefore`;
const FROM = 'FROM finished_lots f JOIN beers e ON e.id = f.beer_id JOIN formats o ON o.id = f.format_id';
const STOCK = `COALESCE(SUM(CASE WHEN m.duty = 'suspended' THEN m.quantity END), 0) AS suspended, COALESCE(SUM(CASE WHEN m.duty = 'paid' THEN m.quantity END), 0) AS paid`;

export async function readLots(c: Context, all: boolean): Promise<Response> {
  const { results } = await c.db
    .prepare(`SELECT ${LOT}, ${STOCK} ${FROM} LEFT JOIN stock_movements m ON m.finished_lot_id = f.id WHERE f.org_id = ? GROUP BY f.id ${all ? '' : 'HAVING suspended > 0 OR paid > 0'} ORDER BY f.packaged_on, f.rowid`)
    .bind(c.org)
    .all();
  return json(results);
}

export async function readLot(c: Context, lotId: string): Promise<Response> {
  const lot = await c.db.prepare(`SELECT ${LOT}, ${STOCK} ${FROM} LEFT JOIN stock_movements m ON m.finished_lot_id = f.id WHERE f.id = ? AND f.org_id = ? GROUP BY f.id`).bind(lotId, c.org).first<object>();
  if (!lot) throw notFound();
  return json({ ...lot, movements: await movementsOf(c, 'finished', lotId) });
}

// Beer that leaves:
//   stock     out of suspension, stays here: excise due, sold later
//   customer  out of suspension, straight to someone
//   sale      from the stock the excise is already paid on
//   shipment  still under suspension, with its e-AD
const WAYS = ['stock', 'customer', 'sale', 'shipment'] as const;

export async function recordOutgoing(c: Context, lotId: string, body: Record<string, unknown>): Promise<Response> {
  const requestId = id(body.requestId, 'requestId');
  const on = pastDay(body.on, 'on');
  const way = oneOf(body.way, WAYS, 'way');
  const units = quantity(body.units);
  // Null: over the counter, to someone without a name.
  const partnerId = way === 'stock' ? null : optionalId(body.partnerId, 'partnerId');
  const documentNo = text(body.documentNo, 'documentNo');
  if (way === 'shipment' && (!partnerId || !documentNo)) throw refuse('shipment_incomplete');

  return record(c, requestId, async () => {
    await ownRows(c, 'finished_lots', [lotId]);
    await ownRows(c, 'partners', [partnerId]);
    const doc = documentFor(c, on, documentNo ? ({ kind: way === 'shipment' ? 'ead' : 'delivery_note', number: documentNo } satisfies DocumentInput) : null);
    const move = (kind: Movement['kind'], duty: Movement['duty'], change: number, to = false): Movement => ({ kind, finishedLotId: lotId, duty, quantity: change, partnerId: to ? partnerId : null, documentId: doc.id });
    const released = [move('release', 'suspended', -units), move('release', 'paid', units)];
    const sold = move('sale', 'paid', -units, true);
    const movements = { stock: released, customer: [...released, sold], sale: [sold], shipment: [move('dispatch_suspended', 'suspended', -units, true)] }[way];
    return [
      ...doc.statements,
      ...(partnerId ? [c.db.prepare('UPDATE partners SET is_customer = 1 WHERE id = ? AND is_customer = 0').bind(partnerId)] : []),
      insertMovements(c, requestId, on, movements),
    ];
  });
}

// Brewing: a brew, what went into it, its readings.
import type { Context } from './context';
import { ownRows } from './context';
import { json } from '../http';
import { insertMovements, record } from './ledger';
import { id, list, malformed, moment, notFound, oneOf, optionalMoment, optionalWhole, pastDay, quantity, refuse, text, whole } from './validate';

const BREW = `b.id, b.number, b.status, b.recipe_id AS recipeId, r.version AS recipeVersion, r.beer_id AS beerId, e.name AS beer, r.target_plato_c AS targetPlatoC,
  b.mash_at AS mashAt, b.wort_at AS wortAt, b.end_at AS endAt, b.wort_ml AS wortMl, b.wort_plato_c AS wortPlatoC, b.remarks`;
const FROM = 'FROM brews b JOIN recipe_versions r ON r.id = b.recipe_id JOIN beers e ON e.id = r.beer_id';
const LIVE = 'NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_id = m.id)';

export async function readBrews(c: Context): Promise<Response> {
  const { results } = await c.db.prepare(`SELECT ${BREW} ${FROM} WHERE b.org_id = ? ORDER BY b.number DESC LIMIT 500`).bind(c.org).all();
  return json(results);
}

export async function planBrew(c: Context, body: Record<string, unknown>): Promise<Response> {
  const recipeId = id(body.recipeId, 'recipeId');
  const mashAt = moment(body.mashAt, 'mashAt');
  await ownRows(c, 'recipe_versions', [recipeId]);
  const row = await c.db
    .prepare("INSERT INTO brews (id, org_id, number, recipe_id, status, mash_at, created_at) SELECT ?1, ?2, (SELECT MAX(COALESCE((SELECT MAX(number) FROM brews WHERE org_id = ?2), 0) + 1, first_brew_no) FROM organizations WHERE id = ?2), ?3, 'planned', ?4, ?5 RETURNING id, number")
    .bind(crypto.randomUUID(), c.org, recipeId, mashAt, c.now)
    .first<{ id: string; number: number }>();
  return json(row, 201);
}

export async function readBrew(c: Context, brewId: string): Promise<Response> {
  const [brew, lines, used, readings, lots, vessels] = await c.db.batch([
    c.db.prepare(`SELECT ${BREW} ${FROM} WHERE b.id = ? AND b.org_id = ?`).bind(brewId, c.org),
    c.db.prepare('SELECT l.material_id AS materialId, m.name AS material, l.g_per_hl AS gPerHl FROM recipe_lines l JOIN brews b ON b.recipe_id = l.recipe_id JOIN materials m ON m.id = l.material_id WHERE b.id = ? AND b.org_id = ? ORDER BY l.position').bind(brewId, c.org),
    c.db
      .prepare(
        `SELECT m.id, m.occurred_on AS "on", -m.quantity AS quantity, m.recorded_by AS "by", l.id AS lotId, l.supplier_lot AS supplierLot, t.id AS materialId, t.name AS material, t.unit, p.name AS supplier
         FROM stock_movements m JOIN material_lots l ON l.id = m.material_lot_id JOIN materials t ON t.id = l.material_id JOIN partners p ON p.id = l.supplier_id
         WHERE m.brew_id = ? AND m.org_id = ? AND ${LIVE} ORDER BY m.seq`
      )
      .bind(brewId, c.org),
    c.db.prepare('SELECT id, taken_at AS takenAt, kind, value_c AS value, note, recorded_by AS "by" FROM brew_readings WHERE brew_id = ? AND org_id = ? ORDER BY taken_at, id').bind(brewId, c.org),
    c.db
      .prepare(
        `SELECT f.id, f.lot_no AS lotNo, e.name AS beer, o.name AS format, f.packaged_on AS packagedOn, lb.volume_ml AS volumeMl FROM lot_brews lb JOIN finished_lots f ON f.id = lb.lot_id JOIN beers e ON e.id = f.beer_id JOIN formats o ON o.id = f.format_id
         WHERE lb.brew_id = ? AND lb.org_id = ? AND EXISTS (SELECT 1 FROM stock_movements m WHERE m.finished_lot_id = f.id AND m.kind = 'packaging' AND ${LIVE}) ORDER BY f.packaged_on, f.lot_no`
      )
      .bind(brewId, c.org),
    c.db.prepare('SELECT v.id, v.number, v.kind, b.purpose FROM brew_vessels b JOIN vessels v ON v.id = b.vessel_id WHERE b.brew_id = ? AND b.org_id = ? ORDER BY v.number COLLATE NOCASE').bind(brewId, c.org),
  ]);
  if (!brew.results.length) throw notFound();
  return json({ ...(brew.results[0] as object), recipe: lines.results, used: used.results, readings: readings.results, lots: lots.results, vessels: vessels.results });
}

// The times, the wort and the remarks: the columns of the official forms.
export async function changeBrew(c: Context, brewId: string, body: Record<string, unknown>): Promise<Response> {
  const set: [string, string | number | null][] = [];
  const read = (key: string, column: string, value: () => string | number | null) => {
    if (body[key] !== undefined) set.push([column, value()]);
  };
  read('mashAt', 'mash_at', () => moment(body.mashAt, 'mashAt'));
  read('wortAt', 'wort_at', () => optionalMoment(body.wortAt, 'wortAt'));
  read('endAt', 'end_at', () => optionalMoment(body.endAt, 'endAt'));
  read('wortMl', 'wort_ml', () => optionalWhole(body.wortMl, 'wortMl', { min: 1 }));
  read('wortPlatoC', 'wort_plato_c', () => optionalWhole(body.wortPlatoC, 'wortPlatoC', { min: 1, max: 4000 }));
  read('remarks', 'remarks', () => text(body.remarks, 'remarks', 1000));
  read('status', 'status', () => oneOf(body.status, ['planned', 'brewing', 'fermenting', 'done', 'cancelled'], 'status'));
  if (!set.length) throw malformed('nothing to change');
  // Cancelled means nothing was made: not with materials or beer on it.
  const guard = body.status === 'cancelled' ? ` AND NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.brew_id = brews.id AND ${LIVE})` : '';
  const { meta } = await c.db
    .prepare(`UPDATE brews SET ${set.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ? AND org_id = ?${guard}`)
    .bind(...set.map(([, value]) => value), brewId, c.org)
    .run();
  if (!meta.changes) {
    await ownRows(c, 'brews', [brewId]);
    throw refuse('brew_in_use', 409);
  }
  return json({ ok: true });
}

export async function recordConsumption(c: Context, brewId: string, body: Record<string, unknown>): Promise<Response> {
  const requestId = id(body.requestId, 'requestId');
  const on = pastDay(body.on, 'on');
  const lines = list(body.lines, 'lines', (l) => ({ lotId: id(l.lotId, 'lotId'), quantity: quantity(l.quantity) }));
  return record(c, requestId, async () => {
    const brew = (await ownRows<{ id: string; status: string }>(c, 'brews', [brewId], 'id, status')).get(brewId)!;
    if (brew.status === 'cancelled') throw refuse('brew_cancelled', 409);
    await ownRows(c, 'material_lots', lines.map((l) => l.lotId));
    return [
      c.db.prepare("UPDATE brews SET status = 'brewing' WHERE id = ? AND status = 'planned'").bind(brewId),
      insertMovements(c, requestId, on, lines.map((l) => ({ kind: 'consumption', materialLotId: l.lotId, quantity: -l.quantity, brewId }))),
    ];
  });
}

const RANGES = { plato: { min: 0, max: 4000 }, temperature: { min: -1000, max: 12000 }, ph: { min: 0, max: 1400 }, volume: { min: 1 } } as const;

export async function recordReading(c: Context, brewId: string, body: Record<string, unknown>): Promise<Response> {
  // Its own id, made on the phone: sent twice, it is there once.
  const readingId = id(body.requestId, 'requestId');
  const kind = oneOf(body.kind, ['plato', 'temperature', 'ph', 'volume', 'note'], 'kind');
  const value = kind === 'note' ? null : whole(body.value, 'value', RANGES[kind]);
  const note = text(body.note, 'note', 1000);
  if (kind === 'note' && !note) throw malformed('an empty note');
  await ownRows(c, 'brews', [brewId]);
  await c.db
    .prepare('INSERT OR IGNORE INTO brew_readings (id, org_id, brew_id, taken_at, kind, value_c, note, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(readingId, c.org, brewId, body.takenAt === undefined ? c.now : moment(body.takenAt, 'takenAt'), kind, value, note, c.by)
    .run();
  return json({ ok: true }, 201);
}

const PURPOSES = ['mash', 'collection', 'fermentation', 'conditioning'] as const;

// PUT brews/:id/vessels { vessels: [{ id, purpose }] }: which vessels it was
// in, all of them at once (work register, columns 5 and 12). Several for one
// purpose: a brew over two fermenters.
export async function setVessels(c: Context, brewId: string, body: Record<string, unknown>): Promise<Response> {
  const vessels = list(body.vessels, 'vessels', (v) => ({ id: id(v.id, 'id'), purpose: oneOf(v.purpose, PURPOSES, 'purpose') }), { min: 0 });
  await ownRows(c, 'brews', [brewId]);
  await ownRows(c, 'vessels', vessels.map((v) => v.id));
  await c.db.batch([
    c.db.prepare('DELETE FROM brew_vessels WHERE brew_id = ? AND org_id = ?').bind(brewId, c.org),
    c.db.prepare("INSERT OR IGNORE INTO brew_vessels (brew_id, vessel_id, org_id, purpose) SELECT ?1, value->>'id', ?2, value->>'purpose' FROM json_each(?3)").bind(brewId, c.org, JSON.stringify(vessels)),
  ]);
  return json({ ok: true });
}

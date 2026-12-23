// The ledger: the one place that writes stock_movements. The database itself
// refuses a negative stock, a change and a second time (its triggers and
// unique keys); this turns those refusals into words.
import type { Context } from './context';
import { json } from '../http';
import { id, malformed, notFound, pastDay, quantity, reason, refuse, Refusal, whole } from './validate';

export type MovementKind = 'receipt' | 'consumption' | 'packaging' | 'release' | 'dispatch_suspended' | 'sale' | 'loss' | 'sample' | 'destruction' | 'count' | 'reversal';
export type Duty = 'suspended' | 'paid';

export interface Movement {
  kind: MovementKind;
  materialLotId?: string;
  finishedLotId?: string;
  duty?: Duty;
  quantity: number;
  brewId?: string;
  intoLotId?: string;
  partnerId?: string | null;
  documentId?: string | null;
  reason?: string | null;
}

// How a lot (finished_lots f) came to be: packaged here, or counted as the
// brewery began (import.ts), in the same moment as the lot itself was made.
export const ORIGIN = "(m.kind = 'packaging' OR (m.kind = 'count' AND m.recorded_at = f.created_at)) AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_id = m.id)";

const NEXT_SEQ = '(SELECT COALESCE(MAX(seq), 0) FROM stock_movements WHERE org_id = ?1)';

// All movements of one request, in one statement, whatever their number.
export function insertMovements(c: Context, requestId: string, on: string, movements: Movement[]): D1PreparedStatement {
  return c.db
    .prepare(
      `INSERT INTO stock_movements (id, org_id, seq, kind, material_lot_id, finished_lot_id, duty, quantity, occurred_on, recorded_at, recorded_by, request_id, leg, brew_id, into_lot_id, partner_id, document_id, reason)
       SELECT value->>'id', ?1, s.top + key + 1, value->>'kind', value->>'materialLotId', value->>'finishedLotId', value->>'duty', value->>'quantity', ?2, ?3, ?4, ?5, key,
              value->>'brewId', value->>'intoLotId', value->>'partnerId', value->>'documentId', value->>'reason'
       FROM json_each(?6), (SELECT ${NEXT_SEQ} AS top) s ORDER BY key`
    )
    .bind(c.org, on, c.now, c.by, requestId, JSON.stringify(movements.map((m) => ({ id: crypto.randomUUID(), ...m }))));
}

const isRecorded = async (c: Context, requestId: string) => (await c.db.prepare('SELECT 1 FROM stock_movements WHERE org_id = ? AND request_id = ? LIMIT 1').bind(c.org, requestId).first()) !== null;

// Writes it all or nothing. A phone with bad reception sends the same request
// again: then it is recorded already, and that is the answer.
export async function record(c: Context, requestId: string, statements: () => D1PreparedStatement[] | Promise<D1PreparedStatement[]>): Promise<Response> {
  if (await isRecorded(c, requestId)) return json({ ok: true, again: true });
  try {
    const results = await c.db.batch(await statements());
    if (!results.at(-1)!.meta.changes) throw refuse('nothing_to_record', 409);
  } catch (err) {
    if (err instanceof Refusal) throw err;
    const message = String(err);
    if (message.includes('stock_too_low')) throw refuse('stock_too_low', 409);
    if (message.includes('stock_movements.org_id, stock_movements.request_id') && (await isRecorded(c, requestId))) return json({ ok: true, again: true });
    if (message.includes('stock_movements.reverses_id')) throw refuse('already_reversed', 409);
    throw err;
  }
  return json({ ok: true }, 201);
}

const ADJUSTMENTS = ['count', 'loss', 'sample', 'destruction'] as const;

// A lot counted (the difference is recorded), or some of it lost, sampled or
// destroyed. Always with a reason.
export async function adjust(c: Context, side: 'material' | 'finished', lotId: string, body: Record<string, unknown>): Promise<Response> {
  const kind = ADJUSTMENTS.find((k) => k === body.kind);
  if (!kind) throw malformed('unknown kind');
  const requestId = id(body.requestId, 'requestId');
  const on = pastDay(body.on, 'on');
  const why = reason(body.reason);
  const duty = side === 'material' ? null : body.duty === 'suspended' || body.duty === 'paid' ? body.duty : undefined;
  if (duty === undefined) throw malformed('unknown duty');
  const amount = kind === 'count' ? whole(body.quantity, 'quantity') : -quantity(body.quantity);
  const [table, column] = side === 'material' ? ['material_lots', 'material_lot_id'] : ['finished_lots', 'finished_lot_id'];
  if (!(await c.db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND org_id = ?`).bind(lotId, c.org).first())) throw notFound();
  // A count's difference is worked out by the statement that writes it, so
  // nothing can come in between.
  const change = kind === 'count' ? `?8 - (SELECT COALESCE(SUM(quantity), 0) FROM stock_movements WHERE ${column} = ?2 AND duty IS ?3)` : '?8';
  return record(c, requestId, () => [
    c.db
      .prepare(
        `INSERT INTO stock_movements (id, org_id, seq, kind, ${column}, duty, quantity, occurred_on, recorded_at, recorded_by, request_id, reason)
         SELECT ?4, ?1, ${NEXT_SEQ} + 1, ?5, ?2, ?3, d.change, ?6, ?7, ?9, ?10, ?11 FROM (SELECT ${change} AS change) d WHERE d.change <> 0`
      )
      .bind(c.org, lotId, duty, crypto.randomUUID(), kind, on, c.now, amount, c.by, requestId, why),
  ]);
}

// Takes a movement back by its exact opposite. What was recorded together
// about finished beer (a release and its sale, a packaging with its sugar and
// bottles) goes back together; a line of a delivery or a brew by itself.
export async function reverse(c: Context, movementId: string, body: Record<string, unknown>): Promise<Response> {
  const requestId = id(body.requestId, 'requestId');
  const why = reason(body.reason);
  return record(c, requestId, async () => {
    const m = await c.db
      .prepare('SELECT kind, brew_id, request_id, EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_id = m.id) AS reversed FROM stock_movements m WHERE id = ? AND org_id = ?')
      .bind(movementId, c.org)
      .first<{ kind: MovementKind; brew_id: string | null; request_id: string; reversed: number }>();
    if (!m) throw notFound();
    if (m.kind === 'reversal') throw refuse('reversal_is_final', 409);
    if (m.reversed) throw refuse('already_reversed', 409);
    const alone = m.kind === 'receipt' || m.brew_id !== null;
    // What goes back in comes first, so that no stock dips below zero.
    return [
      c.db
        .prepare(
          `INSERT INTO stock_movements (id, org_id, seq, kind, material_lot_id, finished_lot_id, duty, quantity, occurred_on, recorded_at, recorded_by, request_id, leg, reason, reverses_id)
           SELECT lower(hex(randomblob(16))), ?1, ${NEXT_SEQ} + n, 'reversal', material_lot_id, finished_lot_id, duty, -quantity, occurred_on, ?2, ?3, ?4, n - 1, ?5, id
           FROM (SELECT *, ROW_NUMBER() OVER (ORDER BY quantity, seq) AS n FROM stock_movements WHERE org_id = ?1 AND ${alone ? 'id = ?6' : 'request_id = ?6'}) ORDER BY n`
        )
        .bind(c.org, c.now, c.by, requestId, why, alone ? movementId : m.request_id),
    ];
  });
}

const MOVEMENT_COLUMNS = `m.id, m.seq, m.kind, m.duty, m.quantity, m.occurred_on AS "on", m.recorded_at AS recordedAt, m.recorded_by AS "by", m.reason,
  p.name AS partner, d.kind AS documentKind, d.number AS documentNo, b.number AS brewNo, f.lot_no AS intoLotNo,
  EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_id = m.id) AS reversed`;

// Everything that happened to one lot, newest first.
export async function movementsOf(c: Context, side: 'material' | 'finished', lotId: string) {
  const { results } = await c.db
    .prepare(
      `SELECT ${MOVEMENT_COLUMNS} FROM stock_movements m LEFT JOIN partners p ON p.id = m.partner_id LEFT JOIN documents d ON d.id = m.document_id
       LEFT JOIN brews b ON b.id = m.brew_id LEFT JOIN finished_lots f ON f.id = m.into_lot_id
       WHERE m.org_id = ? AND m.${side}_lot_id = ? ORDER BY m.seq DESC`
    )
    .bind(c.org, lotId)
    .all<Record<string, unknown>>();
  return results.map((r) => ({ ...r, reversed: r.reversed === 1 }));
}

export interface DocumentInput {
  kind: 'delivery_note' | 'invoice' | 'ead' | 'other';
  number: string;
}
// The paper that goes with it: its row and its id, or neither.
export function documentFor(c: Context, on: string, doc: DocumentInput | null): { id: string | null; statements: D1PreparedStatement[] } {
  if (!doc) return { id: null, statements: [] };
  const documentId = crypto.randomUUID();
  return { id: documentId, statements: [c.db.prepare('INSERT INTO documents (id, org_id, kind, number, dated_on) VALUES (?, ?, ?, ?, ?)').bind(documentId, c.org, doc.kind, doc.number, on)] };
}

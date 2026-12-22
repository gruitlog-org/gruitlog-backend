// The stock cards (voorraadfiches): raw materials, and beer under
// suspension. Straight from the ledger: what was there before the period,
// every movement in it, and what is left after each.
import type { Context } from '../register/context';
import { json } from '../http';
import { day, malformed } from '../register/validate';

const MAX_ROWS = 2000;

export async function readRegister(c: Context, side: 'materials' | 'finished', query: URLSearchParams): Promise<Response> {
  const from = day(query.get('from'), 'from');
  const to = day(query.get('to'), 'to');
  if (from > to) throw malformed('from after to');
  // A card is per material, or per beer in a format.
  const source =
    side === 'materials'
      ? {
          key: 'l.material_id',
          columns: 't.name AS title, t.kind, t.unit, NULL AS unitMl',
          joins: 'JOIN material_lots l ON l.id = m.material_lot_id JOIN materials t ON t.id = l.material_id',
          lot: 'l.supplier_lot',
          only: '1',
        }
      : {
          key: "f.beer_id || '|' || f.format_id",
          columns: "e.name || ', ' || o.name AS title, NULL AS kind, 'piece' AS unit, f.unit_ml AS unitMl",
          joins: 'JOIN finished_lots f ON f.id = m.finished_lot_id JOIN beers e ON e.id = f.beer_id JOIN formats o ON o.id = f.format_id',
          lot: 'f.lot_no',
          only: "m.duty = 'suspended'",
        };
  const [cards, rows] = await c.db.batch([
    c.db
      .prepare(
        `SELECT ${source.key} AS id, ${source.columns}, COALESCE(SUM(CASE WHEN m.occurred_on < ?2 THEN m.quantity END), 0) AS opening, SUM(CASE WHEN m.occurred_on >= ?2 THEN 1 ELSE 0 END) AS moved
         FROM stock_movements m ${source.joins} WHERE m.org_id = ?1 AND ${source.only} AND m.occurred_on <= ?3 GROUP BY ${source.key} HAVING opening <> 0 OR moved > 0 ORDER BY title COLLATE NOCASE`
      )
      .bind(c.org, from, to),
    c.db
      .prepare(
        `SELECT ${source.key} AS card, m.seq, m.kind, m.occurred_on AS "on", m.quantity, m.reason, ${source.lot} AS lotNo, b.number AS brewNo, p.name AS partner, d.kind AS documentKind, d.number AS documentNo,
           (SELECT group_concat(x.number, ', ') FROM lot_brews lb JOIN brews x ON x.id = lb.brew_id WHERE lb.lot_id = m.finished_lot_id) AS fromBrews, w.lot_no AS intoLotNo, u.seq AS reversesSeq
         FROM stock_movements m ${source.joins} LEFT JOIN brews b ON b.id = m.brew_id LEFT JOIN partners p ON p.id = m.partner_id LEFT JOIN documents d ON d.id = m.document_id
           LEFT JOIN finished_lots w ON w.id = m.into_lot_id LEFT JOIN stock_movements u ON u.id = m.reverses_id
         WHERE m.org_id = ?1 AND ${source.only} AND m.occurred_on BETWEEN ?2 AND ?3 ORDER BY m.occurred_on, m.seq LIMIT ${MAX_ROWS + 1}`
      )
      .bind(c.org, from, to),
  ]);
  // Half a register is worse than none.
  if (rows.results.length > MAX_ROWS) throw malformed('a shorter period, please');
  return json({
    from,
    to,
    cards: (cards.results as { id: string; opening: number }[]).map(({ ...card }) => {
      let stock = card.opening;
      return {
        ...card,
        moved: undefined,
        rows: (rows.results as { card: string; quantity: number }[]).filter((r) => r.card === card.id).map(({ card: _, ...r }) => ({ ...r, stock: (stock += r.quantity) })),
      };
    }),
  });
}

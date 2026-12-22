// The excise rate per year. Reduced rates are for independent breweries up to
// 200,000 hl a year that don't brew under licence (brochure 2023, 4.11). The
// brewery states that it is one, an admin records it here, and it keeps the
// proof itself. Which year's production counts is an open question (docs:
// VRAGEN.md), so what was packaged is shown, and nothing is concluded from it.
import type { Context } from '../register/context';
import { json } from '../http';
import { oneOf, refuse, today, whole } from '../register/validate';
import { BRACKETS, rulesFor, type Bracket } from './rules';

export async function confirmedRates(c: Context): Promise<Map<number, Bracket>> {
  const { results } = await c.db.prepare('SELECT year, bracket FROM yearly_rates WHERE org_id = ?').bind(c.org).all<{ year: number; bracket: Bracket }>();
  return new Map(results.map((r) => [r.year, r.bracket]));
}

const thisYear = () => Number(today().slice(0, 4));

// Last year, this one and the next.
export async function readRates(c: Context): Promise<Response> {
  const now = thisYear();
  const [confirmed, packaged] = await c.db.batch([
    c.db.prepare('SELECT year, bracket, confirmed_by AS confirmedBy, confirmed_at AS confirmedAt FROM yearly_rates WHERE org_id = ? AND year BETWEEN ? AND ?').bind(c.org, now - 1, now + 1),
    c.db
      .prepare(
        `SELECT CAST(substr(m.occurred_on, 1, 4) AS INTEGER) AS year, SUM(m.quantity * f.unit_ml) AS ml FROM stock_movements m JOIN finished_lots f ON f.id = m.finished_lot_id
         WHERE m.org_id = ? AND m.kind = 'packaging' AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_id = m.id) GROUP BY 1`
      )
      .bind(c.org),
  ]);
  const rules = rulesFor(today());
  return json({
    years: [now - 1, now, now + 1].map((year) => ({
      year,
      bracket: null,
      confirmedBy: null,
      confirmedAt: null,
      ...(confirmed.results as { year: number }[]).find((r) => r.year === year),
      packagedMl: (packaged.results as { year: number; ml: number }[]).find((p) => p.year === year)?.ml ?? 0,
    })),
    brackets: BRACKETS.map((bracket) => ({ bracket, ...rules.rates[bracket] })),
    source: rules.source,
  });
}

// A mistake can be put right by confirming again. What is filed already keeps
// the rate it was filed with.
export async function confirmRate(c: Context, body: Record<string, unknown>): Promise<Response> {
  const year = whole(body.year, 'year', { min: thisYear() - 1, max: thisYear() + 1 });
  const bracket = oneOf(body.bracket, BRACKETS, 'bracket');
  if (bracket !== 'normal' && body.conditions !== true) throw refuse('conditions_required');
  await c.db
    .prepare('INSERT INTO yearly_rates (org_id, year, bracket, confirmed_by, confirmed_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (org_id, year) DO UPDATE SET bracket = ?3, confirmed_by = ?4, confirmed_at = ?5')
    .bind(c.org, year, bracket, c.by, c.now)
    .run();
  return json({ ok: true }, 201);
}

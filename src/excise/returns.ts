// The weekly excise return (AC4): what was released from suspension, per
// product, with what is due. gruitlog works out the figures; the brewer types
// them in at customs and records here that it is done.
import type { Context } from '../register/context';
import { json } from '../http';
import { notFound, pastDay, refuse, text, today, whole } from '../register/validate';
import { addDays, mondayOf } from './days';
import { confirmedRates } from './rate';
import { amounts, rulesFor, type Amounts, type Bracket } from './rules';
import type { LevyKind } from './types';

const LIVE = 'NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_id = m.id)';

interface Release {
  id: string;
  on: string;
  units: number;
  beer: string;
  format: string;
  unitMl: number;
  platoC: number;
  abvC: number;
  levy: LevyKind;
}
export interface Line extends Partial<Amounts> {
  product: string;
  units: number;
  unitMl: number;
  platoC: number;
  abvC: number;
  levy: LevyKind;
  // The rate of the year it was released in; as long as nobody confirmed
  // that year's, the normal one.
  year: number;
  bracket: Bracket;
  // False: gruitlog does not know what is due on it.
  known: boolean;
}
export interface Week {
  from: string;
  to: string;
  over: boolean;
  // By Thursday of the week after (brochure 2023, 4.9), unless payment is
  // deferred: then the permit says when.
  due: string | null;
  lines: Line[];
  totalCents: number;
  movements: string[];
  rules: { version: string; source: string };
  // Years in it whose rate nobody confirmed yet.
  unconfirmed: number[];
}

// The weeks with releases that are on no return yet, oldest first.
export async function openWeeks(c: Context): Promise<Week[]> {
  const [{ results }, org, confirmed] = await Promise.all([
    c.db
      .prepare(
        `SELECT m.id, m.occurred_on AS "on", -m.quantity AS units, e.name AS beer, o.name AS format, f.unit_ml AS unitMl, f.plato_c AS platoC, f.abv_c AS abvC, f.levy
         FROM stock_movements m JOIN finished_lots f ON f.id = m.finished_lot_id JOIN beers e ON e.id = f.beer_id JOIN formats o ON o.id = f.format_id
         WHERE m.org_id = ? AND m.kind = 'release' AND m.duty = 'suspended' AND ${LIVE} AND NOT EXISTS (SELECT 1 FROM ac4_movements a WHERE a.movement_id = m.id)
         ORDER BY m.occurred_on, m.seq`
      )
      .bind(c.org)
      .all<Release>(),
    c.db.prepare('SELECT payment_mode FROM organizations WHERE id = ?').bind(c.org).first<{ payment_mode: string }>(),
    confirmedRates(c),
  ]);
  const weeks = new Map<string, Release[]>();
  for (const r of results) weeks.set(mondayOf(r.on), [...(weeks.get(mondayOf(r.on)) ?? []), r]);
  return [...weeks].map(([from, releases]) => week(from, releases, org?.payment_mode === 'periodic', confirmed));
}

const yearOf = (day: string) => Number(day.slice(0, 4));

function week(from: string, releases: Release[], deferred: boolean, confirmed: Map<number, Bracket>): Week {
  const rules = rulesFor(from);
  // One product: the same beer in the same format with the same degrees.
  // Rounding is per product (brochure, 2.5), so what is one matters. A week
  // over New Year has two years' rates, so also two products.
  const products = new Map<string, Release>();
  for (const r of releases) {
    const key = [r.beer, r.format, r.unitMl, r.platoC, r.abvC, r.levy, yearOf(r.on)].join('|');
    products.set(key, { ...r, units: r.units + (products.get(key)?.units ?? 0) });
  }
  const lines = [...products.values()].map(({ on, beer, format, units, unitMl, platoC, abvC, levy }): Line => {
    const year = yearOf(on);
    const bracket = confirmed.get(year) ?? 'normal';
    const due = amounts({ units, unitMl, platoC, abvC, levy }, rules, bracket);
    return { product: `${beer}, ${format}`, units, unitMl, platoC, abvC, levy, year, bracket, known: due !== null, ...due };
  });
  const to = addDays(from, 6);
  return {
    from,
    to,
    over: to < today(),
    due: deferred ? null : addDays(from, 10),
    lines,
    totalCents: lines.reduce((sum, l) => sum + (l.exciseCents ?? 0) + (l.specialCents ?? 0) + (l.levyCents ?? 0), 0),
    movements: releases.map((r) => r.id),
    rules: { version: rules.version, source: rules.source },
    unconfirmed: [...new Set(lines.map((l) => l.year))].filter((y) => !confirmed.has(y)),
  };
}

const RETURN = `id, week_from AS "from", week_to AS "to", total_cents AS totalCents, reference, filed_on AS filedOn, filed_by AS filedBy, rules_snapshot AS rules,
  (SELECT COUNT(*) FROM ac4_movements a JOIN stock_movements r ON r.reverses_id = a.movement_id WHERE a.return_id = ac4_returns.id) AS takenBack`;

export async function readReturns(c: Context): Promise<Response> {
  const [open, { results: filed }] = await Promise.all([
    openWeeks(c),
    c.db.prepare(`SELECT ${RETURN} FROM ac4_returns WHERE org_id = ? AND status = 'filed' ORDER BY week_from DESC, created_at DESC LIMIT 520`).bind(c.org).all(),
  ]);
  return json({ open: open.map(({ movements: _, ...w }) => w), filed: filed.map(withRules) });
}

const withRules = (row: unknown) => {
  const r = row as { rules: string };
  return { ...r, rules: JSON.parse(r.rules) as unknown };
};

export async function readReturn(c: Context, returnId: string): Promise<Response> {
  const [head, lines] = await c.db.batch([
    c.db.prepare(`SELECT ${RETURN} FROM ac4_returns WHERE id = ? AND org_id = ?`).bind(returnId, c.org),
    c.db
      .prepare(
        'SELECT product, units, plato_c AS platoC, band, levy, litres, hl_plato AS hlPlato, excise_cents AS exciseCents, special_cents AS specialCents, levy_cents AS levyCents FROM ac4_lines WHERE return_id = ? AND org_id = ? ORDER BY position'
      )
      .bind(returnId, c.org),
  ]);
  if (!head.results.length) throw notFound();
  return json({ ...withRules(head.results[0]), lines: lines.results.map((l) => ({ ...(l as object), known: true })) });
}

// It was filed with customs: kept from here on exactly as it was.
export async function fileReturn(c: Context, body: Record<string, unknown>): Promise<Response> {
  const from = typeof body.from === 'string' ? body.from : '';
  const reference = text(body.reference, 'reference');
  if (!reference) throw refuse('reference_required');
  const filedOn = pastDay(body.filedOn, 'filedOn');
  // What the brewer saw and typed in at customs.
  const seen = whole(body.totalCents, 'totalCents', { max: 1_000_000_000 });
  const open = (await openWeeks(c)).find((w) => w.from === from);
  if (!open) throw refuse('return_changed', 409);
  if (!open.over) throw refuse('week_not_over', 409);
  if (open.lines.some((l) => !l.known)) throw refuse('needs_a_person', 409);
  if (open.unconfirmed.length) throw refuse('rate_not_confirmed', 409, { year: open.unconfirmed[0] });
  if (open.totalCents !== seen) throw refuse('return_changed', 409);
  const id = crypto.randomUUID();
  try {
    await c.db.batch([
      c.db
        .prepare("INSERT INTO ac4_returns (id, org_id, week_from, week_to, status, rules_version, rules_snapshot, total_cents, created_at) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)")
        .bind(id, c.org, open.from, open.to, open.rules.version, JSON.stringify({ ...open.rules, levy: rulesFor(open.from).levy, used: [...new Map(open.lines.map((l) => [l.year, { year: l.year, bracket: l.bracket, ...rulesFor(open.from).rates[l.bracket] }])).values()] }), open.totalCents, c.now),
      c.db
        .prepare(
          `INSERT INTO ac4_lines (return_id, position, org_id, product, units, plato_c, band, levy, litres, hl_plato, excise_cents, special_cents, levy_cents)
           SELECT ?1, key + 1, ?2, value->>'product', value->>'units', value->>'platoC', value->>'band', value->>'levy', value->>'litres', value->>'hlPlato', value->>'exciseCents', value->>'specialCents', value->>'levyCents' FROM json_each(?3)`
        )
        .bind(id, c.org, JSON.stringify(open.lines)),
      c.db.prepare('INSERT INTO ac4_movements (movement_id, return_id, org_id) SELECT value, ?1, ?2 FROM json_each(?3)').bind(id, c.org, JSON.stringify(open.movements)),
      c.db.prepare("UPDATE ac4_returns SET status = 'filed', reference = ?, filed_on = ?, filed_by = ? WHERE id = ?").bind(reference, filedOn, c.by, id),
    ]);
  } catch (err) {
    // Two people at once: the release is on the other one's return already.
    if (String(err).includes('ac4_movements.movement_id')) throw refuse('return_changed', 409);
    throw err;
  }
  return json({ id }, 201);
}

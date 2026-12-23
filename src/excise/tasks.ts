// What asks for attention, and by when. Worked out from the register each
// time: a task disappears by doing it, never by ticking it off.
import type { Context } from '../register/context';
import { json } from '../http';
import { today } from '../register/validate';
import { addDays, dayOf } from './days';
import { declarationDue } from './declarations';
import { confirmedRates } from './rate';
import { openWeeks } from './returns';

export interface Task {
  kind:
    | 'return' // the weekly excise return, by the Thursday after
    | 'declaration' // the brewing declaration, three days before mashing
    | 'declaration_send' // made, but not marked as handed in
    | 'brew_day'
    | 'material_short' // a planned brew's material, of which there is nothing
    | 'reading' // fermenting, and not measured for a while
    | 'wort_missing' // brewed, without the volume or degrees the papers need
    | 'best_before'
    | 'taken_back' // on a filed return, and taken back afterwards
    | 'rate' // this year's (or, from December, next year's) excise rate, not confirmed yet
    | 'details' // the brewery's own numbers, for the papers
    | 'backup'; // none made, or not for a month
  // Null: no day, but still to do.
  due: string | null;
  // What it is about, for the screen's own words.
  about: Record<string, string | number | null>;
  // Which page: the id of the brew or lot.
  target: string | null;
}

// Rules of thumb of our own, not of the law.
const READING_EVERY = 3;
const ORDER_AHEAD = 7;
const BEST_BEFORE_AHEAD = 60;
const BACKUP_EVERY = 30;
const FIRST_BACKUP_AFTER = 7;

export async function readTasks(c: Context): Promise<Response> {
  return json(await workOutTasks(c));
}

export async function workOutTasks(c: Context): Promise<{ today: string; tasks: Task[] }> {
  const now = today();
  const horizon = addDays(now, BEST_BEFORE_AHEAD);
  const [weeks, [brews, short, unsent, materials, beer, takenBack, org, backup], rates] = await Promise.all([
    openWeeks(c),
    c.db.batch([
      c.db
        .prepare(
          `SELECT b.id, b.number, b.status, e.name AS beer, b.mash_at AS mashAt, b.wort_ml AS wortMl, b.wort_plato_c AS wortPlatoC,
             (SELECT MAX(taken_at) FROM brew_readings x WHERE x.brew_id = b.id AND x.kind <> 'note') AS lastReading, EXISTS (SELECT 1 FROM declaration_brews d WHERE d.brew_id = b.id) AS declared
           FROM brews b JOIN recipe_versions v ON v.id = b.recipe_id JOIN beers e ON e.id = v.beer_id WHERE b.org_id = ? AND b.status <> 'cancelled' AND (b.status <> 'done' OR b.wort_ml IS NULL OR b.wort_plato_c IS NULL)`
        )
        .bind(c.org),
      c.db
        .prepare(
          `SELECT t.id, t.name, MIN(b.mash_at) AS mashAt, MIN(b.number) AS number FROM brews b JOIN recipe_lines l ON l.recipe_id = b.recipe_id JOIN materials t ON t.id = l.material_id
           WHERE b.org_id = ? AND b.status = 'planned' AND NOT EXISTS (SELECT 1 FROM material_lots x JOIN stock_movements m ON m.material_lot_id = x.id WHERE x.material_id = t.id GROUP BY x.id HAVING SUM(m.quantity) > 0) GROUP BY t.id`
        )
        .bind(c.org),
      c.db.prepare('SELECT d.number, MIN(b.mash_at) AS mashAt FROM declarations d JOIN declaration_brews x ON x.declaration_id = d.id JOIN brews b ON b.id = x.brew_id WHERE d.org_id = ? AND d.filed_on IS NULL GROUP BY d.id').bind(c.org),
      c.db
        .prepare(
          `SELECT l.id, t.name, l.supplier_lot AS lotNo, l.best_before AS bestBefore FROM material_lots l JOIN materials t ON t.id = l.material_id JOIN stock_movements m ON m.material_lot_id = l.id
           WHERE l.org_id = ? AND l.best_before <= ? GROUP BY l.id HAVING SUM(m.quantity) > 0`
        )
        .bind(c.org, horizon),
      c.db
        .prepare('SELECT f.id, e.name, f.lot_no AS lotNo, f.best_before AS bestBefore FROM finished_lots f JOIN beers e ON e.id = f.beer_id JOIN stock_movements m ON m.finished_lot_id = f.id WHERE f.org_id = ? AND f.best_before <= ? GROUP BY f.id HAVING SUM(m.quantity) > 0')
        .bind(c.org, horizon),
      c.db
        .prepare('SELECT DISTINCT a.id, a.week_from AS "from", a.week_to AS "to", a.reference FROM ac4_returns a JOIN ac4_movements x ON x.return_id = a.id JOIN stock_movements r ON r.reverses_id = x.movement_id WHERE a.org_id = ?')
        .bind(c.org),
      c.db.prepare('SELECT address, warehousekeeper_no, warehouse_no FROM organizations WHERE id = ?').bind(c.org),
      c.db.prepare('SELECT practising, last_backup_at AS last, (SELECT recorded_at FROM stock_movements WHERE org_id = ?1 ORDER BY seq LIMIT 1) AS first FROM organizations WHERE id = ?1').bind(c.org),
    ]),
    confirmedRates(c),
  ]);

  const tasks: Task[] = [];
  const add = (kind: Task['kind'], due: string | null, about: Task['about'], target: string | null = null) => tasks.push({ kind, due, about, target });

  for (const w of weeks) add('return', w.due, { from: w.from, to: w.to, totalCents: w.totalCents, over: Number(w.over) });
  for (const b of brews.results as { id: string; number: number; status: string; beer: string; mashAt: string; wortMl: number | null; wortPlatoC: number | null; lastReading: string | null; declared: number }[]) {
    const about = { number: b.number, beer: b.beer };
    if (b.status === 'planned') {
      if (!b.declared) add('declaration', declarationDue(b.mashAt), about, b.id);
      add('brew_day', dayOf(b.mashAt), about, b.id);
      continue;
    }
    if (b.wortMl === null || b.wortPlatoC === null) add('wort_missing', addDays(dayOf(b.mashAt), 1), about, b.id);
    if (b.status === 'fermenting') add('reading', addDays(dayOf(b.lastReading ?? b.mashAt), READING_EVERY), about, b.id);
  }
  for (const s of short.results as { name: string; mashAt: string; number: number }[]) add('material_short', addDays(dayOf(s.mashAt), -ORDER_AHEAD), { name: s.name, number: s.number });
  for (const d of unsent.results as { number: number; mashAt: string }[]) add('declaration_send', declarationDue(d.mashAt), { number: d.number });
  for (const l of materials.results as { id: string; name: string; lotNo: string | null; bestBefore: string }[]) add('best_before', l.bestBefore, { name: l.name, lotNo: l.lotNo, side: 'material' }, l.id);
  for (const l of beer.results as { id: string; name: string; lotNo: string; bestBefore: string }[]) add('best_before', l.bestBefore, { name: l.name, lotNo: l.lotNo, side: 'finished' }, l.id);
  // Only once there is beer to pay on.
  const year = Number(now.slice(0, 4));
  if (weeks.length || rates.size) {
    if (!rates.has(year)) add('rate', null, { year });
    if (now.slice(5, 7) === '12' && !rates.has(year + 1)) add('rate', `${year + 1}-01-01`, { year: year + 1 });
  }
  for (const r of takenBack.results as { id: string; from: string; to: string; reference: string }[]) add('taken_back', null, { from: r.from, to: r.to, reference: r.reference }, r.id);
  const own = org.results[0] as Record<string, string | null>;
  if (Object.values(own).some((v) => !v)) add('details', null, {});

  const { last, first, practising } = backup.results[0] as { last: string | null; first: string | null; practising: number };
  const backupDue = last ? addDays(dayOf(last), BACKUP_EVERY) : first && addDays(dayOf(first), FIRST_BACKUP_AFTER);
  if (!practising && first && backupDue && backupDue <= now) add('backup', backupDue, {});

  // By day; without one, first: nobody else will remind them.
  tasks.sort((a, b) => (a.due ?? '').localeCompare(b.due ?? ''));
  return { today: now, tasks };
}

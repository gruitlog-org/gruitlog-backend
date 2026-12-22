import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { addDays, mondayOf } from '../src/excise/days';
import { amounts, platoBand, rulesFor } from '../src/excise/rules';
import { bottle, deliver, planBrew, rid, seedBrewery, TODAY, type Brewery } from './register-helpers';

const LAST_WEEK = addDays(mondayOf(TODAY), -7);
const rules = rulesFor('2026-01-01');

describe('the calculation', () => {
  it('the official example, to the cent (brochure 2023, 2.5)', () => {
    expect(amounts({ units: 8394, unitMl: 250, platoC: 940, abvC: 400, levy: 'single_use' }, rules, 'normal')).toEqual({ litres: 2098, band: 10, hlPlato: 209, exciseCents: 16580, specialCents: 25310, levyCents: 20686 });
  });
  it('every category of annex 2, both limits', () => {
    for (let band = 2; band <= 28; band += 2) {
      expect(platoBand((band - 1) * 100 + 1)).toBe(band);
      expect(platoBand((band + 1) * 100)).toBe(band);
    }
    expect(platoBand(2901)).toBe(30);
  });
  it('what is not in the table is not guessed', () => {
    expect(platoBand(100)).toBeNull();
    expect(amounts({ units: 1, unitMl: 330, platoC: 500, abvC: 50, levy: 'none' }, rules, 'normal')).toBeNull();
  });
  it('the reduced rates of the official table, per hl degree Plato', () => {
    const together = Object.fromEntries(Object.entries(rules.rates).map(([bracket, r]) => [bracket, r.excise + r.special]));
    expect(together).toEqual({ '12500': 17428, '25000': 18010, '50000': 18590, '75000': 19172, '200000': 19754, normal: 20043 });
    // The official example, had it been a small brewery's: 209 x 0.3966 and 209 x 1.3462; the same levy.
    expect(amounts({ units: 8394, unitMl: 250, platoC: 940, abvC: 400, levy: 'single_use' }, rules, '12500')).toMatchObject({ hlPlato: 209, exciseCents: 8289, specialCents: 28136, levyCents: 20686 });
  });
});

// A lot, packaged and partly released on that day.
async function released(b: Brewery, on: string, units: number, lotNo = `L-${on}`, over: object = {}): Promise<string> {
  const brewId = await planBrew(b);
  await b.make('lots', { requestId: rid(), on, lotNo, formatId: b.bottle, units: units + 100, platoC: 1420, abvC: 650, brews: [{ brewId }], ...over });
  const lot = (await b.call('GET', 'lots?all=1')).body.find((l: { lotNo: string }) => l.lotNo === lotNo).id;
  await b.make(`lots/${lot}/outgoing`, { requestId: rid(), on, way: 'stock', units });
  return lot;
}
const YEAR = Number(TODAY.slice(0, 4));
const confirm = (b: Brewery, bracket: string, over: object = {}, user = b.admin) => b.call('POST', 'excise/rate', { year: YEAR, bracket, conditions: true, ...over }, user);
// Also last year's: in January, last week may be in it.
async function confirmed(bracket = 'normal'): Promise<Brewery> {
  const b = await seedBrewery();
  for (const year of [YEAR - 1, YEAR]) expect((await confirm(b, bracket, { year })).status).toBe(201);
  return b;
}
const returns = async (b: Brewery) => (await b.call('GET', 'excise/returns')).body;
const file = (b: Brewery, week: { from: string; totalCents: number }, over: object = {}, user = b.admin) => b.call('POST', 'excise/returns', { from: week.from, totalCents: week.totalCents, reference: '26BE-1', filedOn: TODAY, ...over }, user);

describe('the weekly return', () => {
  it('adds up a week per product, due the Thursday after', async () => {
    const b = await confirmed();
    await released(b, LAST_WEEK, 1000, 'A');
    await released(b, addDays(LAST_WEEK, 6), 2000, 'B');
    const { open } = await returns(b);
    // 3000 x 33 cl = 990 l, category 14, 138 hl degrees.
    expect(open).toMatchObject([{ from: LAST_WEEK, to: addDays(LAST_WEEK, 6), due: addDays(LAST_WEEK, 10), over: true, lines: [{ product: 'Blond, Fles 33 cl', units: 3000, litres: 990, band: 14, hlPlato: 138 }] }]);
    const [l] = open[0].lines;
    expect(open[0].totalCents).toBe(l.exciseCents + l.specialCents + l.levyCents);
    expect(open[0].totalCents).toBe(10948 + 16712 + 9761);
  });

  it('filed once: kept as it was, and off the list', async () => {
    const b = await confirmed();
    await released(b, LAST_WEEK, 1000);
    const [week] = (await returns(b)).open;
    expect((await file(b, week, { reference: ' ' })).body.code).toBe('reference_required');
    expect((await file(b, week, { totalCents: week.totalCents + 1 })).body.code).toBe('return_changed');
    expect((await file(b, week, {}, b.brewer)).status).toBe(403);
    const answers = await Promise.all([file(b, week), file(b, week)]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    const { open, filed } = await returns(b);
    expect(open).toEqual([]);
    expect(filed).toMatchObject([{ from: LAST_WEEK, reference: '26BE-1', totalCents: week.totalCents, filedBy: 'Admin', takenBack: 0 }]);
    // Not even a new name for the beer changes it.
    await b.call('PATCH', `recipes/${b.beer}`, { name: 'Anders' });
    expect((await b.call('GET', `excise/returns/${filed[0].id}`)).body.lines).toMatchObject([{ product: 'Blond, Fles 33 cl', units: 1000 }]);
    for (const sql of ['UPDATE ac4_returns SET total_cents = 1 WHERE org_id = ?', 'UPDATE ac4_lines SET litres = 1 WHERE org_id = ?', 'DELETE FROM ac4_movements WHERE org_id = ?', 'DELETE FROM ac4_returns WHERE org_id = ?'])
      await expect(env.DB.prepare(sql).bind(b.id).run(), sql).rejects.toThrow('return_filed');
  });

  it('a week that is not over can not be filed; what is recorded late makes another return', async () => {
    const b = await confirmed();
    await released(b, TODAY, 10, 'NOW');
    const [current] = (await returns(b)).open;
    expect(current.over).toBe(false);
    expect((await file(b, current)).body.code).toBe('week_not_over');
    await released(b, LAST_WEEK, 100, 'OLD');
    expect((await file(b, (await returns(b)).open[0])).status).toBe(201);
    await released(b, LAST_WEEK, 50, 'LATE');
    expect((await returns(b)).open[0]).toMatchObject({ from: LAST_WEEK, lines: [{ units: 50 }] });
  });

  it('taken back before filing does not count; after filing it is something to settle', async () => {
    const b = await confirmed();
    const [early, late] = [await released(b, LAST_WEEK, 100, 'E'), await released(b, LAST_WEEK, 200, 'L')];
    const takeBack = async (lot: string) => {
      const m = (await b.call('GET', `lots/${lot}`)).body.movements.find((x: { kind: string }) => x.kind === 'release');
      await b.make(`movements/${m.id}/reverse`, { requestId: rid(), reason: 'Vergist' });
    };
    await takeBack(early);
    const [week] = (await returns(b)).open;
    expect(week.lines).toMatchObject([{ units: 200 }]);
    await file(b, week);
    await takeBack(late);
    const { open, filed } = await returns(b);
    expect(open).toEqual([]);
    expect(filed[0]).toMatchObject({ totalCents: week.totalCents, takenBack: 1 });
    expect((await b.call('GET', 'tasks')).body.tasks).toContainEqual(expect.objectContaining({ kind: 'taken_back', due: null, target: filed[0].id }));
  });

  it('what is not taxed as beer stops the return', async () => {
    const b = await confirmed();
    await released(b, LAST_WEEK, 100, 'ZERO', { abvC: 40 });
    const [week] = (await returns(b)).open;
    expect(week.lines).toMatchObject([{ known: false }]);
    expect((await file(b, week)).body.code).toBe('needs_a_person');
  });
});

describe('the rate of the year', () => {
  it('normal until an admin confirms one; then every open week follows', async () => {
    const b = await seedBrewery();
    await released(b, LAST_WEEK, 3000);
    const [before] = (await returns(b)).open;
    const year = Number(LAST_WEEK.slice(0, 4));
    expect(before).toMatchObject({ unconfirmed: [year], lines: [{ bracket: 'normal' }] });
    expect(await file(b, before)).toMatchObject({ status: 409, body: { code: 'rate_not_confirmed', params: { year } } });
    expect((await confirm(b, '12500', { year }, b.brewer)).status).toBe(403);
    expect((await confirm(b, '12500', { year, conditions: false })).body.code).toBe('conditions_required');
    expect((await confirm(b, 'free', { year })).status).toBe(400);
    expect((await confirm(b, '12500', { year: YEAR + 2 })).status).toBe(400);
    expect((await confirm(b, '12500', { year })).status).toBe(201);
    const [after] = (await returns(b)).open;
    // 138 hl degrees: 54.73 + 185.78, and the levy as it was.
    expect(after).toMatchObject({ unconfirmed: [], totalCents: 5473 + 18578 + 9761, lines: [{ bracket: '12500', exciseCents: 5473, specialCents: 18578 }] });
    expect((await file(b, before)).body.code).toBe('return_changed');
    expect((await file(b, after)).status).toBe(201);
    // Confirming something else afterwards does not touch what is filed.
    await confirm(b, 'normal', { year });
    expect((await returns(b)).filed[0]).toMatchObject({ totalCents: after.totalCents, rules: { version: 'be-2015-11-01', used: [{ year, bracket: '12500', excise: 3966, special: 13462 }] } });
  });

  it('shows what was packaged, and asks for the year', async () => {
    const b = await seedBrewery();
    expect((await b.call('GET', 'tasks')).body.tasks.map((t: { kind: string }) => t.kind)).not.toContain('rate');
    await released(b, TODAY, 900);
    expect((await b.call('GET', 'tasks')).body.tasks).toContainEqual(expect.objectContaining({ kind: 'rate', due: null, about: { year: YEAR } }));
    await confirm(b, '12500');
    const { years } = (await b.call('GET', 'excise/rate')).body;
    expect(years[1]).toMatchObject({ year: YEAR, bracket: '12500', confirmedBy: 'Admin', packagedMl: 1000 * 330 });
    expect(years[2]).toMatchObject({ year: YEAR + 1, bracket: null });
    expect((await b.call('GET', 'tasks')).body.tasks).not.toContainEqual(expect.objectContaining({ kind: 'rate', due: null }));
  });
});

describe('the brewing declaration', () => {
  it('numbered, a brew on it once, kept as made', async () => {
    const b = await seedBrewery();
    const [one, two] = [await planBrew(b), await planBrew(b)];
    const made = await b.make('declarations', { brews: [{ id: one }, { id: two }] });
    expect((await b.call('POST', 'declarations', { brews: [{ id: one }] })).body.code).toBe('brew_declared');
    const read = async () => (await b.call('GET', 'declarations')).body;
    expect(await read()).toMatchObject({ open: [], made: [{ number: 1, filedOn: null, changed: false, brewery: { name: 'Test brewery' }, brews: [{ number: 1, beer: 'Blond' }, { number: 2 }] }] });
    expect((await b.call('PATCH', `declarations/${made.id}`, { filedOn: TODAY })).status).toBe(200);
    expect((await b.call('PATCH', `declarations/${made.id}`, { filedOn: TODAY })).body.code).toBe('already_filed');
    await b.call('PATCH', `brews/${two}`, { mashAt: '2030-01-01T07:00:00Z' });
    expect((await read()).made[0]).toMatchObject({ changed: true, filedOn: TODAY });
    expect((await b.call('PATCH', 'declarations/nope', { filedOn: TODAY })).status).toBe(404);
  });
});

describe('the stock cards', () => {
  it('opening, every movement with its paper, and what is left', async () => {
    const b = await seedBrewery();
    const malt = await deliver(b, b.malt, 'M', 100000);
    const brew = await planBrew(b);
    await b.make(`brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: malt, quantity: 24000 }] });
    const card = async (side: string, from: string) => (await b.call('GET', `registers/${side}?from=${from}&to=${addDays(TODAY, 1)}`)).body.cards;
    expect(await card('materials', TODAY)).toMatchObject([{ title: 'Pilsmout', kind: 'malt', opening: 0, rows: [{ seq: 1, quantity: 100000, lotNo: 'M', partner: 'Mouterij Dingemans', stock: 100000 }, { seq: 2, quantity: -24000, brewNo: 1, stock: 76000 }] }]);
    expect(await card('materials', addDays(TODAY, 1))).toMatchObject([{ opening: 76000, rows: [] }]);
    const lot = await bottle(b, 'L1', [{ brewId: brew }], 100);
    await b.make(`lots/${lot}/outgoing`, { requestId: rid(), on: TODAY, way: 'customer', units: 24, partnerId: b.cafe, documentNo: 'LB-1' });
    // Only what is under suspension: the sale itself is not on it.
    expect(await card('finished', TODAY)).toMatchObject([{ title: 'Blond, Fles 33 cl', unitMl: 330, rows: [{ kind: 'packaging', fromBrews: '1', stock: 100 }, { kind: 'release', documentNo: 'LB-1', stock: 76 }] }]);
    expect((await b.call('GET', 'registers/materials?from=x&to=y')).status).toBe(400);
  });
});

describe('what waits', () => {
  it('each task with its day, and gone once it is done', async () => {
    const b = await seedBrewery();
    const tasks = async () => (await b.call('GET', 'tasks')).body.tasks as { kind: string; due: string | null; about: Record<string, unknown> }[];
    const kinds = async () => (await tasks()).map((t) => t.kind);
    expect(await kinds()).toEqual(['details']);

    const inTen = addDays(TODAY, 10);
    const { id: brew } = await b.make('brews', { recipeId: b.recipe, mashAt: `${inTen}T07:00:00Z` });
    expect((await tasks()).filter((t) => t.kind !== 'details')).toMatchObject([
      { kind: 'material_short', due: addDays(inTen, -7), about: { name: 'Pilsmout', number: 1 } },
      { kind: 'declaration', due: addDays(inTen, -3), about: { number: 1, beer: 'Blond' } },
      { kind: 'brew_day', due: inTen },
    ]);
    const malt = await deliver(b, b.malt, 'M', 100000);
    const { id } = await b.make('declarations', { brews: [{ id: brew }] });
    expect(await kinds()).toEqual(['details', 'declaration_send', 'brew_day']);
    await b.call('PATCH', `declarations/${id}`, { filedOn: TODAY });
    expect(await kinds()).toEqual(['details', 'brew_day']);

    await b.make(`brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: malt, quantity: 24000 }] });
    await b.call('PATCH', `brews/${brew}`, { status: 'fermenting', mashAt: `${addDays(TODAY, -5)}T07:00:00Z` });
    expect(await tasks()).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'wort_missing', due: addDays(TODAY, -4) }), expect.objectContaining({ kind: 'reading', due: addDays(TODAY, -2) })]));
    await b.make(`brews/${brew}/readings`, { requestId: rid(), kind: 'plato', value: 500 });
    await b.call('PATCH', `brews/${brew}`, { wortMl: 1000000, wortPlatoC: 1460 });
    expect(await tasks()).toEqual([expect.objectContaining({ kind: 'details' }), expect.objectContaining({ kind: 'reading', due: addDays(TODAY, 3) })]);
  });

  it('the return, with its deadline', async () => {
    const b = await seedBrewery();
    await released(b, LAST_WEEK, 1000);
    expect((await b.call('GET', 'tasks')).body.tasks).toContainEqual(expect.objectContaining({ kind: 'return', due: addDays(LAST_WEEK, 10), about: expect.objectContaining({ from: LAST_WEEK, over: 1 }) }));
  });
});

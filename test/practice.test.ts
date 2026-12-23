// Practising: everything can be wiped, until the brewery starts for real.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { TABLES } from '../src/backup/tables';
import { addDays, mondayOf } from '../src/excise/days';
import { api, makeUser } from './helpers';
import { bottle, deliver, planBrew, rid, seedBrewery, TODAY, type Brewery } from './register-helpers';

const practise = (id: string) => env.DB.batch([
  // Only the test can: the seeded breweries are real ones.
  env.DB.prepare('DROP TRIGGER organizations_no_late_practice'),
  env.DB.prepare('UPDATE organizations SET practising = 1 WHERE id = ?').bind(id),
  env.DB.prepare("CREATE TRIGGER organizations_no_late_practice BEFORE UPDATE OF practising ON organizations WHEN NOT OLD.practising AND NEW.practising BEGIN SELECT RAISE(ABORT, 'started_for_real'); END"),
]);
const LAST_WEEK = addDays(mondayOf(TODAY), -7);
const rows = async (org: string, tables = TABLES.map((t) => t.name)) => {
  const counts = await env.DB.prepare(`SELECT ${tables.map((t) => `(SELECT COUNT(*) FROM ${t} WHERE org_id = ?1) AS ${t}`).join(', ')}`).bind(org).first<Record<string, number>>();
  return Object.fromEntries(Object.entries(counts!).filter(([, n]) => n));
};

// Beer released last week and filed, a declaration filed, something taken back.
async function practising(): Promise<Brewery & { returnId: string; declarationId: string }> {
  const b = await seedBrewery();
  await practise(b.id);
  const bag = await deliver(b, b.malt, 'L1', 500_000);
  await b.make(`material-lots/${bag}/adjust`, { requestId: rid(), on: TODAY, kind: 'loss', quantity: 1000, reason: 'gemorst' });
  const loss = (await b.call('GET', `material-lots/${bag}`)).body.movements.find((m: { kind: string }) => m.kind === 'loss');
  await b.make(`movements/${loss.id}/reverse`, { requestId: rid(), reason: 'fout' });
  const brew = await planBrew(b);
  const lot = await bottle(b, 'P1', [{ brewId: brew, volumeMl: 330_000 }], 1000);
  await env.DB.batch([
    env.DB.prepare('DROP TRIGGER movements_no_update'),
    env.DB.prepare("UPDATE stock_movements SET occurred_on = ? WHERE org_id = ? AND kind = 'packaging'").bind(LAST_WEEK, b.id),
    env.DB.prepare("CREATE TRIGGER movements_no_update BEFORE UPDATE ON stock_movements BEGIN SELECT RAISE(ABORT, 'ledger_append_only'); END"),
  ]);
  await b.make(`lots/${lot}/outgoing`, { requestId: rid(), on: LAST_WEEK, way: 'customer', units: 100, partnerId: b.cafe, documentNo: 'LB-1' });
  for (const year of new Set([LAST_WEEK, addDays(LAST_WEEK, 6)].map((d) => Number(d.slice(0, 4))))) expect((await b.call('POST', 'excise/rate', { year, bracket: '12500', conditions: true }, b.admin)).status).toBeLessThan(300);
  const { open } = (await b.call('GET', 'excise/returns')).body;
  const filed = await b.call('POST', 'excise/returns', { from: open[0].from, totalCents: open[0].totalCents, reference: 'X-1', filedOn: TODAY }, b.admin);
  expect(filed, JSON.stringify(filed.body)).toMatchObject({ status: 201 });
  const declarationId = (await b.make('declarations', { brews: [{ id: brew }] })).id;
  await b.call('PATCH', `declarations/${declarationId}`, { filedOn: TODAY });
  return { ...b, returnId: filed.body.id, declarationId };
}
const post = (b: Brewery, action: string, body: unknown, user = b.admin) => api('POST', `/organizations/${b.id}/practice/${action}`, user, body);

describe('a new brewery', () => {
  it('practises, and says so', async () => {
    const boss = makeUser('Baas');
    const made = await api('POST', '/organizations', boss, { name: 'Nieuw' }, { ORG_CREATION: 'admins' });
    expect(made).toMatchObject({ status: 201, body: { practising: true, startedOn: null } });
    expect((await api('GET', '/organizations/memberships', boss)).body.memberships).toMatchObject([{ practising: true }]);
  });
});

describe('starting over', () => {
  it('wipes what was recorded and keeps the lists, or wipes everything', async () => {
    const b = await practising();
    const before = await rows(b.id);
    for (const t of ['stock_movements', 'ac4_returns', 'ac4_lines', 'declarations', 'brews', 'finished_lots']) expect(before[t], t).toBeGreaterThan(0);
    expect((await post(b, 'reset', { keep: 'lists' })).status).toBe(200);
    expect(await rows(b.id)).toEqual(Object.fromEntries(Object.entries(before).filter(([t]) => ['partners', 'materials', 'beers', 'formats', 'recipe_versions', 'recipe_lines', 'yearly_rates'].includes(t))));
    // And it works on, from brew 1.
    await deliver(b, b.malt, 'L2', 1000);
    await planBrew(b);
    expect((await b.call('GET', 'brews')).body[0].number).toBe(1);
    expect((await post(b, 'reset', { keep: 'nothing' })).status).toBe(200);
    expect(await rows(b.id)).toEqual({});
  });

  it('touches no other brewery', async () => {
    const [a, other] = [await practising(), await practising()];
    const before = await rows(other.id);
    await post(a, 'reset', { keep: 'nothing' });
    expect(await rows(other.id)).toEqual(before);
  });
});

describe('starting for real', () => {
  it('with an empty register and the brewery’s own numbering', async () => {
    const b = await practising();
    expect((await post(b, 'start', { keep: 'lists', brewNumber: 88 })).status).toBe(200);
    expect(await rows(b.id, ['stock_movements', 'brews', 'ac4_returns', 'declarations'])).toEqual({});
    expect((await api('GET', `/organizations/${b.id}`, b.admin)).body).toMatchObject({ practising: false, startedOn: TODAY });
    await planBrew(b);
    await planBrew(b);
    expect((await b.call('GET', 'brews')).body.map((x: { number: number }) => x.number)).toEqual([89, 88]);
  });

  it('with what is there: only what was filed for practice goes', async () => {
    const b = await practising();
    const before = await rows(b.id);
    expect((await post(b, 'start', { keep: 'all' })).status).toBe(200);
    const { ac4_returns, ac4_lines, ac4_movements, declarations, declaration_brews, ...register } = before;
    expect([ac4_returns, ac4_lines, ac4_movements, declarations, declaration_brews]).toEqual([1, 1, 1, 1, 1]);
    expect(await rows(b.id)).toEqual(register);
    expect((await b.call('GET', 'excise/returns')).body.open.length).toBe(1);
  });

  it('a return that really was filed stays, and only that', async () => {
    const b = await practising();
    expect((await post(b, 'start', { keep: 'all', filed: 'x' })).status).toBe(404);
    expect((await post(b, 'start', { keep: 'all', filed: b.returnId })).status).toBe(200);
    expect(await rows(b.id, ['ac4_returns', 'ac4_lines', 'ac4_movements', 'declarations', 'declaration_brews'])).toEqual({ ac4_returns: 1, ac4_lines: 1, ac4_movements: 1 });
  });

  it('is for good: no wiping, no way back, not even past the API', async () => {
    const b = await practising();
    await post(b, 'start', { keep: 'all' });
    const before = await rows(b.id);
    for (const [action, body] of [['reset', { keep: 'nothing' }], ['reset', { keep: 'lists' }], ['start', { keep: 'lists' }]] as const) expect(await post(b, action, body)).toMatchObject({ status: 409, body: { code: 'started_for_real' } });
    expect(await rows(b.id)).toEqual(before);
    await expect(env.DB.prepare('UPDATE organizations SET practising = 1 WHERE id = ?').bind(b.id).run()).rejects.toThrow(/started_for_real/);
    await expect(env.DB.prepare('DELETE FROM stock_movements WHERE org_id = ?').bind(b.id).run()).rejects.toThrow(/ledger_append_only/);
  });
});

describe('who, and what else', () => {
  it('admins only', async () => {
    const b = await seedBrewery();
    await practise(b.id);
    for (const user of [b.brewer, b.viewer]) for (const action of ['reset', 'start']) expect((await post(b, action, { keep: 'lists', number: 1 }, user)).status).toBe(403);
    expect((await post(b, 'reset', {})).status).toBe(400);
    expect((await post(b, 'start', { keep: 'lists', brewNumber: 0 })).status).toBe(400);
  });

  it('a backup of a practice stays one, and never lands in a real register', async () => {
    const b = await seedBrewery();
    const finish = (practising: boolean) => api('POST', `/organizations/${b.id}/restore/finish`, b.admin, { brewery: { name: 'Terug', practising, firstBrewNo: 7 }, counts: {} });
    await env.DB.batch(['recipe_lines', 'recipe_versions', 'beers', 'formats', 'materials', 'partners'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE org_id = ?`).bind(b.id)));
    expect(await finish(true)).toMatchObject({ status: 409, body: { code: 'restore_practice' } });
    await practise(b.id);
    expect((await finish(true)).status).toBe(200);
    expect((await api('GET', `/organizations/${b.id}`, b.admin)).body.practising).toBe(true);
    expect((await finish(false)).status).toBe(200);
    expect((await api('GET', `/organizations/${b.id}`, b.admin)).body.practising).toBe(false);
    expect((await api('GET', `/organizations/${b.id}/backup`, b.admin)).body.firstBrewNo).toBe(7);
  });
});

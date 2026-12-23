// A copy of a real brewery to practise in: all of it, apart from it, and gone again.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { TABLES } from '../src/backup/tables';
import { api, makeUser } from './helpers';
import { bottle, deliver, planBrew, rid, seedBrewery, TODAY, type Brewery } from './register-helpers';

const copy = (b: Brewery, method: string, body?: unknown, user = b.admin) => api(method, `/organizations/${b.id}/practice/copy`, user, body);
const counts = async (org: string) => (await env.DB.prepare(`SELECT ${TABLES.map((t) => `(SELECT COUNT(*) FROM ${t.name} WHERE org_id = ?1) AS ${t.name}`).join(', ')}`).bind(org).first<Record<string, number>>())!;

async function busy() {
  const b = await seedBrewery();
  const malt = await deliver(b, b.malt, 'M1', 90_000);
  const brew = await planBrew(b);
  const tank = (await b.make('vessels', { number: 'G1', kind: 'fermenter', capacityMl: 1_000_000 })).id;
  await b.call('PUT', `brews/${brew}/vessels`, { vessels: [{ id: tank, purpose: 'fermentation' }] });
  await b.make(`brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: malt, quantity: 24_000 }] });
  const lot = await bottle(b, 'P1', [{ brewId: brew }], 1000);
  await b.make(`lots/${lot}/outgoing`, { requestId: rid(), on: TODAY, way: 'customer', units: 100, partnerId: b.cafe });
  const sale = (await b.call('GET', `lots/${lot}`)).body.movements.find((m: { kind: string }) => m.kind === 'sale');
  await b.make(`movements/${sale.id}/reverse`, { requestId: rid(), reason: 'fout' });
  await b.make('declarations', { brews: [{ id: brew }] });
  return b;
}

describe('a copy to practise in', () => {
  it('holds everything, with ids of its own, and touches the real one nowhere', async () => {
    const b = await busy();
    const before = await counts(b.id);
    const made = await copy(b, 'POST', { keep: 'all' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.id as string;
    expect(await counts(id)).toEqual(before);
    for (const t of TABLES)
      for (const [column, other] of Object.entries(t.refs)) {
        const strays = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t.name} x WHERE x.org_id = ? AND x.${column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${other} y WHERE y.id = x.${column} AND y.org_id = x.org_id)`).bind(id).first<{ n: number }>();
        expect(strays!.n, `${t.name}.${column}`).toBe(0);
      }
    expect((await api('GET', `/organizations/${id}`, b.admin)).body).toMatchObject({ name: expect.stringMatching(/ \(oefening\)$/), practising: true, copyOf: b.id });
    // It works on by itself.
    const own = { ...b, id, call: (method: string, path: string, body?: unknown) => api(method, `/organizations/${id}/${path}`, b.admin, body) };
    const [lot] = (await own.call('GET', 'lots')).body;
    expect((await own.call('POST', `lots/${lot.id}/adjust`, { requestId: rid(), on: TODAY, kind: 'loss', quantity: 5, duty: 'suspended', reason: 'proef' })).status).toBe(201);
    expect((await own.call('GET', `trace/finished/${lot.id}`)).body.materials).toHaveLength(1);
    expect((await api('POST', `/organizations/${id}/practice/reset`, b.admin, { keep: 'nothing' })).status).toBe(200);
    expect(await counts(b.id)).toEqual(before);
    expect((await copy(b, 'GET')).body.id).toBe(id);
    expect((await copy(b, 'DELETE')).status).toBe(200);
    expect((await copy(b, 'GET')).body).toEqual({ id: null });
    expect((await api('GET', `/organizations/${id}`, b.admin)).status).toBe(403);
    expect(await counts(b.id)).toEqual(before);
  });

  it('or only the lists; it counts on from the last brew', async () => {
    const b = await busy();
    const { id } = (await copy(b, 'POST', { keep: 'lists' })).body;
    expect(await counts(id)).toMatchObject({ materials: 2, recipe_lines: 1, vessels: 1, brews: 0, stock_movements: 0 });
    const recipeId = (await api('GET', `/organizations/${id}/recipes`, b.admin)).body[0].recipe.id;
    expect((await api('POST', `/organizations/${id}/brews`, b.admin, { recipeId, mashAt: `${TODAY}T07:00:00Z` })).body.number).toBe(2);
  });

  it('never becomes a real one, and there is one at a time, of a real one', async () => {
    const b = await seedBrewery();
    const { id } = (await copy(b, 'POST', { keep: 'lists' })).body;
    expect((await api('POST', `/organizations/${id}/practice/start`, b.admin, { keep: 'all' })).body.code).toBe('copy_stays');
    await expect(env.DB.prepare('UPDATE organizations SET practising = 0 WHERE id = ?').bind(id).run()).rejects.toThrow(/copy_stays/);
    expect((await api('POST', `/organizations/${id}/practice/reset`, b.admin, { keep: 'nothing' })).status).toBe(200);
    // A real brewery's backup in it is a practice too.
    expect((await api('POST', `/organizations/${id}/restore/finish`, b.admin, { brewery: { name: 'Echt', practising: false }, counts: {} })).status).toBe(200);
    expect((await api('GET', `/organizations/${id}`, b.admin)).body.practising).toBe(true);
    expect((await copy(b, 'POST', { keep: 'lists' })).body.code).toBe('copy_exists');
    expect((await api('POST', `/organizations/${id}/practice/copy`, b.admin, { keep: 'lists' })).body.code).toBe('copy_only_real');
    expect((await api('GET', `/organizations/${id}/push`, b.admin)).body.publicKey).toBeNull();
  });

  it('for the brewery’s admins', async () => {
    const b = await seedBrewery();
    for (const user of [b.brewer, b.viewer]) for (const method of ['GET', 'POST', 'DELETE']) expect((await copy(b, method, method === 'POST' ? { keep: 'lists' } : undefined, user)).status).toBe(403);
    const { id } = (await copy(b, 'POST', { keep: 'lists' })).body;
    expect((await api('GET', `/organizations/${id}`, b.brewer)).status).toBe(403);
    expect((await api('GET', '/organizations/memberships', b.admin)).body.memberships).toMatchObject([{ id: b.id, copyOf: null }, { id, copyOf: b.id, role: 'admin', practising: true }]);
    expect((await copy(await seedBrewery(), 'DELETE', undefined, makeUser('X'))).status).toBe(403);
  });
});

describe('the vessels of a brew', () => {
  it('several for one purpose, replaced as a whole, and only one’s own', async () => {
    const [b, other] = [await seedBrewery(), await seedBrewery()];
    const vessel = async (x: Brewery, number: string) => (await x.make('vessels', { number, kind: 'fermenter', capacityMl: 1000 })).id as string;
    const [one, two, strange] = [await vessel(b, 'G1'), await vessel(b, 'G2'), await vessel(other, 'G1')];
    const brew = await planBrew(b);
    const put = (vessels: unknown, user = b.brewer) => b.call('PUT', `brews/${brew}/vessels`, { vessels }, user);
    expect((await put([{ id: one, purpose: 'fermentation' }, { id: two, purpose: 'fermentation' }, { id: one, purpose: 'mash' }])).status).toBe(200);
    expect((await b.call('GET', `brews/${brew}`)).body.vessels).toHaveLength(3);
    expect((await put([{ id: strange, purpose: 'mash' }])).status).toBe(404);
    expect((await put([{ id: one, purpose: 'soup' }])).status).toBe(400);
    expect((await put([], b.viewer)).status).toBe(403);
    expect((await put([{ id: two, purpose: 'conditioning' }])).status).toBe(200);
    expect((await b.call('GET', `brews/${brew}`)).body.vessels).toMatchObject([{ number: 'G2', purpose: 'conditioning' }]);
    expect((await put([])).status).toBe(200);
  });
});

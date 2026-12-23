// A whole template at once: lists, recipes and what is in stock.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, seedOrg } from './helpers';
import { practise, seedBrewery, TODAY } from './register-helpers';

async function fresh() {
  const org = await seedOrg();
  await practise(org.id);
  return { call: (method: string, path: string, body?: unknown) => api(method, `/organizations/${org.id}/${path}`, org.admin, body) };
}
const FILE = {
  partners: [{ name: 'Mouterij', isCustomer: false }, { name: 'Café', isCustomer: true, contact: '0470' }],
  materials: [{ name: 'Pilsmout', kind: 'malt', unit: 'g' }, { name: 'Kroonkurk', kind: 'packaging', unit: 'piece' }],
  formats: [{ name: 'Fles 33 cl', unitMl: 330, levy: 'single_use' }],
  vessels: [{ number: 'G1', kind: 'fermenter', capacityMl: 1_000_000, room: 'Kelder' }],
  recipes: [{ name: 'Blond', targetPlatoC: 1450, lines: [{ material: 'PILSMOUT', gPerHl: 24000 }] }],
  stock: [
    { material: 'pilsmout', supplier: 'Mouterij', supplierLot: 'L1', quantity: 25_000, bestBefore: '2028-01-31' },
    { material: 'Kroonkurk', supplier: 'Mouterij', lotUnknown: true, quantity: 1000 },
  ],
  note: 'Beginvoorraad',
};

describe('import', () => {
  it('puts it all in, and the same file again adds nothing', async () => {
    const b = await fresh();
    expect(await b.call('POST', 'import', FILE)).toEqual({ status: 201, body: { added: { partners: 2, materials: 2, formats: 1, vessels: 1, recipes: 1, stock: 2, beerStock: 0 }, skipped: 0 } });
    expect((await b.call('GET', 'vessels')).body).toMatchObject([{ number: 'G1', capacityMl: 1_000_000, room: 'Kelder' }]);
    expect((await b.call('GET', 'partners')).body.find((p: { name: string }) => p.name === 'Mouterij').isSupplier).toBe(true);
    const lots = (await b.call('GET', 'material-lots')).body;
    expect(lots).toMatchObject([{ material: 'Pilsmout', supplierLot: 'L1', quantity: 25_000, bestBefore: '2028-01-31', receivedOn: TODAY }, { material: 'Kroonkurk', supplierLot: null, quantity: 1000 }]);
    expect((await b.call('GET', `material-lots/${lots[0].id}`)).body.movements).toMatchObject([{ kind: 'receipt', reason: 'Beginvoorraad', by: expect.any(String) }]);
    const beer = (await b.call('GET', 'recipes')).body[0];
    expect(beer).toMatchObject({ name: 'Blond', recipe: { version: 1, targetPlatoC: 1450, lines: [{ gPerHl: 24000 }] } });
    expect((await b.call('POST', 'brews', { recipeId: beer.recipe.id, mashAt: `${TODAY}T07:00:00Z` })).status).toBe(201);
    expect((await b.call('POST', 'import', FILE)).body).toEqual({ added: { partners: 0, materials: 0, formats: 0, vessels: 0, recipes: 0, stock: 0, beerStock: 0 }, skipped: 9 });
  });

  it('added to what is there, never over it', async () => {
    const b = await fresh();
    await b.call('POST', 'import', FILE);
    const more = await b.call('POST', 'import', { materials: [{ name: 'pilsmout', kind: 'hop', unit: 'g' }, { name: 'Saaz', kind: 'hop', unit: 'g' }], recipes: [{ name: 'Tripel', targetPlatoC: 1800, lines: [{ material: 'Pilsmout', gPerHl: 30000 }, { material: 'Saaz', gPerHl: 150 }] }] });
    expect(more.body).toMatchObject({ added: { materials: 1, recipes: 1 }, skipped: 1 });
    expect((await b.call('GET', 'materials')).body.find((m: { name: string }) => m.name === 'Pilsmout').kind).toBe('malt');
  });

  it('all or nothing', async () => {
    const b = await fresh();
    for (const wrong of [
      { ...FILE, recipes: [{ ...FILE.recipes[0], lines: [{ material: 'Bestaat niet', gPerHl: 1 }] }] },
      { ...FILE, recipes: [{ ...FILE.recipes[0], lines: [{ material: 'Kroonkurk', gPerHl: 1 }] }] },
      { ...FILE, stock: [{ material: 'Pilsmout', supplier: 'Mouterij', quantity: 1 }] },
      { ...FILE, vessels: [{ number: 'G1', kind: 'bad', capacityMl: 1 }] },
      { ...FILE, partners: Array.from({ length: 501 }, (_, i) => ({ name: `P${i}` })) },
    ])
      expect((await b.call('POST', 'import', wrong)).status).toBe(400);
    for (const which of ['partners', 'materials', 'vessels', 'recipes', 'material-lots']) expect((await b.call('GET', which)).body).toEqual([]);
  });

  it('a real register takes no stock this way, lists it does; a reader nothing', async () => {
    const b = await seedBrewery();
    expect(await b.call('POST', 'import', { stock: [{ material: 'Pilsmout', supplier: 'Mouterij Dingemans', supplierLot: 'X', quantity: 1 }] })).toMatchObject({ status: 409, body: { code: 'stock_only_practising' } });
    expect((await b.call('POST', 'import', { beerStock: [{ beer: 'Blond', format: 'Fles 33 cl', lotNo: 'X', suspended: 1, platoC: 1200, abvC: 500, packagedOn: TODAY }] })).body.code).toBe('stock_only_practising');
    expect((await b.call('POST', 'import', { materials: [{ name: 'Saaz', kind: 'hop', unit: 'g' }] })).body.added.materials).toBe(1);
    expect((await b.call('POST', 'import', FILE, b.viewer)).status).toBe(403);
  });

  it('beer that was there: sold, traced and declared like any other, but not produced here', async () => {
    const b = await fresh();
    const beerStock = [{ beer: 'Oud Bruin', format: 'fles 33 cl', lotNo: 'OB1', suspended: 480, paid: 24, platoC: 1300, abvC: 600, packagedOn: '2026-01-05', bestBefore: null }];
    const file = { ...FILE, recipes: [...FILE.recipes, { name: 'Oud Bruin' }], beerStock };
    expect((await b.call('POST', 'import', file)).body.added).toMatchObject({ recipes: 2, beerStock: 1 });
    expect((await b.call('POST', 'import', file)).body.added).toMatchObject({ recipes: 0, beerStock: 0 });
    expect((await b.call('GET', 'recipes')).body.find((r: { name: string }) => r.name === 'Oud Bruin').recipe).toBeNull();
    const [lot] = (await b.call('GET', 'lots')).body;
    expect(lot).toMatchObject({ beer: 'Oud Bruin', lotNo: 'OB1', suspended: 480, paid: 24, packagedOn: '2026-01-05', unitMl: 330 });
    const cafe = (await b.call('GET', 'partners')).body.find((p: { name: string }) => p.name === 'Café').id;
    expect((await b.call('POST', `lots/${lot.id}/outgoing`, { requestId: crypto.randomUUID(), on: TODAY, way: 'customer', units: 80, partnerId: cafe })).status).toBe(201);
    expect((await b.call('GET', 'trace?q=OB1')).body.finishedLots).toHaveLength(1);
    expect((await b.call('GET', `trace/finished/${lot.id}`)).body).toMatchObject({ lot: { packaged: 504, here: 424, customers: [{ partner: 'Café', units: 80 }] }, brews: [], materials: [] });
    expect((await b.call('GET', 'excise/returns')).body.open[0].lines).toMatchObject([{ product: 'Oud Bruin, Fles 33 cl', units: 80 }]);
    expect((await b.call('GET', `registers/finished?from=${TODAY}&to=${TODAY}`)).body.cards[0].rows[0]).toMatchObject({ kind: 'count', quantity: 480, reason: 'Beginvoorraad' });
    // Its number is taken.
    expect((await b.call('POST', 'import', { beerStock: [{ ...beerStock[0], suspended: 0, paid: 0, lotNo: 'X' }] })).status).toBe(400);
    expect((await b.call('POST', 'import', { beerStock: [{ ...beerStock[0], beer: 'Niets', lotNo: 'X' }] })).status).toBe(400);
  });

  it('a full template fits', async () => {
    const b = await fresh();
    const n = Array.from({ length: 500 }, (_, i) => i);
    const res = await b.call('POST', 'import', { partners: n.map((i) => ({ name: `Klant ${i}` })), materials: n.map((i) => ({ name: `Stof ${i}`, kind: 'malt', unit: 'g' })), recipes: n.slice(0, 100).map((i) => ({ name: `Bier ${i}`, targetPlatoC: 1200, lines: n.slice(0, 8).map((k) => ({ material: `Stof ${k}`, gPerHl: 100 })) })), stock: n.map((i) => ({ material: `Stof ${i}`, supplier: 'Klant 1', supplierLot: `L${i}`, quantity: 5 })) });
    expect(res.body.added).toMatchObject({ partners: 500, materials: 500, recipes: 100, stock: 500 });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM recipe_lines').first<{ n: number }>())!.n).toBeGreaterThanOrEqual(800);
  });
});

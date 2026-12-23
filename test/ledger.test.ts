import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { bottle, deliver, planBrew, rid, seedBrewery, stockOf, TODAY } from './register-helpers';

describe('a delivery', () => {
  it('is in stock, with its supplier, lot and paper', async () => {
    const b = await seedBrewery();
    await b.make('deliveries', {
      requestId: rid(),
      on: TODAY,
      supplierId: b.supplier,
      documentNo: 'LB-77',
      lines: [
        { materialId: b.malt, supplierLot: 'M-1', quantity: 500000, bestBefore: '2028-01-31' },
        { materialId: b.sugar, lotUnknown: true, quantity: 25000 },
      ],
    });
    const stock = (await b.call('GET', 'material-lots')).body;
    expect(stock).toMatchObject([
      { material: 'Pilsmout', supplier: 'Mouterij Dingemans', supplierLot: 'M-1', quantity: 500000, bestBefore: '2028-01-31', receivedOn: TODAY },
      { material: 'Kandij', supplierLot: null, quantity: 25000 },
    ]);
    expect((await b.call('GET', `material-lots/${stock[0].id}`)).body.movements).toMatchObject([{ seq: 1, kind: 'receipt', quantity: 500000, by: 'Brewer', documentNo: 'LB-77', reversed: false }]);
  });

  it('sent twice is recorded once, also at the same moment', async () => {
    const b = await seedBrewery();
    const body = { requestId: rid(), on: TODAY, supplierId: b.supplier, lines: [{ materialId: b.malt, supplierLot: 'M', quantity: 1000 }] };
    const answers = await Promise.all([1, 2, 3].map(() => b.call('POST', 'deliveries', body)));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 201]);
    expect((await b.call('GET', 'material-lots')).body).toMatchObject([{ quantity: 1000 }]);
  });

  it('the lot number may be unknown, not forgotten; nor from tomorrow, nor of someone else', async () => {
    const [b, other] = [await seedBrewery(), await seedBrewery()];
    const line = { materialId: b.malt, supplierLot: 'M', quantity: 1 };
    const send = (over: object, change: object = {}) => b.call('POST', 'deliveries', { requestId: rid(), on: TODAY, supplierId: b.supplier, lines: [{ ...line, ...change }], ...over });
    expect((await send({}, { supplierLot: ' ' })).body.code).toBe('lot_required');
    expect((await send({ on: '2999-01-01' })).body.code).toBe('date_future');
    expect((await send({ on: '2026-02-30' })).status).toBe(400);
    expect((await send({}, { quantity: -5 })).body.code).toBe('quantity_invalid');
    expect((await send({ lines: [] })).status).toBe(400);
    expect((await send({ supplierId: other.supplier })).status).toBe(404);
    expect((await send({}, { materialId: other.malt })).status).toBe(404);
    expect((await b.call('GET', 'material-lots?all=1')).body).toEqual([]);
  });
});

describe('the ledger', () => {
  it('two people cannot take the last of it', async () => {
    const b = await seedBrewery();
    const lot = await deliver(b, b.malt, 'M', 1000);
    const brew = await planBrew(b);
    const take = () => b.call('POST', `brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: lot, quantity: 700 }] });
    const answers = await Promise.all([take(), take()]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(answers.find((a) => a.status === 409)!.body.code).toBe('stock_too_low');
    expect((await b.call('GET', 'material-lots')).body).toMatchObject([{ quantity: 300 }]);
  });

  it('one line too much and none of the lines is recorded', async () => {
    const b = await seedBrewery();
    const [malt, sugar] = [await deliver(b, b.malt, 'M', 1000), await deliver(b, b.sugar, 'S', 10)];
    const brew = await planBrew(b);
    expect((await b.call('POST', `brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: malt, quantity: 500 }, { lotId: sugar, quantity: 11 }] })).status).toBe(409);
    expect((await b.call('GET', 'material-lots')).body.map((l: { quantity: number }) => l.quantity)).toEqual([1000, 10]);
    expect((await b.call('GET', `brews/${brew}`)).body).toMatchObject({ status: 'planned', used: [] });
  });

  it('a lot that is used up is not in stock any more, but still to be found', async () => {
    const b = await seedBrewery();
    const lot = await deliver(b, b.malt, 'M', 1000);
    const brew = await planBrew(b);
    for (const quantity of [400, 600]) expect((await b.call('POST', `brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: lot, quantity }] })).status).toBe(201);
    expect((await b.call('GET', 'material-lots')).body).toEqual([]);
    expect((await b.call('GET', 'material-lots?all=1')).body).toMatchObject([{ id: lot, quantity: 0 }]);
  });

  it('a count records the difference, with a reason', async () => {
    const b = await seedBrewery();
    const lot = await deliver(b, b.malt, 'M', 1000);
    const count = (quantity: number, why: string | null = 'Telling') => b.call('POST', `material-lots/${lot}/adjust`, { requestId: rid(), kind: 'count', quantity, reason: why, on: TODAY });
    expect((await count(900, '')).body.code).toBe('reason_required');
    expect((await count(900)).status).toBe(201);
    expect((await count(900)).body.code).toBe('nothing_to_record');
    expect((await count(950)).status).toBe(201);
    expect((await b.call('POST', `material-lots/${lot}/adjust`, { requestId: rid(), kind: 'loss', quantity: 951, reason: 'Muizen', on: TODAY })).body.code).toBe('stock_too_low');
    expect((await b.call('GET', `material-lots/${lot}`)).body).toMatchObject({ quantity: 950, movements: [{ seq: 3, kind: 'count', quantity: 50 }, { seq: 2, quantity: -100, reason: 'Telling' }, { seq: 1 }] });
  });

  it('taking back: the exact opposite, once, and only while the stock allows it', async () => {
    const b = await seedBrewery();
    const lot = await deliver(b, b.malt, 'M', 1000);
    const brew = await planBrew(b);
    await b.make(`brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: lot, quantity: 400 }] });
    const [used, receipt] = (await b.call('GET', `material-lots/${lot}`)).body.movements;
    const back = (id: string) => b.call('POST', `movements/${id}/reverse`, { requestId: rid(), reason: 'Vergist' });
    expect((await back(receipt.id)).body.code).toBe('stock_too_low');
    expect((await back(used.id)).status).toBe(201);
    expect((await back(used.id)).body.code).toBe('already_reversed');
    expect((await back(receipt.id)).status).toBe(201);
    const after = (await b.call('GET', `material-lots/${lot}`)).body;
    expect(after.quantity).toBe(0);
    expect((await back(after.movements[0].id)).body.code).toBe('reversal_is_final');
    expect((await b.call('GET', `brews/${brew}`)).body.used).toEqual([]);
  });

  it('nobody changes or deletes a movement, not even this code', async () => {
    const b = await seedBrewery();
    await deliver(b, b.malt, 'M', 1000);
    await expect(env.DB.prepare('UPDATE stock_movements SET quantity = 1 WHERE org_id = ?').bind(b.id).run()).rejects.toThrow('ledger_append_only');
    await expect(env.DB.prepare('DELETE FROM stock_movements WHERE org_id = ?').bind(b.id).run()).rejects.toThrow('ledger_append_only');
  });
});

describe('beer', () => {
  it('released, sold, shipped: suspended and paid stock apart', async () => {
    const b = await seedBrewery();
    const lot = await bottle(b, 'L1', [{ brewId: await planBrew(b) }], 1000);
    const out = (body: object) => b.call('POST', `lots/${lot}/outgoing`, { requestId: rid(), on: TODAY, ...body });
    expect(await stockOf(b, lot)).toEqual({ suspended: 1000, paid: 0 });
    // Not released yet: not to be sold.
    expect((await out({ way: 'sale', units: 1 })).body.code).toBe('stock_too_low');
    expect((await out({ way: 'stock', units: 300 })).status).toBe(201);
    expect((await out({ way: 'customer', units: 240, partnerId: b.cafe, documentNo: 'LB-1' })).status).toBe(201);
    expect((await out({ way: 'sale', units: 24 })).status).toBe(201);
    expect((await out({ way: 'shipment', units: 100, partnerId: b.cafe })).body.code).toBe('shipment_incomplete');
    expect((await out({ way: 'shipment', units: 100, partnerId: b.cafe, documentNo: '26BE0001' })).status).toBe(201);
    expect(await stockOf(b, lot)).toEqual({ suspended: 360, paid: 276 });
  });

  it('a release and its sale go back together', async () => {
    const b = await seedBrewery();
    const lot = await bottle(b, 'L1', [{ brewId: await planBrew(b) }], 100);
    await b.make(`lots/${lot}/outgoing`, { requestId: rid(), on: TODAY, way: 'customer', units: 100, partnerId: b.cafe });
    const sale = (await b.call('GET', `lots/${lot}`)).body.movements[0];
    expect(sale).toMatchObject({ kind: 'sale', partner: 'Café De Hoek' });
    expect((await b.call('POST', `movements/${sale.id}/reverse`, { requestId: rid(), reason: 'Verkeerde klant' })).status).toBe(201);
    expect(await stockOf(b, lot)).toEqual({ suspended: 100, paid: 0 });
  });

  it('packaging taken back gives the sugar back and frees the lot number', async () => {
    const b = await seedBrewery();
    const sugar = await deliver(b, b.sugar, 'S', 5000);
    const brewId = await planBrew(b);
    const wrong = await bottle(b, 'L1', [{ brewId }], 1000, [{ lotId: sugar, quantity: 2000 }]);
    expect((await b.call('POST', 'lots', { requestId: rid(), on: TODAY, lotNo: 'L1', formatId: b.bottle, units: 1, platoC: 1400, abvC: 600, brews: [{ brewId }] })).body.code).toBe('lot_no_taken');
    const packaging = (await b.call('GET', `lots/${wrong}`)).body.movements[0];
    await b.make(`movements/${packaging.id}/reverse`, { requestId: rid(), reason: 'Mistelt' });
    expect((await b.call('GET', 'material-lots')).body).toMatchObject([{ quantity: 5000 }]);
    const right = await bottle(b, 'L1', [{ brewId }], 990);
    expect(right).not.toBe(wrong);
    expect((await b.call('GET', `brews/${brewId}`)).body.lots).toMatchObject([{ id: right, lotNo: 'L1', volumeMl: 990 * 330 }]);
    expect((await b.call('GET', 'trace?q=L1')).body.finishedLots).toHaveLength(1);
  });

  it('a blend says how much of each, and what it is when the beers differ', async () => {
    const b = await seedBrewery();
    const [one, two] = [await planBrew(b), await planBrew(b)];
    const body = { requestId: rid(), on: TODAY, lotNo: 'B', formatId: b.bottle, units: 10, platoC: 1400, abvC: 600 };
    expect((await b.call('POST', 'lots', { ...body, brews: [{ brewId: one }, { brewId: two }] })).status).toBe(400);
    const other = (await b.make('recipes', { name: 'Bruin', targetPlatoC: 1600, lines: [{ materialId: b.malt, gPerHl: 1 }] })).id;
    const bruin = (await b.call('GET', 'recipes')).body.find((r: { id: string }) => r.id === other).recipe.id;
    const three = (await b.make('brews', { recipeId: bruin, mashAt: `${TODAY}T07:00:00Z` })).id;
    expect((await b.call('POST', 'lots', { ...body, brews: [{ brewId: one, volumeMl: 1 }, { brewId: three, volumeMl: 1 }] })).body.code).toBe('different_beers');
    // Unless it says what it is now.
    const blend = (await b.make('recipes', { name: 'Blend' })).id;
    expect((await b.call('GET', 'recipes')).body.find((r: { id: string }) => r.id === blend).recipe).toBeNull();
    await b.make('lots', { ...body, beerId: blend, brews: [{ brewId: one, volumeMl: 1 }, { brewId: three, volumeMl: 1 }] });
    expect((await b.call('GET', 'lots')).body).toMatchObject([{ beer: 'Blend' }]);
  });

  it('part of a brew becomes another beer; the malt is found in both', async () => {
    const b = await seedBrewery();
    const malt = await deliver(b, b.malt, 'M', 50_000);
    const brewId = await planBrew(b);
    await b.make(`brews/${brewId}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: malt, quantity: 40_000 }] });
    await bottle(b, 'NOW', [{ brewId }], 1000);
    const aged = (await b.make('recipes', { name: 'Blond Barrel Aged' })).id;
    const lot = { requestId: rid(), on: TODAY, lotNo: 'BA', formatId: b.bottle, units: 200, platoC: 1500, abvC: 720, brews: [{ brewId }] };
    expect((await b.call('POST', 'lots', { ...lot, beerId: (await seedBrewery()).beer })).status).toBe(404);
    await b.make('lots', { ...lot, beerId: aged });
    expect((await b.call('GET', `trace/material/${malt}`)).body.finishedLots.map((l: { beer: string }) => l.beer).sort()).toEqual(['Blond', 'Blond Barrel Aged']);
    expect((await b.call('GET', `brews/${brewId}`)).body.lots.map((l: { beer: string }) => l.beer).sort()).toEqual(['Blond', 'Blond Barrel Aged']);
    // A recipe can still come later.
    expect((await b.call('PATCH', `recipes/${aged}`, { targetPlatoC: 1500, lines: [{ materialId: b.malt, gPerHl: 100 }] })).status).toBe(200);
    expect((await b.call('GET', 'recipes')).body.find((r: { id: string }) => r.id === aged).recipe.version).toBe(1);
  });
});

describe('brews', () => {
  it('are numbered without gaps, and keep their number when cancelled', async () => {
    const b = await seedBrewery();
    const made = await Promise.all([1, 2, 3].map(() => b.make('brews', { recipeId: b.recipe, mashAt: `${TODAY}T07:00:00Z` })));
    expect(made.map((m) => m.number).sort()).toEqual([1, 2, 3]);
    expect((await b.call('PATCH', `brews/${made[1].id}`, { status: 'cancelled' })).status).toBe(200);
    expect((await b.make('brews', { recipeId: b.recipe, mashAt: `${TODAY}T07:00:00Z` })).number).toBe(4);
  });

  it('cancelled means nothing went in', async () => {
    const b = await seedBrewery();
    const lot = await deliver(b, b.malt, 'M', 10);
    const [full, empty] = [await planBrew(b), await planBrew(b)];
    const use = (brew: string) => b.call('POST', `brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId: lot, quantity: 5 }] });
    expect((await use(full)).status).toBe(201);
    expect((await b.call('PATCH', `brews/${full}`, { status: 'cancelled' })).body.code).toBe('brew_in_use');
    await b.call('PATCH', `brews/${empty}`, { status: 'cancelled' });
    expect((await use(empty)).body.code).toBe('brew_cancelled');
    expect((await b.call('PATCH', 'brews/nope', { status: 'done' })).status).toBe(404);
  });

  it('times, wort and readings', async () => {
    const b = await seedBrewery();
    const brew = await planBrew(b);
    await b.call('PATCH', `brews/${brew}`, { wortAt: `${TODAY}T11:00:00+01:00`, wortMl: 1000000, wortPlatoC: 1460, status: 'fermenting', remarks: 'Pomp traag' });
    const reading = { requestId: rid(), kind: 'plato', value: 620 };
    for (let i = 0; i < 2; i++) await b.make(`brews/${brew}/readings`, reading);
    expect((await b.call('POST', `brews/${brew}/readings`, { requestId: rid(), kind: 'plato', value: 6200 })).body.code).toBe('number_out_of_range');
    expect((await b.call('GET', `brews/${brew}`)).body).toMatchObject({ wortAt: `${TODAY}T10:00:00.000Z`, wortMl: 1000000, wortPlatoC: 1460, status: 'fermenting', readings: [{ kind: 'plato', value: 620, by: 'Brewer' }] });
  });
});

describe('tracing', () => {
  it('from a bag of malt to the café, through a blend, and back', async () => {
    const b = await seedBrewery();
    const [malt, sugar] = [await deliver(b, b.malt, 'M-50%', 100000), await deliver(b, b.sugar, 'S-9', 5000)];
    const [one, two, dry] = [await planBrew(b), await planBrew(b), await planBrew(b)];
    const use = (brew: string, lotId: string, quantity: number) => b.make(`brews/${brew}/consumption`, { requestId: rid(), on: TODAY, lines: [{ lotId, quantity }] });
    await use(one, malt, 1000);
    await use(two, sugar, 10);
    await use(dry, malt, 7);
    const blend = await bottle(b, 'BL-1', [{ brewId: one, volumeMl: 20000 }, { brewId: two, volumeMl: 13000 }], 100);
    const primed = await bottle(b, 'PR-1', [{ brewId: two }], 50, [{ lotId: sugar, quantity: 300 }]);
    for (const [partnerId, units] of [[b.cafe, 24], [null, 6]] as const) await b.make(`lots/${blend}/outgoing`, { requestId: rid(), on: TODAY, way: 'customer', units, partnerId });

    // % is a character, not "anything".
    expect((await b.call('GET', `trace?q=${encodeURIComponent('0%')}`)).body.materialLots).toMatchObject([{ id: malt, name: 'Pilsmout' }]);
    expect((await b.call('GET', `trace?q=${encodeURIComponent('%')}`)).body.materialLots).toHaveLength(1);

    const forward = (await b.call('GET', `trace/material/${malt}`)).body;
    expect(forward).toMatchObject({
      lot: { supplierLot: 'M-50%', here: 98993 },
      brews: [{ number: 1, quantity: 1000 }, { number: 3, quantity: 7 }],
      finishedLots: [{ lotNo: 'BL-1', packaged: 100, here: 70 }],
    });
    expect(forward.finishedLots[0].customers).toMatchObject([{ partner: null, units: 6 }, { partner: 'Café De Hoek', contact: '0470 00 00 00', units: 24 }]);
    // Through a brew and straight into a bottle.
    expect((await b.call('GET', `trace/material/${sugar}`)).body.finishedLots.map((l: { lotNo: string }) => l.lotNo).sort()).toEqual(['BL-1', 'PR-1']);

    const back = (await b.call('GET', `trace/finished/${blend}`)).body;
    expect(back).toMatchObject({ lot: { lotNo: 'BL-1' }, brews: [{ number: 1, volumeMl: 20000 }, { number: 2 }], materials: [{ material: 'Pilsmout', supplierLot: 'M-50%', brewNo: 1 }, { material: 'Kandij', brewNo: 2, quantity: 10 }] });
    expect((await b.call('GET', `trace/finished/${primed}`)).body.materials).toMatchObject([{ material: 'Kandij', brewNo: 2, quantity: 10 }, { material: 'Kandij', brewNo: null, quantity: 300 }]);
  });
});

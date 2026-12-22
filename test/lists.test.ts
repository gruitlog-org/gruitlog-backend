import { describe, expect, it } from 'vitest';
import { seedBrewery, deliver } from './register-helpers';

describe('the lists', () => {
  it('add, change, archive; a name is there once, whatever its capitals', async () => {
    const b = await seedBrewery();
    const added = await b.make('partners', { name: '  Hopbedrijf  ', isSupplier: true, contact: 'info@hop.test' });
    expect(added).toMatchObject({ name: 'Hopbedrijf', isSupplier: true, isCustomer: false, contact: 'info@hop.test', address: null, archived: false });
    expect(await b.call('POST', 'partners', { name: 'HOPBEDRIJF' })).toMatchObject({ status: 409, body: { code: 'name_taken' } });
    expect((await b.call('PATCH', `partners/${added.id}`, { name: 'café de hoek' })).body.code).toBe('name_taken');
    expect((await b.call('PATCH', `partners/${added.id}`, { archived: true, contact: null })).body).toMatchObject({ archived: true, contact: null, name: 'Hopbedrijf' });
    expect((await b.call('GET', 'partners')).body.map((p: { name: string }) => p.name)).toEqual(['Café De Hoek', 'Hopbedrijf', 'Mouterij Dingemans']);
  });

  it('refuses what is not as it should be', async () => {
    const b = await seedBrewery();
    for (const [path, body, code] of [
      ['materials', { name: '', kind: 'malt', unit: 'g' }, 'name_required'],
      ['materials', { name: 'x', kind: 'gold', unit: 'g' }, undefined],
      ['materials', { name: 'x'.repeat(201), kind: 'malt', unit: 'g' }, 'text_too_long'],
      ['formats', { name: 'x', unitMl: 0, levy: 'none' }, 'quantity_invalid'],
      ['formats', { name: 'x', unitMl: 33.3, levy: 'none' }, 'quantity_invalid'],
      ['vessels', { kind: 'kettle', capacityMl: 500000 }, 'name_required'],
      ['partners', { name: 'x', isSupplier: 'yes' }, undefined],
    ] as const) {
      const res = await b.call('POST', path, body);
      expect([res.status, res.body.code], JSON.stringify(body).slice(0, 80)).toEqual([400, code]);
    }
  });

  it('a unit stays once there are lots of it', async () => {
    const b = await seedBrewery();
    expect((await b.call('PATCH', `materials/${b.sugar}`, { unit: 'piece' })).status).toBe(200);
    await deliver(b, b.malt, 'A1', 1000);
    expect((await b.call('PATCH', `materials/${b.malt}`, { unit: 'piece' })).body.code).toBe('unit_in_use');
    expect((await b.call('PATCH', `materials/${b.malt}`, { unit: 'g', kind: 'adjunct' })).status).toBe(200);
  });

  it('many at once: skips what is there, and one wrong line adds nothing', async () => {
    const b = await seedBrewery();
    const rows = Array.from({ length: 300 }, (_, i) => ({ name: `Hop ${i}`, kind: 'hop', unit: 'g' }));
    expect((await b.make('materials/import', { rows: [...rows, { name: 'pilsmout', kind: 'malt', unit: 'g' }] }))).toEqual({ added: 300, skipped: 1 });
    const before = (await b.call('GET', 'materials')).body.length;
    expect(before).toBe(302);
    expect((await b.call('POST', 'materials/import', { rows: [{ name: 'Nieuw', kind: 'hop', unit: 'g' }, { name: 'Fout', kind: 'x', unit: 'g' }] }))).toMatchObject({ status: 400, body: { code: 'import_line', params: { line: 2 } } });
    expect((await b.call('GET', 'materials')).body.length).toBe(before);
  });
});

describe('recipes', () => {
  it('saving again makes the next version; a brew keeps its own', async () => {
    const b = await seedBrewery();
    const { id: brew } = await b.make('brews', { recipeId: b.recipe, mashAt: '2026-01-05T07:00:00Z' });
    expect((await b.call('PATCH', `recipes/${b.beer}`, { name: 'Blond 6', targetPlatoC: 1500, wortYieldBp: 7500, lines: [{ materialId: b.malt, gPerHl: 25000 }, { materialId: b.sugar, gPerHl: 900 }] })).status).toBe(200);
    expect((await b.call('GET', 'recipes')).body).toMatchObject([{ name: 'Blond 6', recipe: { version: 2, targetPlatoC: 1500, lines: [{ gPerHl: 25000 }, { gPerHl: 900 }] } }]);
    expect((await b.call('GET', `brews/${brew}`)).body).toMatchObject({ recipeVersion: 1, targetPlatoC: 1450, recipe: [{ material: 'Pilsmout', gPerHl: 24000 }] });
  });

  it('needs at least one material, in grams, and a name of its own', async () => {
    const b = await seedBrewery();
    expect((await b.call('POST', 'recipes', { name: 'Leeg', targetPlatoC: 1200, lines: [] })).body.code).toBe('recipe_empty');
    expect((await b.call('POST', 'recipes', { name: 'blond', targetPlatoC: 1200, lines: [{ materialId: b.malt, gPerHl: 1 }] })).body.code).toBe('name_taken');
    const cap = (await b.make('materials', { name: 'Kroonkurk', kind: 'packaging', unit: 'piece' })).id;
    expect((await b.call('POST', 'recipes', { name: 'Kurk', targetPlatoC: 1200, lines: [{ materialId: cap, gPerHl: 1 }] })).status).toBe(400);
    expect((await b.call('GET', 'recipes')).body).toHaveLength(1);
  });
});

describe('who may do what', () => {
  it('a reader reads and records nothing; another brewery sees and touches nothing', async () => {
    const [b, other] = [await seedBrewery(), await seedBrewery()];
    expect((await b.call('GET', 'materials', undefined, b.viewer)).status).toBe(200);
    expect((await b.call('POST', 'materials', { name: 'x', kind: 'malt', unit: 'g' }, b.viewer)).status).toBe(403);
    for (const path of ['partners', 'materials', 'recipes', 'material-lots', 'brews', 'lots', 'trace?q=a']) expect((await b.call('GET', path, undefined, other.admin)).status, path).toBe(403);
    // Its ids inside your own brewery: they don't exist.
    expect((await b.call('PATCH', `materials/${other.malt}`, { name: 'Van mij' })).status).toBe(404);
    expect((await b.call('POST', 'recipes', { name: 'Gestolen', targetPlatoC: 1200, lines: [{ materialId: other.malt, gPerHl: 1 }] })).status).toBe(404);
    expect((await b.call('POST', 'brews', { recipeId: other.recipe, mashAt: '2026-01-05T07:00:00Z' })).status).toBe(404);
    expect((await b.call('PATCH', `recipes/${other.beer}`, { name: 'Van mij' })).status).toBe(404);
  });
});

// A brewery with something in it, recorded through the API itself.
import { env } from 'cloudflare:test';
import { expect } from 'vitest';
import { api, seedOrg, type Answer, type TestOrg, type TestUser } from './helpers';
import { today } from '../src/register/validate';

export const TODAY = today();
export const rid = () => crypto.randomUUID();

export interface Brewery extends TestOrg {
  call(method: string, path: string, body?: unknown, user?: TestUser): Promise<Answer>;
  // Must succeed.
  make(path: string, body: unknown): Promise<Answer['body']>;
  supplier: string;
  cafe: string;
  malt: string;
  sugar: string;
  bottle: string;
  recipe: string;
  beer: string;
}

export async function seedBrewery(): Promise<Brewery> {
  const org = await seedOrg();
  const call: Brewery['call'] = (method, path, body, user = org.brewer) => api(method, `/organizations/${org.id}/${path}`, user, body);
  const make: Brewery['make'] = async (path, body) => {
    const res = await call('POST', path, body);
    expect(res, JSON.stringify(res.body)).toMatchObject({ status: 201 });
    return res.body;
  };
  const added = async (path: string, body: unknown) => (await make(path, body)).id as string;
  const supplier = await added('partners', { name: 'Mouterij Dingemans', isSupplier: true });
  const cafe = await added('partners', { name: 'Café De Hoek', isCustomer: true, contact: '0470 00 00 00' });
  const malt = await added('materials', { name: 'Pilsmout', kind: 'malt', unit: 'g' });
  const sugar = await added('materials', { name: 'Kandij', kind: 'sugar', unit: 'g' });
  const bottle = await added('formats', { name: 'Fles 33 cl', unitMl: 330, levy: 'single_use' });
  const beer = await added('recipes', { name: 'Blond', targetPlatoC: 1450, lines: [{ materialId: malt, gPerHl: 24000 }] });
  const recipe = (await call('GET', 'recipes')).body[0].recipe.id;
  return { ...org, call, make, supplier, cafe, malt, sugar, bottle, beer, recipe };
}

// A delivery of one lot; its id.
export async function deliver(b: Brewery, materialId: string, supplierLot: string, quantity: number): Promise<string> {
  await b.make('deliveries', { requestId: rid(), on: TODAY, supplierId: b.supplier, lines: [{ materialId, supplierLot, quantity }] });
  return (await b.call('GET', 'material-lots')).body.find((l: { supplierLot: string; materialId: string }) => l.supplierLot === supplierLot && l.materialId === materialId).id;
}

export const planBrew = async (b: Brewery) => (await b.make('brews', { recipeId: b.recipe, mashAt: `${TODAY}T07:00:00Z` })).id as string;

export async function bottle(b: Brewery, lotNo: string, brews: unknown[], units: number, lines: unknown[] = []): Promise<string> {
  await b.make('lots', { requestId: rid(), on: TODAY, lotNo, formatId: b.bottle, units, platoC: 1420, abvC: 650, brews, lines });
  return (await b.call('GET', 'lots?all=1')).body.find((l: { lotNo: string }) => l.lotNo === lotNo).id;
}

export const stockOf = async (b: Brewery, lot: string) => {
  const { suspended, paid } = (await b.call('GET', `lots/${lot}`)).body;
  return { suspended, paid };
};

// Back to practising. Only a test can.
export const practise = (id: string) => env.DB.batch([
  env.DB.prepare('DROP TRIGGER organizations_no_late_practice'),
  env.DB.prepare('UPDATE organizations SET practising = 1 WHERE id = ?').bind(id),
  env.DB.prepare("CREATE TRIGGER organizations_no_late_practice BEFORE UPDATE OF practising ON organizations WHEN NOT OLD.practising AND NEW.practising BEGIN SELECT RAISE(ABORT, 'started_for_real'); END"),
]);

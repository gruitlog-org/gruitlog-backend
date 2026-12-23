import type { Env } from '../env';
import { notFound } from './validate';

// Everything a register request works with, after its membership is checked.
export interface Context {
  db: Env['DB'];
  org: string;
  // Who records it, by name: a register says who, also years later.
  by: string;
  now: string;
}

// Are these ids this brewery's own? Every id a screen sends passes here (or a
// WHERE org_id) before it is written anywhere. Returns the rows by id.
export async function ownRows<T extends { id: string }>(c: Context, table: 'partners' | 'materials' | 'material_lots' | 'formats' | 'brews' | 'finished_lots' | 'recipe_versions' | 'beers' | 'vessels', ids: (string | null)[], columns = 'id'): Promise<Map<string, T>> {
  const wanted = [...new Set(ids.filter((i): i is string => i !== null))];
  if (!wanted.length) return new Map();
  const { results } = await c.db.prepare(`SELECT ${columns} FROM ${table} WHERE org_id = ? AND id IN (SELECT value FROM json_each(?))`).bind(c.org, JSON.stringify(wanted)).all<T>();
  if (results.length !== wanted.length) throw notFound();
  return new Map(results.map((r) => [r.id, r]));
}

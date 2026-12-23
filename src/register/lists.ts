// The brewery's lists: partners, materials, vessels, formats. All four work
// the same: read all, add, change, archive, and paste many at once. Nothing
// is ever deleted: movements point to it.
import type { Context } from './context';
import { json } from '../http';
import { malformed, name, notFound, oneOf, quantity, refuse, Refusal, text } from './validate';

type Read = (value: unknown) => string | number | null;
interface List {
  table: string;
  order: string;
  // The JSON name, its column, how to read it. `fresh`: when it is left out of a new one.
  fields: Record<string, { column: string; read: Read; fresh?: string | number | null; flag?: boolean }>;
}

const flag = (column: string) => ({ column, read: (v: unknown) => (typeof v === 'boolean' ? Number(v) : flagError(column)), fresh: 0, flag: true });
const flagError = (column: string): never => {
  throw malformed(`${column} must be true or false`);
};
const optional = (column: string) => ({ column, read: (v: unknown) => text(v, column), fresh: null });

export const LISTS: Record<string, List> = {
  partners: {
    table: 'partners',
    order: 'name COLLATE NOCASE',
    fields: { name: { column: 'name', read: name }, isSupplier: flag('is_supplier'), isCustomer: flag('is_customer'), address: optional('address'), contact: optional('contact'), exciseNo: optional('excise_no') },
  },
  materials: {
    table: 'materials',
    order: 'name COLLATE NOCASE',
    fields: {
      name: { column: 'name', read: name },
      kind: { column: 'kind', read: (v) => oneOf(v, ['malt', 'hop', 'yeast', 'sugar', 'adjunct', 'additive', 'packaging', 'other'], 'kind') },
      unit: { column: 'unit', read: (v) => oneOf(v, ['g', 'piece'], 'unit') },
    },
  },
  vessels: {
    table: 'vessels',
    order: 'number COLLATE NOCASE',
    fields: {
      number: { column: 'number', read: name },
      kind: { column: 'kind', read: (v) => oneOf(v, ['mash', 'kettle', 'collection', 'fermenter', 'bright', 'other'], 'kind') },
      capacityMl: { column: 'capacity_ml', read: quantity },
      room: optional('room'),
    },
  },
  formats: {
    table: 'formats',
    order: 'name COLLATE NOCASE',
    fields: { name: { column: 'name', read: name }, unitMl: { column: 'unit_ml', read: quantity }, levy: { column: 'levy', read: (v) => oneOf(v, ['single_use', 'reusable', 'none'], 'levy') } },
  },
};
export const LIST_NAMES = Object.keys(LISTS);

function rowJson(list: List, row: Record<string, unknown>) {
  return { id: row.id, ...Object.fromEntries(Object.entries(list.fields).map(([key, f]) => [key, f.flag ? row[f.column] === 1 : row[f.column]])), archived: row.archived_at !== null };
}

export async function readList(c: Context, which: string): Promise<Response> {
  const list = LISTS[which];
  const { results } = await c.db.prepare(`SELECT * FROM ${list.table} WHERE org_id = ? ORDER BY ${list.order}`).bind(c.org).all<Record<string, unknown>>();
  return json(results.map((r) => rowJson(list, r)));
}

export const columnsOf = (list: List) => Object.values(list.fields).map((f) => f.column);
export const valuesOf = (list: List, body: Record<string, unknown>) => Object.entries(list.fields).map(([key, f]) => (body[key] === undefined && f.fresh !== undefined ? f.fresh : f.read(body[key])));

async function one(c: Context, list: List, rowId: string): Promise<Record<string, unknown>> {
  const row = await c.db.prepare(`SELECT * FROM ${list.table} WHERE id = ? AND org_id = ?`).bind(rowId, c.org).first<Record<string, unknown>>();
  if (!row) throw notFound();
  return row;
}

export async function addToList(c: Context, which: string, body: Record<string, unknown>): Promise<Response> {
  const list = LISTS[which];
  const values = valuesOf(list, body);
  const rowId = crypto.randomUUID();
  const { meta } = await c.db
    .prepare(`INSERT OR IGNORE INTO ${list.table} (id, org_id, ${columnsOf(list).join(', ')}) VALUES (?, ?${', ?'.repeat(values.length)})`)
    .bind(rowId, c.org, ...values)
    .run();
  if (!meta.changes) throw refuse('name_taken', 409);
  return json(rowJson(list, await one(c, list, rowId)), 201);
}

export async function changeInList(c: Context, which: string, rowId: string, body: Record<string, unknown>): Promise<Response> {
  const list = LISTS[which];
  const before = await one(c, list, rowId);
  const set: [string, string | number | null][] = Object.entries(list.fields)
    .filter(([key]) => body[key] !== undefined)
    .map(([key, f]) => [f.column, f.read(body[key])]);
  if (typeof body.archived === 'boolean') set.push(['archived_at', body.archived ? c.now : null]);
  if (!set.length) throw malformed('nothing to change');
  // 500 grams would become 500 pieces.
  const unit = set.find(([column]) => column === 'unit');
  if (unit && unit[1] !== before.unit && (await c.db.prepare('SELECT 1 FROM material_lots WHERE material_id = ? LIMIT 1').bind(rowId).first())) throw refuse('unit_in_use', 409);
  const { meta } = await c.db
    .prepare(`UPDATE OR IGNORE ${list.table} SET ${set.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ? AND org_id = ?`)
    .bind(...set.map(([, value]) => value), rowId, c.org)
    .run();
  if (!meta.changes) throw refuse('name_taken', 409);
  return json(rowJson(list, await one(c, list, rowId)));
}

const MAX_IMPORT = 500;

// Many at once, pasted from a spreadsheet. A name that is there already is
// left as it is; one wrong line stops all of it and says which.
export async function importList(c: Context, which: string, body: Record<string, unknown>): Promise<Response> {
  const list = LISTS[which];
  if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > MAX_IMPORT) throw malformed(`rows must be 1 to ${MAX_IMPORT} lines`);
  const rows = body.rows.map((row, i) => {
    try {
      return valuesOf(list, row && typeof row === 'object' ? (row as Record<string, unknown>) : {});
    } catch (err) {
      if (err instanceof Refusal) throw refuse('import_line', 400, { line: i + 1 });
      throw err;
    }
  });
  const columns = columnsOf(list);
  const { meta } = await c.db
    .prepare(`INSERT OR IGNORE INTO ${list.table} (id, org_id, ${columns.join(', ')}) SELECT lower(hex(randomblob(16))), ?1, ${columns.map((_, i) => `value->>${i}`).join(', ')} FROM json_each(?2)`)
    .bind(c.org, JSON.stringify(rows))
    .run();
  return json({ added: meta.changes, skipped: rows.length - meta.changes }, 201);
}

// Makes src/demo/snapshot.json, the example brewery of the public demo, out of
// a local database that was filled through the API, so that every rule of the
// register was applied to it:
//
//   node dev.mjs reset, node dev.mjs, sign in and create the brewery, then
//   DEMO_TODAY=<Monday of this week> node dev.mjs demo
//   node scripts/demo-snapshot.mjs <that Monday>
//
// Run it again after a change of the tables it copies.
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const monday = process.argv[2];
if (!/^\d{4}-\d\d-\d\d$/.test(monday ?? '') || new Date(`${monday}T00:00:00Z`).getUTCDay() !== 1) throw new Error('Give the Monday it was made for: node scripts/demo-snapshot.mjs 2026-12-21');

const root = new URL('..', import.meta.url).pathname;
const dir = path.join(root, '.wrangler/state/v3/d1/miniflare-D1DatabaseObject');
const files = readdirSync(dir).filter((f) => f.endsWith('.sqlite') && !f.startsWith('metadata'));
if (files.length !== 1) throw new Error(`${files.length} databases in ${dir}: run node dev.mjs reset first`);
const db = new DatabaseSync(path.join(dir, files[0]), { readOnly: true });
const org = db.prepare('SELECT id FROM organizations').all();
if (org.length !== 1) throw new Error('One brewery, please');

// In the order they can be written: what a row points at comes first.
const TABLES = {
  partners: 'name', materials: 'name', vessels: 'number', beers: 'name', recipe_versions: 'rowid', recipe_lines: 'rowid', formats: 'name',
  material_lots: 'rowid', brews: 'number', brew_vessels: 'rowid', brew_readings: 'rowid', finished_lots: 'rowid', lot_brews: 'rowid', documents: 'rowid',
  stock_movements: 'seq', ac4_returns: 'week_from', ac4_lines: 'rowid', ac4_movements: 'rowid', declarations: 'number', declaration_brews: 'rowid',
};
// Every id becomes "#n": each demo gets ids of its own.
const ids = new Map();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{32}\b/g; // or as SQLite makes one, for a reversal
const short = (v) => (typeof v === 'string' ? v.replace(UUID, (id) => (id === org[0].id ? '#org' : (ids.has(id) || ids.set(id, `#${ids.size}`), ids.get(id)))) : v);
const tables = Object.entries(TABLES).map(([name, order]) => {
  const rows = db.prepare(`SELECT * FROM ${name} WHERE org_id = ? ORDER BY ${order}`).all(org[0].id);
  const columns = db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name).filter((c) => c !== 'org_id');
  // Made "today" by the example, whatever day it was for.
  if (name === 'declarations') for (const r of rows) if (r.filed_on) r.made_on = r.filed_on;
  return { name, columns, rows: rows.map((r) => columns.map((c) => short(r[c]))) };
});
writeFileSync(path.join(root, 'src/demo/snapshot.json'), `{"monday":"${monday}","tables":[\n${tables.map((t) => `{"name":"${t.name}","columns":${JSON.stringify(t.columns)},"rows":[\n${t.rows.map((r) => JSON.stringify(r)).join(',\n')}]}`).join(',\n')}]}\n`);
console.log(tables.map((t) => `${t.name} ${t.rows.length}`).join(', '));

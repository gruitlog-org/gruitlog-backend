// A whole brewery out, and into another one, through the API: what comes back
// must be what went out, or nothing.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { TABLES } from '../src/backup/tables';
import type { Env } from '../src/env';
import worker from '../src/index';
import { addDays } from '../src/excise/days';
import { api, makeUser, seedOrg, type TestOrg, type TestUser } from './helpers';
import { bottle, deliver, planBrew, seedBrewery, TODAY } from './register-helpers';

type Rows = (string | number | null)[][];
interface File {
  brewery: Record<string, unknown>;
  tables: Record<string, Rows>;
}
const DEMO: Partial<Env> = { ORG_CREATION: 'internal', BOOTSTRAP_API_KEY: 'boot-key' };
const internal = async (path: string, body: unknown = {}) =>
  (await worker.fetch(new Request(`https://backend/internal/demo-orgs${path}`, { method: 'POST', headers: { Authorization: 'Bearer boot-key' }, body: JSON.stringify(body) }), { ...env, ...DEMO })).json<{ orgId: string; left: number }>();

async function backup(org: string, user: TestUser): Promise<File> {
  const get = async (path: string) => {
    const res = await api('GET', `/organizations/${org}${path}`, user);
    expect(res.status, path).toBe(200);
    return res.body;
  };
  const tables: File['tables'] = {};
  for (const t of (await get('/backup')).tables) {
    tables[t.name] = [];
    for (let after: number | null = 0; after !== null; ) {
      const page: { rows: Rows; next: number | null } = await get(`/backup/${t.name}?after=${after}`);
      tables[t.name].push(...page.rows);
      after = page.next;
    }
    expect(tables[t.name].length, t.name).toBe(t.rows);
  }
  return { brewery: await get(''), tables };
}

async function restore(to: TestOrg, file: File, per = 40) {
  const post = (path: string, body: unknown) => api('POST', `/organizations/${to.id}/restore${path}`, to.admin, body);
  const started = await post('', {});
  if (started.status !== 200) return started;
  let position = 0;
  for (const [table, rows] of Object.entries(file.tables))
    for (let i = 0; i < rows.length; i += per) {
      const sent = await post('/rows', { position: position++, table, rows: rows.slice(i, i + per) });
      if (sent.status !== 200) return sent;
    }
  return post('/finish', { brewery: file.brewery, counts: Object.fromEntries(Object.entries(file.tables).map(([name, rows]) => [name, rows.length])) });
}

// The demo has a bit of everything: blends, sales, a filed return, a
// declaration, something taken back. Deleted again, its ids are free.
async function example(): Promise<File> {
  const guest = makeUser('Gast');
  const { orgId } = await internal('', { sub: guest.sub, email: guest.email });
  const file = await backup(orgId, guest);
  await env.DB.prepare("UPDATE organizations SET demo_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").bind(orgId).run();
  while ((await internal('/expired')).left);
  expect(await env.DB.prepare('SELECT id FROM organizations WHERE id = ?').bind(orgId).first()).toBeNull();
  return file;
}
const rowsOf = async (org: string) => (await env.DB.prepare(`SELECT ${TABLES.map((t) => `(SELECT COUNT(*) FROM ${t.name} WHERE org_id = ?1)`).join(' + ')} AS n`).bind(org).first<{ n: number }>())!.n;

describe('the list of tables', () => {
  it('has every table and column of the register', async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%org_id TEXT NOT NULL REFERENCES organizations%'").all<{ name: string }>();
    expect(results.map((r) => r.name).filter((n) => !['memberships', 'restore_rows', 'push_devices', 'mail_reminders'].includes(n)).sort()).toEqual(TABLES.map((t) => t.name).sort());
    for (const t of TABLES) {
      const info = (await env.DB.prepare(`PRAGMA table_info(${t.name})`).all<{ name: string; type: string }>()).results.filter((c) => c.name !== 'org_id');
      expect([...t.columns].sort(), t.name).toEqual(info.map((c) => c.name).sort());
      expect([...t.integers].sort(), t.name).toEqual(info.filter((c) => c.type === 'INTEGER').map((c) => c.name).sort());
      const refs = (await env.DB.prepare(`PRAGMA foreign_key_list(${t.name})`).all<{ table: string; from: string }>()).results.filter((r) => r.from !== 'org_id');
      expect(t.refs, t.name).toEqual(Object.fromEntries(refs.map((r) => [r.from, r.table])));
    }
  });
});

describe('a backup, put back', () => {
  it('gives the same brewery, and its papers', async () => {
    const file = await example();
    for (const name of ['stock_movements', 'ac4_returns', 'ac4_movements', 'declarations', 'lot_brews', 'yearly_rates']) expect(file.tables[name].length, name).toBeGreaterThan(0);
    const to = await seedOrg();
    expect(await restore(to, file)).toMatchObject({ status: 200 });

    const again = await backup(to.id, to.admin);
    expect(again.tables).toEqual(file.tables);
    expect({ ...again.brewery, id: 0, createdAt: 0, demoExpiresAt: 0 }).toEqual({ ...file.brewery, id: 0, createdAt: 0, demoExpiresAt: 0 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM restore_rows WHERE org_id = ?').bind(to.id).first()).toEqual({ n: 0 });

    // And it works on: the filed returns are filed, the ledger is closed.
    const returns = await api('GET', `/organizations/${to.id}/excise/returns`, to.admin);
    expect(returns.body.filed.length).toBe(file.tables.ac4_returns.length);
    await expect(env.DB.prepare("UPDATE ac4_returns SET reference = 'x' WHERE org_id = ?").bind(to.id).run()).rejects.toThrow(/return_filed/);
    await expect(env.DB.prepare('DELETE FROM stock_movements WHERE org_id = ?').bind(to.id).run()).rejects.toThrow(/ledger_append_only/);
    expect(await restore(to, file)).toMatchObject({ status: 409, body: { code: 'restore_not_empty' } });
  });

  it('comes in pages, however long the register', async () => {
    const b = await seedBrewery();
    await env.DB.prepare(
      `INSERT INTO documents (id, org_id, kind, number, dated_on) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1203) SELECT ?1 || '-' || i, ?1, 'other', i, ?2 FROM n`
    )
      .bind(b.id, TODAY)
      .run();
    const { documents } = (await backup(b.id, b.admin)).tables;
    expect(documents.map((d) => Number(d[2]))).toEqual(Array.from({ length: 1203 }, (_, i) => i + 1));
  });
});

describe('a backup that cannot be put back', () => {
  it('leaves nothing behind: damaged, incomplete, or against the rules of the register', async () => {
    const file = await example();
    const to = await seedOrg();
    const damaged = async (change: (f: File) => void) => {
      const copy = structuredClone(file);
      change(copy);
      expect(await restore(to, copy)).toMatchObject({ status: 400, body: { code: 'backup_damaged' } });
      expect(await rowsOf(to.id)).toBe(0);
    };
    const column = (table: string, name: string) => TABLES.find((t) => t.name === table)!.columns.indexOf(name);
    await damaged((f) => f.tables.brews[0].pop());
    await damaged((f) => (f.tables.brews[0][column('brews', 'number')] = 'x'));
    await damaged((f) => (f.tables.nothing = [['x']]));
    await damaged((f) => (f.brewery.name = ''));
    // The first delivery gone, or smaller: more was used than there was.
    await damaged((f) => (f.tables.stock_movements[0][column('stock_movements', 'quantity')] = 1));
    await damaged((f) => f.tables.materials.shift());

    // A piece that never arrived.
    const post = (path: string, body: unknown) => api('POST', `/organizations/${to.id}/restore${path}`, to.admin, body);
    await post('', {});
    await post('/rows', { position: 0, table: 'partners', rows: file.tables.partners });
    expect(await post('/finish', { brewery: file.brewery, counts: { partners: file.tables.partners.length, materials: 1 } })).toMatchObject({ status: 400 });
    expect(await rowsOf(to.id)).toBe(0);
    // And after all that, the good one still goes in.
    expect(await restore(to, file)).toMatchObject({ status: 200 });
  });

  it('never touches another brewery on the installation', async () => {
    const other = await seedBrewery();
    await deliver(other, other.malt, 'L1', 1000);
    const file = await backup(other.id, other.admin);
    const to = await seedOrg();
    // Its ids are in use: the same register can't be there twice.
    expect(await restore(to, file)).toMatchObject({ status: 409, body: { code: 'restore_already_here' } });
    // A row of its own that points at the other's.
    const lots = file.tables.material_lots.map((row) => [crypto.randomUUID(), ...row.slice(1)]);
    const empty = Object.fromEntries(TABLES.map((t) => [t.name, [] as Rows]));
    expect(await restore(to, { ...file, tables: { ...empty, material_lots: lots } })).toMatchObject({ status: 400, body: { code: 'backup_damaged' } });
    expect(await rowsOf(to.id)).toBe(0);
  });
});

describe('who, and when', () => {
  it('admins of this brewery only', async () => {
    const b = await seedBrewery();
    const stranger = await seedOrg();
    for (const user of [b.brewer, b.viewer, stranger.admin])
      for (const [method, path] of [['GET', 'backup'], ['GET', 'backup/partners'], ['POST', 'backup/made'], ['POST', 'restore'], ['POST', 'restore/rows'], ['POST', 'restore/finish']])
        expect((await api(method, `/organizations/${b.id}/${path}`, user, method === 'POST' ? {} : undefined)).status, `${method} ${path}`).toBe(403);
    expect((await api('GET', `/organizations/${b.id}/backup/memberships`, b.admin)).status).toBe(404);
  });

  it('a reminder a week after the first entry, and a month after the last backup', async () => {
    const b = await seedBrewery();
    const due = async () => (await b.call('GET', 'tasks')).body.tasks.find((t: { kind: string }) => t.kind === 'backup')?.due;
    await deliver(b, b.malt, 'L1', 1000);
    expect(await due()).toBeUndefined();
    const brew = await planBrew(b);
    await bottle(b, 'P1', [{ brewId: brew, volumeMl: 330_000 }], 1000);
    expect(await due()).toBeUndefined();

    const set = (at: string) => env.DB.prepare('UPDATE organizations SET last_backup_at = ? WHERE id = ?').bind(`${at}T12:00:00.000Z`, b.id).run();
    await set(addDays(TODAY, -29));
    expect(await due()).toBeUndefined();
    await set(addDays(TODAY, -31));
    expect(await due()).toBe(addDays(TODAY, -1));
    expect((await api('POST', `/organizations/${b.id}/backup/made`, b.admin, {})).status).toBe(200);
    expect(await due()).toBeUndefined();
    expect((await api('GET', `/organizations/${b.id}/backup`, b.admin)).body.lastBackupAt).toContain('T');
  });
});

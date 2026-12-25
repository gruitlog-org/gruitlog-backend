// The public demo: an example brewery in one request, and the only one that
// can ever be deleted.
import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { demoRows } from '../src/demo/demo';
import snapshot from '../src/demo/snapshot.json';
import type { Env } from '../src/env';
import worker from '../src/index';
import { api, makeUser, type TestUser } from './helpers';
import { deliver, seedBrewery } from './register-helpers';

const DEMO: Partial<Env> = { ORG_CREATION: 'internal', BOOTSTRAP_API_KEY: 'boot-key', DEMO_INSTALL_URL: 'https://gruitlog.kaboutersoft.be' };
const post = async (path: string, body: unknown = {}, headers: Record<string, string> = { Authorization: 'Bearer boot-key' }, over: Partial<Env> = DEMO) => {
  const res = await worker.fetch(new Request(`https://backend/internal/demo-orgs${path}`, { method: 'POST', headers, body: JSON.stringify(body) }), { ...env, ...over });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
};
async function demoFor(user: TestUser) {
  const made = await post('', { sub: user.sub, email: user.email, locale: 'fr' });
  expect(made, JSON.stringify(made.body)).toMatchObject({ status: 201, body: { created: true } });
  const get = async (path: string) => {
    const res = await api('GET', `/organizations/${made.body.orgId}${path}`, user, undefined, DEMO);
    expect(res.status, path).toBe(200);
    return res.body;
  };
  return { id: made.body.orgId as string, expiresAt: made.body.expiresAt as string, get };
}
const tables = async () => (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%org_id TEXT NOT NULL REFERENCES organizations%'").all<{ name: string }>()).results.map((t) => t.name);
const rowsOf = async (org: string) => {
  let n = 0;
  for (const t of await tables()) n += (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE org_id = ?`).bind(org).first<{ n: number }>())!.n;
  return n;
};

afterEach(() => vi.useRealTimers());

describe('making a demo', () => {
  it('only on the demo installation, with the key, and never through the bff', async () => {
    const who = { sub: 's', email: 's@x.test' };
    for (const over of [{}, { ...DEMO, ORG_CREATION: 'single' }, { ...DEMO, ORG_CREATION: 'admins' }, { ...DEMO, BOOTSTRAP_API_KEY: undefined }]) expect((await post('', who, undefined, over)).status).toBe(404);
    expect((await post('', who, { Authorization: 'Bearer boot-key', 'X-Forwarded-By': 'bff' })).status).toBe(404);
    for (const headers of [{}, { Authorization: 'Bearer nope' }, { Authorization: 'boot-key' }] as Record<string, string>[]) expect((await post('', who, headers)).status).toBe(401);
    expect((await post('', { sub: '', email: 'x' })).status).toBe(400);
  });

  it('is a whole brewery, within the 50 queries of one request', async () => {
    const user = makeUser('Gast');
    const demo = await demoFor(user);
    expect(Date.parse(demo.expiresAt) - Date.now()).toBeGreaterThan(3.9 * 3_600_000);
    expect(await demo.get('')).toMatchObject({ locale: 'fr', demoExpiresAt: demo.expiresAt });
    expect((await demo.get('/brews')).length).toBe(7);
    const lots = await demo.get('/lots?all=1');
    expect(lots.length).toBe(6);
    expect(await demo.get(`/lots/${lots[0].id}`)).toHaveProperty('movements');
    // Something overdue and something for later, and a week to declare.
    const { today, tasks } = (await demo.get('/tasks')) as { today: string; tasks: { kind: string; due: string | null }[] };
    expect(tasks.some((t) => t.due && t.due < today)).toBe(true);
    expect(tasks.some((t) => t.due && t.due > today)).toBe(true);
    const returns = await demo.get('/excise/returns');
    expect(returns.filed.length).toBe(5);
    expect(returns.open.length).toBeGreaterThan(0);
    expect(tasks.some((t) => t.kind === 'details')).toBe(false);
    const memberships = await api('GET', '/organizations/memberships', user, undefined, DEMO);
    expect(memberships.body).toMatchObject({ canCreateOrganization: false, installUrl: 'https://gruitlog.kaboutersoft.be', memberships: [{ id: demo.id, demoExpiresAt: demo.expiresAt }] });
  });

  it('one per person at a time; two people have nothing in common', async () => {
    const [a, b] = [makeUser('A'), makeUser('B')];
    const one = await demoFor(a);
    expect((await post('', { sub: a.sub, email: a.email })).body).toMatchObject({ orgId: one.id, created: false });
    const two = await demoFor(b);
    expect(two.id).not.toBe(one.id);
    expect((await api('GET', `/organizations/${one.id}/brews`, b, undefined, DEMO)).status).toBe(403);
  });

  it('stops at twenty live ones', async () => {
    const add = env.DB.prepare("INSERT INTO organizations (id, name, locale, created_at, created_by_sub, demo_expires_at) VALUES (?, 'x', 'nl', 'x', 'x', '2099-01-01')");
    const ids = Array.from({ length: 20 }, () => crypto.randomUUID());
    await env.DB.batch(ids.map((id) => add.bind(id)));
    expect((await post('', { sub: 'late', email: 'late@x.test' })).body.code).toBe('demo_limit_reached');
    await env.DB.prepare("DELETE FROM organizations WHERE demo_expires_at = '2099-01-01'").run();
  });
});

describe('the example, whatever the day', () => {
  it('moves with whole weeks: nothing recorded in the future, weeks stay weeks', () => {
    for (const now of ['2026-12-21T06:00:00Z', '2026-12-27T20:00:00Z', '2027-01-04T06:00:00Z', '2027-03-28T01:30:00Z', '2028-02-29T12:00:00Z']) {
      const day = now.slice(0, 10);
      const rows = Object.fromEntries(demoRows('org', new Date(now)).map((t) => [t.name, t.rows.map((r) => Object.fromEntries(r.map((v, i) => [t.columns[i], v])))]));
      for (const m of rows.stock_movements) expect(String(m.occurred_on) <= day, `${now}: ${m.occurred_on}`).toBe(true);
      for (const r of rows.brew_readings) expect(String(r.taken_at) <= now).toBe(true);
      for (const w of rows.ac4_returns) {
        expect(new Date(`${w.week_from}T00:00:00Z`).getUTCDay()).toBe(1);
        expect(String(w.filed_on) <= day).toBe(true);
        // The law's own dates don't move.
        expect(w.rules_version).toBe('be-2015-11-01');
        expect(String(w.rules_snapshot)).toContain('1 november 2015');
      }
      expect(JSON.stringify(rows)).not.toMatch(/#\d/);
    }
  });

  it('has a column for every column there is', async () => {
    for (const t of snapshot.tables) {
      const { results } = await env.DB.prepare(`PRAGMA table_info(${t.name})`).all<{ name: string }>();
      expect([...t.columns, 'org_id'].sort(), t.name).toEqual(results.map((c) => c.name).sort());
    }
    // And no table forgotten: memberships and rates are written apart.
    expect([...snapshot.tables.map((t) => t.name), 'memberships', 'yearly_rates', 'restore_rows', 'push_devices', 'mail_reminders'].sort()).toEqual((await tables()).sort());
  });
});

describe('a demo that is over', () => {
  it('goes completely, one per request, and nothing else goes with it', async () => {
    const real = await seedBrewery();
    await deliver(real, real.malt, 'M1', 25000);
    const kept = await rowsOf(real.id);
    const [a, b] = [await demoFor(makeUser('A')), await demoFor(makeUser('B'))];
    expect((await post('/expired')).body.deleted).toBe(0);
    vi.useFakeTimers({ now: Date.now() + 5 * 3_600_000, toFake: ['Date'] });
    let left = 1;
    for (let i = 0; left > 0 && i < 30; i++) {
      const res = await post('/expired');
      expect(res.body.deleted).toBe(1);
      left = res.body.left;
    }
    for (const demo of [a, b]) {
      expect(await rowsOf(demo.id)).toBe(0);
      expect(await env.DB.prepare('SELECT 1 FROM organizations WHERE id = ?').bind(demo.id).first()).toBeNull();
    }
    expect(await rowsOf(real.id)).toBe(kept);
  });

  it('a real brewery can never be deleted, nor made a demo', async () => {
    const real = await seedBrewery();
    await deliver(real, real.malt, 'M1', 25000);
    await expect(env.DB.prepare('DELETE FROM stock_movements WHERE org_id = ?').bind(real.id).run()).rejects.toThrow(/ledger_append_only/);
    await expect(env.DB.prepare("UPDATE organizations SET demo_expires_at = '2020-01-01' WHERE id = ?").bind(real.id).run()).rejects.toThrow(/not_a_demo/);
    // Inside a demo, what is recorded stays as it was as well.
    const demo = await demoFor(makeUser('C'));
    await expect(env.DB.prepare('UPDATE stock_movements SET quantity = 1 WHERE org_id = ?').bind(demo.id).run()).rejects.toThrow(/ledger_append_only/);
  });
});

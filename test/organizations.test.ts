import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { api, identity, makeUser, seedOrg } from './helpers';

describe('who is asking', () => {
  it('nobody without both a sub and an issuer', async () => {
    const user = makeUser('An');
    for (const drop of ['X-User-Sub', 'X-User-Issuer']) {
      const headers = identity(user);
      delete headers[drop];
      expect((await worker.fetch(new Request('https://backend/organizations/memberships', { headers }), env)).status).toBe(401);
    }
  });

  it('the same sub from another issuer is someone else', async () => {
    const org = await seedOrg();
    const twin = { ...org.admin, issuer: 'https://other.test/' };
    expect((await api('GET', `/organizations/${org.id}`, twin)).status).toBe(403);
    expect((await api('GET', '/organizations/memberships', twin)).body.memberships).toEqual([]);
  });

  it("another organisation's member gets the same answer as for one that doesn't exist", async () => {
    const [mine, other] = [await seedOrg(), await seedOrg()];
    const theirs = await api('GET', `/organizations/${other.id}`, mine.admin);
    const nowhere = await api('GET', '/organizations/nope', mine.admin);
    expect(theirs).toEqual(nowhere);
    expect(theirs).toMatchObject({ status: 403, body: { code: 'not_allowed' } });
  });
});

describe('creating the brewery', () => {
  it('an admin of the installation, once: then it is theirs and the door is closed', async () => {
    // An installation of its own: an empty database.
    const DB = env.MIGRATED_DB;
    await DB.batch((JSON.parse(env.TEST_SCHEMA) as string[]).map((sql) => DB.prepare(sql)));
    const over = { DB, ORG_CREATION: 'single' };
    const boss = makeUser('Zoë Łukasz', { email: 'boss@example.test' });
    expect((await api('GET', '/organizations/memberships', boss, undefined, over)).body).toEqual({ memberships: [], canCreateOrganization: true, instanceAdmin: true });

    // Twice at the same moment (a double press): one brewery.
    const both = await Promise.all([api('POST', '/organizations', boss, { name: ' Brouwerij A ', locale: 'fr' }, over), api('POST', '/organizations', boss, { name: 'Brouwerij B' }, over)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 403]);
    const made = both.find((r) => r.status === 201)!.body;
    expect((await api('GET', '/organizations/memberships', boss, undefined, over)).body).toEqual({ memberships: [{ id: made.id, name: made.name, locale: made.locale, role: 'admin', demoExpiresAt: null, practising: true, copyOf: null }], canCreateOrganization: false, instanceAdmin: true });
    expect(await DB.prepare('SELECT (SELECT COUNT(*) FROM organizations) AS o, (SELECT COUNT(*) FROM memberships) AS m').first()).toEqual({ o: 1, m: 1 });
    expect((await api('POST', '/organizations', boss, { name: 'C' }, over)).body.code).toBe('org_creation_disabled');
    await DB.batch(['memberships', 'organizations'].map((t) => DB.prepare(`DELETE FROM ${t}`)));
  });

  it('nobody else: not on the list, marked unverified, no address, or no list at all', async () => {
    const attempt = (user: Parameters<typeof makeUser>[1], over = {}) => api('POST', '/organizations', makeUser('X', user), { name: 'Mine now' }, over);
    for (const [user, over] of [
      [{ email: 'stranger@elsewhere.example' }, {}],
      [{ email: 'boss@example.test.evil' }, {}],
      [{ email: 'x@notmail.test' }, {}],
      [{ email: 'boss@example.test', verified: false }, {}],
      [{ email: '' }, {}],
      [{ email: 'boss@example.test' }, { INSTANCE_ADMIN_EMAILS: '' }],
      [{ email: 'boss@example.test' }, { INSTANCE_ADMIN_EMAILS: undefined }],
    ] as const) {
      expect((await attempt(user, over)).body.code, JSON.stringify([user, over])).toBe('not_instance_admin');
    }
    expect((await attempt({ email: 'boss@example.test', verified: true })).status).toBe(201);
  });

  it('needs a name, of a reasonable length', async () => {
    const user = makeUser('An');
    for (const body of [{}, { name: '  ' }, { name: 5 }, [], 'not json']) expect((await api('POST', '/organizations', user, body)).body.code).toBe('name_required');
    expect((await api('POST', '/organizations', user, { name: 'x'.repeat(201) })).body).toMatchObject({ code: 'text_too_long', error: 'Deze tekst is te lang (hoogstens 200 tekens)', params: { max: 200 } });
  });
});

describe('its settings', () => {
  it('everyone in it reads them, only an admin changes them', async () => {
    const org = await seedOrg();
    for (const user of [org.admin, org.brewer, org.viewer]) expect((await api('GET', `/organizations/${org.id}`, user)).body.name).toBe('Test brewery');
    for (const user of [org.brewer, org.viewer]) expect((await api('PATCH', `/organizations/${org.id}`, user, { name: 'X' })).status).toBe(403);
    const changed = await api('PATCH', `/organizations/${org.id}`, org.admin, { address: ' Dorp 1 ', warehousekeeperNo: 'BE1TEST', paymentMode: 'periodic', locale: 'en' });
    expect(changed.body).toMatchObject({ name: 'Test brewery', address: 'Dorp 1', warehousekeeperNo: 'BE1TEST', warehouseNo: null, paymentMode: 'periodic', locale: 'en' });
    expect((await api('PATCH', `/organizations/${org.id}`, org.admin, { address: '' })).body).toMatchObject({ address: null, warehousekeeperNo: 'BE1TEST' });
  });

  it('refuses what it does not know, and changes nothing then', async () => {
    const org = await seedOrg();
    for (const body of [{}, { name: '' }, { locale: 'de' }, { paymentMode: 'later' }, { address: 5 }, { address: 'x'.repeat(201) }, { created_by_sub: 'me' }]) {
      expect((await api('PATCH', `/organizations/${org.id}`, org.admin, body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
    expect((await api('GET', `/organizations/${org.id}`, org.admin)).body).toMatchObject({ name: 'Test brewery', address: null, locale: 'nl' });
  });
});

describe('anything else', () => {
  it('unknown paths and methods are a 404; a failure tells nothing', async () => {
    const user = makeUser('An');
    for (const [method, path] of [['GET', '/'], ['GET', '/organizations'], ['DELETE', '/organizations/x'], ['PUT', '/organizations/x/members']]) expect((await api(method, path, user)).status, path).toBe(404);
    const broken = await api('GET', '/organizations/x', user, undefined, { DB: { prepare() { throw new Error('secret detail'); } } as unknown as D1Database, D1_QUERY_LIMIT: '' });
    expect(broken).toEqual({ status: 500, body: { error: 'Unexpected error' } });
  });
});

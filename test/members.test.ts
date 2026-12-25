import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetClientAccessCache } from '../src/organizations/client-access';
import { addMember, api, makeUser, seedOrg, type TestOrg } from './helpers';

const invite = (org: TestOrg, email: string, role = 'brewer', over = {}) => api('POST', `/organizations/${org.id}/members`, org.admin, { email, role }, over);
const members = async (org: TestOrg) => (await api('GET', `/organizations/${org.id}/members`, org.admin)).body as { id: string; email: string; role: string; status: string; you: boolean }[];
const idOf = async (org: TestOrg, email: string) => (await members(org)).find((m) => m.email === email)!.id;

describe('invitations', () => {
  it('become a membership at the first sign-in, whatever the case of the address', async () => {
    const org = await seedOrg();
    const bram = makeUser('Bram');
    const invited = await invite(org, ` ${bram.email.toUpperCase()} `);
    expect(invited).toMatchObject({ status: 201, body: { email: bram.email, role: 'brewer', status: 'pending', loginUrl: 'https://gruitlog.test/console' } });
    expect((await api('GET', `/organizations/${org.id}`, bram)).status).toBe(403);
    expect((await api('GET', '/organizations/memberships', { ...bram, email: bram.email.toUpperCase() })).body.memberships).toEqual([{ id: org.id, name: 'Test brewery', locale: 'nl', role: 'brewer', demoExpiresAt: null, practising: false, copyOf: null }]);
    expect((await api('GET', `/organizations/${org.id}`, bram)).status).toBe(200);
  });

  it('are not for an unverified address, nor for another login provider', async () => {
    const org = await seedOrg();
    const bram = makeUser('Bram');
    await invite(org, bram.email);
    for (const thief of [makeUser('T', { email: bram.email, verified: false }), makeUser('T', { email: bram.email, issuer: 'https://other.test/' })]) {
      expect((await api('GET', '/organizations/memberships', thief)).body.memberships).toEqual([]);
    }
    expect((await members(org)).find((m) => m.email === bram.email)!.status).toBe('pending');
  });

  it('a second address of someone who is in already stays an invitation', async () => {
    const org = await seedOrg();
    await invite(org, 'second@example.test', 'admin');
    const answer = await api('GET', '/organizations/memberships', { ...org.brewer, email: 'second@example.test' });
    expect(answer.body.memberships.map((m: { role: string }) => m.role)).toEqual(['brewer']);
  });

  it('once per address, with a real address and role', async () => {
    const org = await seedOrg();
    expect((await invite(org, org.brewer.email.replace('@mail.test', '@example.test'))).status).toBe(201);
    expect((await invite(org, org.brewer.email.replace('@mail.test', '@example.test'))).body.code).toBe('already_member');
    for (const email of ['', 'x', 'a@b', 'a b@c.test', 'a@b.test,c@d.test']) expect((await invite(org, email)).body.code, email).toBe('email_invalid');
    expect((await invite(org, 'ok@example.test', 'owner')).status).toBe(400);
  });

  it('only by an admin; everyone in it sees who is in it', async () => {
    const org = await seedOrg();
    for (const user of [org.brewer, org.viewer]) {
      expect((await api('POST', `/organizations/${org.id}/members`, user, { email: 'x@example.test', role: 'admin' })).status).toBe(403);
      expect((await api('GET', `/organizations/${org.id}/members`, user)).body.find((m: { you: boolean }) => m.you).email).toBe(user.email);
    }
  });
});

describe('roles', () => {
  it('an admin changes and removes others', async () => {
    const org = await seedOrg();
    const id = await idOf(org, org.brewer.email);
    expect((await api('PATCH', `/organizations/${org.id}/members/${id}`, org.admin, { role: 'viewer' })).body.role).toBe('viewer');
    expect((await api('PATCH', `/organizations/${org.id}/members/${id}`, org.brewer, { role: 'admin' })).status).toBe(403);
    expect((await api('DELETE', `/organizations/${org.id}/members/${id}`, org.admin)).status).toBe(200);
    expect((await api('GET', `/organizations/${org.id}`, org.brewer)).status).toBe(403);
    expect((await api('DELETE', `/organizations/${org.id}/members/${id}`, org.admin)).body.code).toBe('member_not_found');
  });

  it("not in another organisation, even knowing the member's id", async () => {
    const [mine, other] = [await seedOrg(), await seedOrg()];
    const id = await idOf(other, other.brewer.email);
    expect((await api('PATCH', `/organizations/${mine.id}/members/${id}`, mine.admin, { role: 'admin' })).status).toBe(404);
    expect((await api('DELETE', `/organizations/${mine.id}/members/${id}`, mine.admin)).status).toBe(404);
    expect((await members(other)).find((m) => m.id === id)!.role).toBe('brewer');
  });

  it('one admin always stays, also when two take each other away at once', async () => {
    const org = await seedOrg();
    const self = await idOf(org, org.admin.email);
    expect((await api('PATCH', `/organizations/${org.id}/members/${self}`, org.admin, { role: 'brewer' })).body.code).toBe('last_admin');
    expect((await api('DELETE', `/organizations/${org.id}/members/${self}`, org.admin)).body.code).toBe('own_membership');

    const second = makeUser('Second');
    const secondId = await addMember(org.id, second, 'admin');
    await Promise.all([api('PATCH', `/organizations/${org.id}/members/${secondId}`, org.admin, { role: 'viewer' }), api('PATCH', `/organizations/${org.id}/members/${self}`, second, { role: 'viewer' })]);
    expect((await members(org)).filter((m) => m.role === 'admin')).toHaveLength(1);
  });
});

describe('a login provider that keeps its own list of who may sign in', () => {
  const ENDPOINT = 'https://issuer.test/clients/self/users';
  const CLIENT = { DEFAULT_IDP_CLIENT_ID: 'the-client', DEFAULT_IDP_CLIENT_SECRET: 's3cret' };
  const told: [string, unknown][] = [];
  function provider(answer = 200, advertise = true) {
    told.length = 0;
    resetClientAccessCache();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith('/openid-configuration')) return Response.json(advertise ? { client_users_endpoint: ENDPOINT } : {});
      expect(request.headers.get('Authorization')).toBe(`Basic ${btoa('the-client:s3cret')}`);
      told.push([request.method, request.method === 'POST' ? ((await request.json()) as { users: unknown }).users : decodeURIComponent(request.url.slice(ENDPOINT.length + 1))]);
      return new Response('{}', { status: answer });
    });
  }
  afterEach(() => vi.restoreAllMocks());

  it('hears who is invited, and who is gone', async () => {
    const org = await seedOrg();
    provider();
    const { body } = await invite(org, 'new@example.test', 'admin', CLIENT);
    expect(told).toEqual([['POST', [{ email: 'new@example.test', role: 'admin' }]]]);
    await api('DELETE', `/organizations/${org.id}/members/${body.id}`, org.admin, undefined, CLIENT);
    expect(told[1]).toEqual(['DELETE', 'new@example.test']);
  });

  it('never stops an invitation when it fails, and is left alone when it keeps no list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const org = await seedOrg();
    provider(500);
    expect((await invite(org, 'a@example.test', 'viewer', CLIENT)).status).toBe(201);
    provider(200, false);
    expect((await invite(org, 'b@example.test', 'viewer', CLIENT)).status).toBe(201);
    expect(told).toEqual([]);
  });
});

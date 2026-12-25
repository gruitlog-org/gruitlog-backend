// Every test makes its own organisation with random ids, so tests never
// depend on each other or on a clean database.
import { env } from 'cloudflare:test';
import worker from '../src/index';
import type { Env } from '../src/env';
import type { OrgRole } from '../src/organizations/types';

export const ISSUER = 'https://issuer.test/';

export interface TestUser {
  sub: string;
  issuer: string;
  name: string;
  email: string;
  verified?: boolean;
}

export function makeUser(label: string, over: Partial<TestUser> = {}): TestUser {
  const sub = `u-${crypto.randomUUID()}`;
  return { sub, issuer: ISSUER, name: label, email: `${sub}@mail.test`, ...over };
}

// The headers gruitlog-bff sets after checking the session.
export const identity = (user: TestUser): Record<string, string> => ({
  'X-User-Sub': user.sub,
  'X-User-Issuer': user.issuer,
  'X-User-Email': user.email,
  'X-User-Name': encodeURIComponent(user.name),
  ...(user.verified === undefined ? {} : { 'X-User-Email-Verified': String(user.verified) }),
});

export interface Answer {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export async function api(method: string, path: string, user: TestUser | null, body?: unknown, over: Partial<Env> = {}): Promise<Answer> {
  const res = await worker.fetch(
    new Request(`https://backend${path}`, { method, headers: { ...(user ? identity(user) : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }),
    { ...env, ...over }
  );
  return { status: res.status, body: await res.json() };
}

export interface TestOrg {
  id: string;
  admin: TestUser;
  brewer: TestUser;
  viewer: TestUser;
}

export async function addMember(orgId: string, user: TestUser, role: OrgRole): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO memberships (id, org_id, user_sub, issuer, invited_email, role, status, invited_at, accepted_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)")
    .bind(id, orgId, user.sub, user.issuer, user.email, role, now, now)
    .run();
  return id;
}

export async function seedOrg(): Promise<TestOrg> {
  const org = { id: `org-${crypto.randomUUID()}`, admin: makeUser('Admin'), brewer: makeUser('Brewer'), viewer: makeUser('Viewer') };
  await env.DB.prepare('INSERT INTO organizations (id, name, created_at, created_by_sub) VALUES (?, ?, ?, ?)').bind(org.id, 'Test brewery', new Date().toISOString(), org.admin.sub).run();
  await addMember(org.id, org.admin, 'admin');
  await addMember(org.id, org.brewer, 'brewer');
  await addMember(org.id, org.viewer, 'viewer');
  return org;
}

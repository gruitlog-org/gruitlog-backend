import type { Env } from '../env';
import { errorJson } from '../errors';
import { json, readBody } from '../http';
import { requireRole } from './auth';
import { syncAddresses } from './client-access';
import { mailInvitation } from './invite-mail';
import { ROLES, type MembershipRow, type OrgRole } from './types';

const toJson = (row: MembershipRow) => ({ id: row.id, email: row.invited_email, role: row.role, status: row.status, invitedAt: row.invited_at, acceptedAt: row.accepted_at });
const isRole = (value: unknown): value is OrgRole => (ROLES as readonly unknown[]).includes(value);
const EMAIL = /^[^@\s,<>"]+@[^@\s,<>"]+\.[^@\s,<>"]+$/;

const getRow = (env: Env, orgId: string, id: string) => env.DB.prepare('SELECT * FROM memberships WHERE id = ? AND org_id = ?').bind(id, orgId).first<MembershipRow>();

// Part of the statement that takes an admin away, so two admins demoting
// each other at the same moment can't leave none.
const NOT_THE_LAST_ADMIN = `(role <> 'admin' OR status <> 'active' OR
  (SELECT COUNT(*) FROM memberships a WHERE a.org_id = memberships.org_id AND a.role = 'admin' AND a.status = 'active') > 1)`;

export async function listMembers(request: Request, env: Env, orgId: string): Promise<Response> {
  const access = await requireRole(request, env, orgId);
  if (access instanceof Response) return access;
  const { results } = await env.DB.prepare('SELECT * FROM memberships WHERE org_id = ? ORDER BY invited_at, id').bind(orgId).all<MembershipRow>();
  return json(results.map((row) => ({ ...toJson(row), you: row.id === access.membership.id })));
}

export async function inviteMember(request: Request, env: Env, orgId: string): Promise<Response> {
  const access = await requireRole(request, env, orgId, ['admin']);
  if (access instanceof Response) return access;
  const body = await readBody(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL.test(email) || email.length > 254) return errorJson('email_invalid', 400);
  if (!isRole(body.role)) return json({ error: 'unknown role' }, 400);

  const id = crypto.randomUUID();
  const { meta } = await env.DB.prepare("INSERT OR IGNORE INTO memberships (id, org_id, invited_email, role, status, invited_at) VALUES (?, ?, ?, ?, 'pending', ?)")
    .bind(id, orgId, email, body.role, new Date().toISOString())
    .run();
  if (!meta.changes) return errorJson('already_member', 409);
  // Before the admin passes the link on, so that it works.
  await syncAddresses(env, [email]);
  // Not mailed (nothing set up, or refused): the admin passes the text on.
  const mailed = await mailInvitation(env, orgId, email, body.role);
  return json({ ...toJson((await getRow(env, orgId, id))!), you: false, loginUrl: `${env.PUBLIC_BASE_URL}/console`, mailed }, 201);
}

// POST members/:id/mail: the invitation once more.
export async function mailAgain(request: Request, env: Env, orgId: string, id: string): Promise<Response> {
  const access = await requireRole(request, env, orgId, ['admin']);
  if (access instanceof Response) return access;
  const row = await getRow(env, orgId, id);
  if (!row || row.status !== 'pending') return errorJson('member_not_found', 404);
  return json({ mailed: await mailInvitation(env, orgId, row.invited_email, row.role) });
}

export async function updateMemberRole(request: Request, env: Env, orgId: string, id: string): Promise<Response> {
  const access = await requireRole(request, env, orgId, ['admin']);
  if (access instanceof Response) return access;
  const { role } = await readBody(request);
  if (!isRole(role)) return json({ error: 'unknown role' }, 400);
  const { meta } = await env.DB.prepare(`UPDATE memberships SET role = ?1 WHERE id = ?2 AND org_id = ?3 AND (?1 = 'admin' OR ${NOT_THE_LAST_ADMIN})`).bind(role, id, orgId).run();
  const row = await getRow(env, orgId, id);
  if (!row) return errorJson('member_not_found', 404);
  if (!meta.changes) return errorJson('last_admin', 409);
  await syncAddresses(env, [row.invited_email]);
  return json({ ...toJson(row), you: row.id === access.membership.id });
}

export async function removeMember(request: Request, env: Env, orgId: string, id: string): Promise<Response> {
  const access = await requireRole(request, env, orgId, ['admin']);
  if (access instanceof Response) return access;
  if (id === access.membership.id) return errorJson('own_membership', 409);
  const row = await getRow(env, orgId, id);
  if (!row) return errorJson('member_not_found', 404);
  const { meta } = await env.DB.prepare(`DELETE FROM memberships WHERE id = ? AND org_id = ? AND ${NOT_THE_LAST_ADMIN}`).bind(id, orgId).run();
  if (!meta.changes) return errorJson('last_admin', 409);
  await syncAddresses(env, [row.invited_email]);
  return json({ ok: true });
}

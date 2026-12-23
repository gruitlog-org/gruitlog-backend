import type { Env } from '../env';
import { errorJson, type ErrorCode } from '../errors';
import { json, readBody } from '../http';
import { isDemoInstallation } from '../demo/demo';
import { extractCaller, requireRole } from './auth';
import { syncAddresses, syncAllMembers } from './client-access';
import { isInstanceAdmin } from './instance-admins';
import { reconcilePendingInvites } from './invite-reconciliation';
import { isLocale } from './locale';
import type { Caller, OrganizationRow, OrgRole } from './types';

const MAX_TEXT = 200;

function toJson(row: OrganizationRow) {
  return {
    id: row.id,
    name: row.name,
    locale: row.locale,
    address: row.address,
    warehousekeeperNo: row.warehousekeeper_no,
    warehouseNo: row.warehouse_no,
    paymentMode: row.payment_mode,
    createdAt: row.created_at,
    demoExpiresAt: row.demo_expires_at,
    practising: row.practising === 1,
    startedOn: row.started_on,
    copyOf: row.copy_of,
  };
}

const severalAllowed = (env: Env) => env.ORG_CREATION?.trim().toLowerCase() === 'admins';
const NONE_YET = 'NOT EXISTS (SELECT 1 FROM organizations)';

// Why this caller may not create an organisation right now, or null.
async function creationRefusal(env: Env, caller: Caller): Promise<ErrorCode | null> {
  if (isDemoInstallation(env)) return 'org_creation_disabled';
  if (!severalAllowed(env)) {
    const row = await env.DB.prepare(`SELECT ${NONE_YET} AS none`).first<{ none: number }>();
    if (!row?.none) return 'org_creation_disabled';
  }
  return isInstanceAdmin(env, caller) ? null : 'not_instance_admin';
}

// GET /organizations/memberships: every organisation the caller belongs to,
// with their role; and whether they may create one. What a screen asks
// first, so an invitation is taken up here.
export async function listMemberships(request: Request, env: Env): Promise<Response> {
  const caller = extractCaller(request);
  if (!caller) return json({ error: 'Unauthorized' }, 401);
  await reconcilePendingInvites(env, caller);
  await syncAllMembers(env);
  const { results } = await env.DB.prepare(
    `SELECT o.id, o.name, o.locale, m.role, o.demo_expires_at AS demoExpiresAt, o.practising, o.copy_of AS copyOf FROM memberships m JOIN organizations o ON o.id = m.org_id
     WHERE m.issuer = ? AND m.user_sub = ? AND m.status = 'active' ORDER BY o.created_at, o.id`
  )
    .bind(caller.issuer, caller.sub)
    .all<{ id: string; name: string; locale: string; role: OrgRole; demoExpiresAt: string | null; practising: number; copyOf: string | null }>();
  return json({ memberships: results.map((m) => ({ ...m, practising: m.practising === 1 })), canCreateOrganization: (await creationRefusal(env, caller)) === null, instanceAdmin: isInstanceAdmin(env, caller), ...(isDemoInstallation(env) ? { installUrl: env.DEMO_INSTALL_URL || null } : {}) });
}

export async function createOrganization(request: Request, env: Env): Promise<Response> {
  const caller = extractCaller(request);
  if (!caller) return json({ error: 'Unauthorized' }, 401);
  const refusal = await creationRefusal(env, caller);
  if (refusal) return errorJson(refusal, 403);

  const body = await readBody(request);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return errorJson('name_required', 400);
  if (name.length > MAX_TEXT) return errorJson('text_too_long', 400, { max: MAX_TEXT });
  const locale = isLocale(body.locale) ? body.locale : 'nl';

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  // "None yet" again as the INSERT's own condition: two first creations at
  // once can't both get through. The membership only follows a written row.
  const [inserted] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO organizations (id, name, locale, created_at, created_by_sub, practising) SELECT ?, ?, ?, ?, ?, 1 WHERE ${severalAllowed(env) ? '1' : NONE_YET}`).bind(id, name, locale, now, caller.sub),
    env.DB.prepare(
      `INSERT INTO memberships (id, org_id, user_sub, issuer, invited_email, role, status, invited_at, accepted_at)
       SELECT ?, id, ?, ?, ?, 'admin', 'active', ?, ? FROM organizations WHERE id = ?`
    ).bind(crypto.randomUUID(), caller.sub, caller.issuer, caller.email, now, now, id),
  ]);
  if (!inserted.meta.changes) return errorJson('org_creation_disabled', 403);
  await syncAddresses(env, [caller.email]);
  return json(toJson((await getRow(env, id))!), 201);
}

const getRow = (env: Env, id: string) => env.DB.prepare('SELECT * FROM organizations WHERE id = ?').bind(id).first<OrganizationRow>();

export async function getOrganization(request: Request, env: Env, orgId: string): Promise<Response> {
  const access = await requireRole(request, env, orgId);
  if (access instanceof Response) return access;
  return json(toJson((await getRow(env, orgId))!));
}

const TEXT_FIELDS = { address: 'address', warehousekeeperNo: 'warehousekeeper_no', warehouseNo: 'warehouse_no' } as const;

// PATCH: only the fields that are there. An empty text clears it.
export async function updateOrganization(request: Request, env: Env, orgId: string): Promise<Response> {
  const access = await requireRole(request, env, orgId, ['admin']);
  if (access instanceof Response) return access;
  const body = await readBody(request);
  const set: [string, string | null][] = [];

  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return errorJson('name_required', 400);
    set.push(['name', name]);
  }
  for (const [field, column] of Object.entries(TEXT_FIELDS)) {
    const value = body[field];
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') return json({ error: `${field} must be a text` }, 400);
    set.push([column, value?.trim() || null]);
  }
  if (set.some(([, value]) => (value?.length ?? 0) > MAX_TEXT)) return errorJson('text_too_long', 400, { max: MAX_TEXT });
  if (body.locale !== undefined) {
    if (!isLocale(body.locale)) return json({ error: 'unknown locale' }, 400);
    set.push(['locale', body.locale]);
  }
  if (body.paymentMode !== undefined) {
    if (body.paymentMode !== 'immediate' && body.paymentMode !== 'periodic') return json({ error: 'unknown paymentMode' }, 400);
    set.push(['payment_mode', body.paymentMode]);
  }
  if (!set.length) return json({ error: 'Nothing to update' }, 400);

  // The column names are this file's own, never the request's.
  await env.DB.prepare(`UPDATE organizations SET ${set.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`)
    .bind(...set.map(([, value]) => value), orgId)
    .run();
  return json(toJson((await getRow(env, orgId))!));
}

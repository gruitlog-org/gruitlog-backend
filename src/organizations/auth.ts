// Who is asking, from the headers gruitlog-bff sets after checking the session
// (it always clears a client's own first). This Worker has no public address
// (workers_dev: false, no routes): only the bff reaches it.
//
// (issuer, sub) together are the identity: a sub alone is only unique within
// the provider that made it.
import type { Env } from '../env';
import { errorJson } from '../errors';
import { json } from '../http';
import { ROLES, type Caller, type MembershipRow, type OrgRole } from './types';

export function extractCaller(request: Request): Caller | null {
  const sub = request.headers.get('X-User-Sub');
  const issuer = request.headers.get('X-User-Issuer');
  if (!sub || !issuer) return null;
  const verified = request.headers.get('X-User-Email-Verified');
  return {
    sub,
    issuer,
    email: (request.headers.get('X-User-Email') ?? '').trim().toLowerCase(),
    name: decoded(request.headers.get('X-User-Name') ?? ''),
    emailVerified: verified === 'true' ? true : verified === 'false' ? false : null,
  };
}

// The bff sends names percent-encoded (a header holds no "Ł").
function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// The caller, with an active membership in this organisation in one of these
// roles; else the answer to give. An organisation that doesn't exist and one
// that isn't yours look the same.
export async function requireRole(request: Request, env: Env, orgId: string, roles: readonly OrgRole[] = ROLES): Promise<{ caller: Caller; membership: MembershipRow } | Response> {
  const caller = extractCaller(request);
  if (!caller) return json({ error: 'Unauthorized' }, 401);
  const membership = await env.DB.prepare("SELECT * FROM memberships WHERE org_id = ? AND issuer = ? AND user_sub = ? AND status = 'active'")
    .bind(orgId, caller.issuer, caller.sub)
    .first<MembershipRow>();
  if (!membership || !roles.includes(membership.role)) return errorJson('not_allowed', 403);
  return { caller, membership };
}

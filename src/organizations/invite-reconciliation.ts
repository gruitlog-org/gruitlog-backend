// An invitation is by e-mail address: nobody's sub is known before they
// first sign in. It becomes a membership the moment its owner shows up, with
// two conditions: they come from this installation's own login provider, and
// that provider didn't mark the address unverified (else anyone who can sign
// up there with someone else's address takes over their invitation).
import type { Env } from '../env';
import type { Caller } from './types';

export async function reconcilePendingInvites(env: Env, caller: Caller): Promise<void> {
  if (!caller.email || caller.emailVerified === false) return;
  if (caller.issuer !== env.DEFAULT_IDP_ISSUER_URL?.trim()) return;
  // Not where this person is a member already (under an earlier address).
  await env.DB.prepare(
    `UPDATE memberships SET user_sub = ?1, issuer = ?2, status = 'active', accepted_at = ?3
     WHERE invited_email = ?4 AND status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = memberships.org_id AND m.issuer = ?2 AND m.user_sub = ?1)`
  )
    .bind(caller.sub, caller.issuer, new Date().toISOString(), caller.email)
    .run();
}

// The installation's own admins (INSTANCE_ADMIN_EMAILS): exact addresses or
// *@domain, case-insensitive. Only they may create an organisation. An empty
// list is nobody, not everybody: anyone the login provider accepts could
// otherwise claim a fresh installation. An address the provider marked
// unverified never counts.
import type { Env } from '../env';
import type { Caller } from './types';

const entries = (env: Env) =>
  (env.INSTANCE_ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes('@'));

export function isInstanceAdmin(env: Env, caller: Pick<Caller, 'email' | 'emailVerified'>): boolean {
  if (caller.emailVerified === false || !caller.email.includes('@')) return false;
  const domain = caller.email.slice(caller.email.lastIndexOf('@') + 1);
  return entries(env).some((e) => (e.startsWith('*@') ? e.slice(2) === domain : e === caller.email));
}

// The exact addresses (a *@domain names nobody in particular).
export function instanceAdminAddresses(env: Env): string[] {
  return entries(env).filter((e) => !e.startsWith('*@'));
}

import type { Env } from '../env';
import { testMail } from './invite-mail';
import { inviteMember, listMembers, mailAgain, removeMember, updateMemberRole } from './members';
import { createOrganization, getOrganization, listMemberships, updateOrganization } from './organizations';

// Every /organizations path; null for anything else.
export async function dispatchOrganizationsRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const { method } = request;
  if (pathname === '/organizations') return method === 'POST' ? createOrganization(request, env) : null;
  // Before the ids below: these are not one.
  if (pathname === '/organizations/mail-test') return method === 'POST' ? testMail(request, env) : null;
  if (pathname === '/organizations/memberships') return method === 'GET' ? listMemberships(request, env) : null;

  const org = pathname.match(/^\/organizations\/([^/]+)$/);
  if (org) {
    if (method === 'GET') return getOrganization(request, env, org[1]);
    if (method === 'PATCH') return updateOrganization(request, env, org[1]);
    return null;
  }
  const members = pathname.match(/^\/organizations\/([^/]+)\/members$/);
  if (members) {
    if (method === 'GET') return listMembers(request, env, members[1]);
    if (method === 'POST') return inviteMember(request, env, members[1]);
    return null;
  }
  const again = pathname.match(/^\/organizations\/([^/]+)\/members\/([^/]+)\/mail$/);
  if (again) return method === 'POST' ? mailAgain(request, env, again[1], again[2]) : null;
  const member = pathname.match(/^\/organizations\/([^/]+)\/members\/([^/]+)$/);
  if (member) {
    if (method === 'PATCH') return updateMemberRole(request, env, member[1], member[2]);
    if (method === 'DELETE') return removeMember(request, env, member[1], member[2]);
  }
  return null;
}

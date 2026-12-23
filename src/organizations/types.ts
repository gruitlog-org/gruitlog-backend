export const ROLES = ['admin', 'brewer', 'viewer'] as const;
export type OrgRole = (typeof ROLES)[number];

export interface Caller {
  sub: string;
  issuer: string;
  email: string; // lower case
  name: string;
  // As the login provider said; null when it said nothing.
  emailVerified: boolean | null;
}

export interface OrganizationRow {
  id: string;
  name: string;
  locale: string;
  address: string | null;
  warehousekeeper_no: string | null;
  warehouse_no: string | null;
  payment_mode: 'immediate' | 'periodic';
  created_at: string;
  created_by_sub: string;
  // A demo brewery only: when it goes.
  demo_expires_at: string | null;
  // 1: trying it out, and the register can still be wiped (src/practice).
  practising: number;
  started_on: string | null;
  // Of which brewery this is a copy to practise in (practice/copy.ts).
  copy_of: string | null;
  first_brew_no: number;
}

export interface MembershipRow {
  id: string;
  org_id: string;
  user_sub: string | null;
  issuer: string | null;
  invited_email: string;
  role: OrgRole;
  status: 'pending' | 'active';
  invited_at: string;
  accepted_at: string | null;
}

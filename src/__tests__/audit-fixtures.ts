import type { AuditPolicy, AuditTable, RoleGrants } from '../cli/audit/types.js';

const none: RoleGrants = { select: false, insert: false, update: false, delete: false };
const full: RoleGrants = { select: true, insert: true, update: true, delete: true };

export function table(over: Partial<AuditTable> & { name: string }): AuditTable {
  return {
    schema: 'public',
    rlsEnabled: true,
    rlsForced: true,
    grants: { anon: { ...none }, authenticated: { ...full } },
    policies: [],
    ...over,
  };
}

export function policy(over: Partial<AuditPolicy> & { name: string }): AuditPolicy {
  return { cmd: 'ALL', roles: ['public'], permissive: true, using: null, withCheck: null, ...over };
}

export const UID = '( SELECT auth.uid() AS uid)';
export { full as FULL_GRANTS, none as NO_GRANTS };

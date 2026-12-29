// ============================================
// AccessNexus - SaaS teams example: access tests
// Who can and cannot do what, proven against the schema without a database:
//
//   npx accessnexus simulate            # exit 1 when an expectation fails (CI gate)
//
// `rows` is what exists (here: who belongs to which org); every test is one API
// request by one user on one row.
// ============================================

import { defineAccessTests } from 'accessnexus';
import schema from './accessnexus.schema';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ALICE = id(1); // owner of org A
const BOB = id(2); // admin of org A
const CAROL = id(3); // member of org A
const DAVE = id(4); // viewer of org A
const ERIN = id(5); // owner of org B: the outsider
const FRANK = id(6); // invited to org A, not a member yet

const ORG_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ORG_B = 'bbbbbbbb-0000-4000-8000-000000000002';

const carolTask = { org_id: ORG_A, user_id: CAROL, title: 'Ship it' };
const bobTask = { org_id: ORG_A, user_id: BOB, title: 'Review it' };
const siteProject = { org_id: ORG_A, created_by: CAROL, name: 'Site' };
const carolMembership = { org_id: ORG_A, user_id: CAROL, role: 'member' };
const aliceMembership = { org_id: ORG_A, user_id: ALICE, role: 'owner' };
const frankInvite = { org_id: ORG_A, email: 'frank@example.com', role: 'member', invited_by: ALICE };

export default defineAccessTests(schema, {
  users: {
    alice: { id: ALICE },
    bob: { id: BOB },
    carol: { id: CAROL },
    dave: { id: DAVE },
    erin: { id: ERIN },
    frank: { id: FRANK, email: 'frank@example.com' },
  },
  rows: {
    org_members: [
      aliceMembership,
      { org_id: ORG_A, user_id: BOB, role: 'admin' },
      carolMembership,
      { org_id: ORG_A, user_id: DAVE, role: 'viewer' },
      { org_id: ORG_B, user_id: ERIN, role: 'owner' },
    ],
  },
  tests: [
    // Tenant isolation: another org's owner and a visitor see nothing of org A.
    { name: 'members read tasks of their org', as: ['alice', 'bob', 'carol', 'dave'], op: 'select', table: 'tasks', row: carolTask, expect: 'allow' },
    { name: 'outsiders cannot read tasks', as: ['erin', 'frank', 'anon'], op: 'select', table: 'tasks', row: carolTask, expect: 'deny' },
    { name: 'outsiders cannot read projects', as: ['erin', 'anon'], op: 'select', table: 'projects', row: siteProject, expect: 'deny' },
    { name: 'outsiders cannot read the member list', as: ['erin', 'anon'], op: 'select', table: 'org_members', row: carolMembership, expect: 'deny' },
    { name: 'co-members see each other\'s profile', as: 'dave', op: 'select', table: 'profiles', row: { id: ALICE }, expect: 'allow' },
    { name: 'strangers do not see profiles', as: ['erin', 'anon'], op: 'select', table: 'profiles', row: { id: ALICE }, expect: 'deny' },

    // Roles inside the org.
    { name: 'a member creates a task as themselves', as: 'carol', op: 'insert', table: 'tasks', row: carolTask, expect: 'allow' },
    { name: 'a viewer cannot create tasks', as: 'dave', op: 'insert', table: 'tasks', row: { ...carolTask, user_id: DAVE }, expect: 'deny' },
    { name: 'nobody creates a task in someone else\'s name', as: 'carol', op: 'insert', table: 'tasks', row: bobTask, expect: 'deny' },
    { name: 'nobody creates a task in another org', as: 'erin', op: 'insert', table: 'tasks', row: { ...carolTask, user_id: ERIN }, expect: 'deny' },
    { name: 'a member edits a task', as: 'carol', op: 'update', table: 'tasks', row: bobTask, changes: { title: 'Reviewed' }, expect: 'allow' },
    { name: 'a viewer cannot edit a task', as: 'dave', op: 'update', table: 'tasks', row: bobTask, changes: { title: 'Hacked' }, expect: 'deny' },
    { name: 'a task cannot be moved to another org', as: 'alice', op: 'update', table: 'tasks', row: carolTask, changes: { org_id: ORG_B }, expect: 'deny' },
    { name: 'a member deletes their own task', as: 'carol', op: 'delete', table: 'tasks', row: carolTask, expect: 'allow' },
    { name: 'a member cannot delete someone else\'s task', as: 'carol', op: 'delete', table: 'tasks', row: bobTask, expect: 'deny' },
    { name: 'admins delete any task', as: ['alice', 'bob'], op: 'delete', table: 'tasks', row: carolTask, expect: 'allow' },
    { name: 'only owners and admins delete projects', as: ['carol', 'dave', 'erin'], op: 'delete', table: 'projects', row: siteProject, expect: 'deny' },

    // Memberships: no self-service, and an admin never touches an owner.
    { name: 'nobody inserts a membership directly', as: ['alice', 'erin', 'frank'], op: 'insert', table: 'org_members', row: { org_id: ORG_A, user_id: FRANK, role: 'owner' }, expect: 'deny' },
    { name: 'an admin cannot demote the owner', as: 'bob', op: 'update', table: 'org_members', row: aliceMembership, changes: { role: 'viewer' }, expect: 'deny' },
    { name: 'an admin cannot promote a member to admin', as: 'bob', op: 'update', table: 'org_members', row: carolMembership, changes: { role: 'admin' }, expect: 'deny' },
    { name: 'a member cannot promote themselves', as: 'carol', op: 'update', table: 'org_members', row: carolMembership, changes: { role: 'owner' }, expect: 'deny' },
    { name: 'a membership cannot be moved to another org', as: 'alice', op: 'update', table: 'org_members', row: carolMembership, changes: { org_id: ORG_B }, expect: 'deny' },

    // The org itself.
    { name: 'only the owner deletes the org', as: ['bob', 'carol', 'erin'], op: 'delete', table: 'orgs', row: { id: ORG_A, created_by: ALICE, name: 'Org A' }, expect: 'deny' },
    { name: 'anyone signed in creates an org as themselves', as: 'frank', op: 'insert', table: 'orgs', row: { id: ORG_B, created_by: FRANK, name: 'New' }, expect: 'allow' },
    { name: 'nobody creates an org in someone else\'s name', as: 'frank', op: 'insert', table: 'orgs', row: { id: ORG_B, created_by: ALICE, name: 'New' }, expect: 'deny' },

    // Invitations: the invitee reads their own, by the e-mail in their token.
    { name: 'the invitee reads their invitation', as: 'frank', op: 'select', table: 'invitations', row: frankInvite, expect: 'allow' },
    { name: 'other outsiders cannot read it', as: ['erin', 'anon'], op: 'select', table: 'invitations', row: frankInvite, expect: 'deny' },
  ],
});

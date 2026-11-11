import { describe, expect, it } from 'vitest';
import { classifyExpression } from '../cli/audit/classify.js';

const kind = (s: string | null) => classifyExpression(s).kind;

describe('classifyExpression', () => {
  it('detects public true', () => {
    expect(kind('true')).toBe('public');
    expect(kind('(true)')).toBe('public');
  });
  it('detects owner match in both orders and with wrapped uid', () => {
    expect(kind('(user_id = ( SELECT auth.uid() AS uid))')).toBe('owner');
    expect(kind('(auth.uid() = owner_id)')).toBe('owner');
    expect(kind('((id)::uuid = auth.uid())')).toBe('owner');
  });
  it('detects any signed-in user', () => {
    expect(kind('(auth.uid() IS NOT NULL)')).toBe('authenticated');
    expect(kind("(auth.role() = 'authenticated'::text)")).toBe('authenticated');
  });
  it('detects tenant membership', () => {
    expect(kind('(EXISTS ( SELECT 1 FROM members m WHERE m.org_id = t.org_id AND m.user_id = auth.uid()))')).toBe('tenant');
    expect(kind('is_member_of(org_id, auth.uid())')).toBe('tenant');
  });
  it('detects role checks', () => {
    expect(kind("((auth.jwt() ->> 'role') = 'admin')")).toBe('role');
    expect(kind("has_role('admin')")).toBe('role');
  });
  it('never calls unknown expressions safe', () => {
    expect(kind("(current_setting('app.x') = 'y')")).toBe('unclassified');
    expect(kind('(status = published)')).toBe('unclassified');
    expect(kind(null)).toBe('unclassified');
    expect(kind('   ')).toBe('unclassified');
  });
  it('treats false as no access', () => {
    expect(kind('false')).toBe('none');
  });
  it('OR takes the widest branch, unclassified wins', () => {
    expect(kind('(user_id = auth.uid()) OR true')).toBe('public');
    expect(kind('(user_id = auth.uid()) OR (weird_fn(x))')).toBe('unclassified');
  });
  it('AND takes the narrowest known branch', () => {
    expect(kind('(auth.uid() IS NOT NULL) AND (user_id = auth.uid())')).toBe('owner');
    expect(kind('(user_id = auth.uid()) AND weird_fn(x)')).toBe('owner');
    expect(kind('weird_fn(x) AND other_fn(y)')).toBe('unclassified');
  });
  it('does not split on keywords inside quotes or parentheses', () => {
    expect(kind("(name = 'a or b')")).toBe('filtered'); // one comparison, not split on the quoted or
    expect(kind('(x = 1 OR true) AND auth.uid() IS NOT NULL')).toBe('authenticated');
  });
  it('never classifies negated expressions as a known scope', () => {
    expect(kind('NOT (user_id = auth.uid())')).toBe('unclassified');
    expect(kind('NOT EXISTS (SELECT 1 FROM m WHERE m.u = auth.uid())')).toBe('unclassified');
  });
});


describe('classifyExpression: pg_policies shapes from a real project', () => {
  it('generated membership helpers are tenant; unknown functions are not', () => {
    expect(kind('( SELECT accessnexus_tasks_belongs_to_1_fn(tasks.org_id) AS accessnexus_tasks_belongs_to_1_fn)')).toBe('tenant');
    expect(kind('( SELECT accessnexus_orgs_shares_tenant_2_fn(orgs.id) AS accessnexus_orgs_shares_tenant_2_fn)')).toBe('tenant');
    expect(kind('( SELECT my_custom_fn(tasks.org_id) AS my_custom_fn)')).toBe('unclassified');
    expect(kind('( SELECT accessnexus_tasks_belongs_to_x_fn(tasks.org_id) AS f)')).toBe('unclassified');
  });
  it('wrapped uid comparisons are owner, auth.uid() IS NOT NULL is authenticated', () => {
    for (const col of ['created_by', 'user_id', 'invited_by', 'id']) {
      expect(kind(`(( SELECT auth.uid() AS uid) = ${col})`)).toBe('owner');
    }
    expect(kind('( SELECT auth.uid() AS uid) IS NOT NULL')).toBe('authenticated');
  });
  it('jwt email match is owner', () => {
    expect(kind("(email = lower(((SELECT auth.jwt() AS jwt) ->> 'email'::text)))")).toBe('owner');
    expect(kind("(email = lower(((SELECT auth.jwt() AS jwt) ->> 'email')))")).toBe('owner');
    expect(kind("(email = ((SELECT auth.jwt() AS jwt) ->> 'name'))")).toBe('role');
  });
  it('membership subquery join is tenant', () => {
    expect(kind('(id IN ( SELECT them.org_id FROM (org_members me JOIN org_members them ON ((me.org_id = them.org_id))) WHERE (me.user_id = ( SELECT auth.uid() AS uid))))')).toBe('tenant');
  });
  it('OR widest wins, AND narrows, negation stays unclassified', () => {
    expect(kind('((( SELECT auth.uid() AS uid) = created_by) OR ( SELECT accessnexus_tasks_belongs_to_1_fn(tasks.org_id) AS x))')).toBe('tenant');
    expect(kind('(( SELECT auth.uid() AS uid) IS NOT NULL) AND (created_by = ( SELECT auth.uid() AS uid))')).toBe('owner');
    expect(kind('(NOT (created_by = ( SELECT auth.uid() AS uid)))')).toBe('unclassified');
    expect(kind('(weird_fn(x) OR true)')).toBe('public');
  });
});

describe('classifyExpression: scalar subquery equality to the caller id', () => {
  const sub = '( SELECT customers.id FROM customers WHERE (customers.auth_id = auth.uid()))';
  it('column = (SELECT id FROM profile WHERE auth_id = auth.uid()) is owner', () => {
    expect(kind(`(customer_id = ${sub})`)).toBe('owner');
    expect(kind(`(customer_id IS NOT NULL) AND (customer_id = ${sub})`)).toBe('owner');
    expect(kind(`((customer_id IS NOT NULL) AND (customer_id = ${sub}))`)).toBe('owner');
    expect(kind('(customer_id = ( SELECT customers.id FROM customers WHERE ((customers.auth_id = ( SELECT auth.uid() AS uid)) AND (customers.active = true))))')).toBe('owner');
    expect(kind("(customer_id = ( SELECT c.id FROM customers c WHERE ((c.status)::text = 'active'::text) AND (c.auth_id = auth.uid())))")).toBe('owner');
  });
  it('a membership-looking table or column stays tenant', () => {
    expect(kind('(account_id = ( SELECT account_members.account_id FROM account_members WHERE (account_members.user_id = auth.uid())))')).toBe('tenant');
    expect(kind('(account_id = ( SELECT customers.account_id FROM customers WHERE (customers.auth_id = auth.uid())))')).toBe('tenant');
  });
  it.each([
    ['OR with true', '(customer_id = ( SELECT customers.id FROM customers WHERE ((customers.auth_id = auth.uid()) OR true)))'],
    ['OR with another column', '(customer_id = ( SELECT customers.id FROM customers WHERE ((customers.auth_id = auth.uid()) OR (customers.is_admin = true))))'],
    ['unknown function in WHERE', '(customer_id = ( SELECT customers.id FROM customers WHERE ((customers.auth_id = auth.uid()) AND is_vip(customers.id))))'],
    ['two tables', '(customer_id = ( SELECT customers.id FROM customers, orders WHERE (customers.auth_id = auth.uid())))'],
    ['join', '(customer_id = ( SELECT customers.id FROM customers JOIN orders ON (orders.customer_id = customers.id) WHERE (customers.auth_id = auth.uid())))'],
    ['NOT', '(customer_id = ( SELECT customers.id FROM customers WHERE (NOT (customers.auth_id = auth.uid()))))'],
    ['inequality', '(customer_id = ( SELECT customers.id FROM customers WHERE (customers.auth_id <> auth.uid())))'],
    ['no auth.uid() equality', "(customer_id = ( SELECT customers.id FROM customers WHERE (customers.status = 'active'::text)))"],
    ['two uid equalities', '(customer_id = ( SELECT customers.id FROM customers WHERE ((customers.auth_id = auth.uid()) AND (customers.created_by = auth.uid()))))'],
    ['nested subquery', '(customer_id = ( SELECT customers.id FROM customers WHERE (customers.auth_id = ( SELECT other.id FROM other))))'],
    ['no WHERE', '(customer_id = ( SELECT customers.id FROM customers))'],
    ['subquery plus extra term', '(customer_id = ( SELECT customers.id FROM customers WHERE (customers.auth_id = auth.uid())) + 1)'],
  ])('%s stays unclassified', (_n, e) => expect(kind(e)).toBe('unclassified'));
  it('an OR branch that is always true makes the whole policy public', () => {
    expect(kind(`((customer_id = ${sub}) OR true)`)).toBe('public');
  });
});

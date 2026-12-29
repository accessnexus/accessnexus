// ============================================
// AccessNexus - Policy role targeting
// Which Postgres role a generated policy is granted TO. One source of truth for
// the SQL generator and the access simulator: they must never disagree.
// ============================================

import type { PolicyOperation, PolicyRule } from '../types/policy.js';

/**
 * Postgres role a policy is granted `TO`. The predicate always decides; the
 * role is defense in depth, so it is `authenticated` unless anonymous
 * visitors are meant to pass:
 * - `select`: `public` when some branch can be true without a signed-in user
 *   (`policy.public()`, `policy.custom(...)`, a column-to-column
 *   `matchesField`), so `any([custom('published'), isOwner(...)])` really is
 *   readable by anon;
 * - writes: `public` only when an explicit `policy.public()` decides it.
 */
export function policyRoleFor(op: PolicyOperation, rule: PolicyRule): 'public' | 'authenticated' {
  const anon = op === 'select' ? anonMayRead(rule) : anonMayWrite(rule);
  return anon ? 'public' : 'authenticated';
}

/** Can this rule (as a USING clause) be true for a request without a user? */
export function anonMayRead(rule: PolicyRule): boolean {
  switch (rule.kind) {
    case 'public':
    case 'custom':
      return true;
    case 'matches_field': {
      const r = rule as any;
      return !/\bauth\./i.test(String(r.fieldA)) && !/\bauth\./i.test(String(r.fieldB));
    }
    case 'any':
      return (rule as any).rules.some((r: PolicyRule) => anonMayRead(r));
    case 'all':
      return (rule as any).rules.every((r: PolicyRule) => anonMayRead(r));
    case 'with_check':
      return anonMayRead((rule as any).using);
    default:
      return false;
  }
}

/** Does an explicit `policy.public()` let a request without a user write? */
export function anonMayWrite(rule: PolicyRule): boolean {
  switch (rule.kind) {
    case 'public':
      return true;
    case 'any':
      return (rule as any).rules.some((r: PolicyRule) => anonMayWrite(r));
    case 'all': {
      // An explicit public() branch, and no branch that needs a signed-in user.
      const rules = (rule as any).rules as PolicyRule[];
      return rules.some((r) => anonMayWrite(r)) && rules.every((r) => anonMayRead(r));
    }
    case 'with_check': {
      const wc = rule as any;
      return anonMayWrite(wc.using) && anonMayRead(wc.check);
    }
    default:
      return false;
  }
}

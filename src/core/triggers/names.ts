// ============================================
// AccessNexus - Trigger names
// The suffixes of the generated function/trigger names. One source of truth for
// the SQL generator and the duplicate check: they must never disagree, or the
// check rejects valid schemas or lets one trigger silently replace another.
// ============================================

import type { TriggerRule } from '../types/triggers.js';

/**
 * Suffixes of the triggers a rule generates on its table:
 * `<prefix>_<table>_<suffix>` (trigger) and `<prefix>_<table>_<suffix>_fn`
 * (function). Empty for a rule without a usable name (reported elsewhere).
 */
export function triggerSuffixes(rule: TriggerRule): string[] {
  const r = rule as any;
  switch (rule.kind) {
    case 'soft_delete':
      return ['soft_delete', 'soft_delete_guard'];
    case 'custom':
      return typeof r.name === 'string' ? [r.name] : [];
    case 'keep_at_least_one':
      return [r.name ?? `keep_${r.column}_${String(r.value).replace(/[^a-z0-9_]/gi, '_').toLowerCase()}`];
    case 'same_tenant':
    case 'member_of_tenant':
      return [r.name ?? `${rule.kind}_${r.column}`];
    case 'lock_columns':
    case 'on_auth_user_created':
      return [r.name ?? rule.kind];
    default:
      return [rule.kind];
  }
}

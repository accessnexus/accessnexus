/**
 * Pure check for columns users should not set on rows they may write. RLS decides which ROWS a user
 * reaches, never which COLUMNS: "users edit their own profile" also lets them edit `role` or `is_admin`.
 */
import { stripSql } from './functions.js';
import { commandScope, qualifiedName } from './matrix.js';
import type { AuditTable, AuditTrigger, Finding, Severity } from './types.js';

const PRIVILEGE = /^((user|app|account|member|org|team|global|system)_)?(roles?|permissions?|access_level|privileges?)$|^(is_)?(admin|super_?(admin|user)|staff|moderator|owner)$/i;
const BILLING = /^(is_)?(beta|premium|pro|paid|vip|subscriber)$|^(subscription|billing|payment|plan|trial)_(status|tier|plan|type|level|end|ends_at|end_date|expires_at|until)$|^(plan|plan_id|tier|active_subscription_id|stripe_\w+)$/i;
const VALUE = /^(credits?|credit_balance|wallet_balance|quota|(is_)?verified|kyc_status|(is_)?approved)$/i;

function sensitivity(column: string): Severity | null {
  if (PRIVILEGE.test(column) || BILLING.test(column)) return 'high';
  return VALUE.test(column) ? 'medium' : null;
}

type Guard = 'guarded' | 'mentioned' | 'none';

/** Does a BEFORE trigger refuse or reset a change to `column`? Text match: a mention alone needs a review. */
export function triggerGuard(triggers: AuditTrigger[], op: 'insert' | 'update', column: string): Guard {
  let result: Guard = 'none';
  const col = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const t of triggers) {
    if (!t.events.includes(op)) continue;
    const body = stripSql(t.body);
    const isNew = `\\bnew\\s*\\.\\s*"?${col}"?(?!\\w)`;
    const reset = new RegExp(`${isNew}\\s*:?=\\s*(old\\s*\\.\\s*"?${col}"?|'[^']*'|false|null|0)\\s*(::[\\w.]+)?\\s*;`, 'i').test(body);
    const refuses = new RegExp(`\\bif\\b((?!\\bthen\\b)[^;])*${isNew}((?!\\bthen\\b)[^;])*\\bthen\\s+raise\\s+exception`, 'i').test(body);
    // trigger.lockColumns({ except: [...] }): everything but the listed columns is locked.
    const except = /to_jsonb\s*\(\s*new\s*\)\s*-\s*array\s*\[([^\]]*)\]/i.exec(body);
    const lockedByDefault = except !== null && /raise\s+exception/i.test(body) && !new RegExp(`'${col}'`, 'i').test(except[1]!);
    // WHEN (NEW.role IS DISTINCT FROM OLD.role) with a body that always raises.
    const inWhen = new RegExp(isNew, 'i').test(t.when ?? '');
    const whenRefuses = inWhen && /raise\s+exception/i.test(body) && !/\bif\b/i.test(body);
    if (reset || refuses || lockedByDefault || whenRefuses) return 'guarded';
    if (inWhen || new RegExp(isNew, 'i').test(body)) result = 'mentioned';
  }
  return result;
}

/** At most one finding per table and certainty: `high`/`medium` when nothing guards the column, `review` when something may. */
export function columnFindings(table: AuditTable): Finding[] {
  if (!table.columns || !table.rlsEnabled) return [];
  const open: Array<{ name: string; ops: string[]; severity: Severity }> = [];
  const review: typeof open = [];
  for (const column of table.columns) {
    const severity = sensitivity(column.name);
    if (severity === null) continue;
    const sure: string[] = [];
    const unsure: string[] = [];
    for (const op of ['insert', 'update'] as const) {
      if (!column.writable[op]) continue;
      const scope = commandScope(table, 'authenticated', op);
      if (scope === 'none') continue;
      const guard = triggerGuard(table.triggers ?? [], op, column.name);
      if (guard === 'guarded') continue;
      const inCheck = table.policies.some((p) => (p.cmd === 'ALL' || p.cmd.toLowerCase() === op)
        && new RegExp(`(?<![\\w])${column.name}(?!\\w)`, 'i').test(p.withCheck ?? ''));
      // A tenant or unclassified rule may be limited to admins: the audit cannot tell, so it asks.
      if (guard === 'mentioned' || inCheck || scope === 'tenant' || scope === 'unclassified') unsure.push(op);
      else sure.push(op);
    }
    if (sure.length > 0) open.push({ name: column.name, ops: sure, severity });
    else if (unsure.length > 0) review.push({ name: column.name, ops: unsure, severity });
  }
  const list = (cols: typeof open) => cols.map((c) => `${c.name} (${c.ops.join(', ')})`).join(', ');
  const fix = 'Lock them with a BEFORE trigger (trigger.lockColumns in AccessNexus) or REVOKE UPDATE / INSERT on the table and GRANT only the editable columns; write these from the server.';
  const out: Finding[] = [];
  if (open.length > 0) {
    out.push({
      id: 'SENSITIVE_COLUMN_WRITABLE',
      severity: open.some((c) => c.severity === 'high') ? 'high' : 'medium',
      table: qualifiedName(table),
      message: `A signed-in user can set these columns on rows they may write: ${list(open)}. RLS limits rows, not columns, so a user could change their own role, plan or status through the API.`,
      remediation: fix,
      columns: open.map((c) => c.name),
    });
  }
  if (review.length > 0) {
    out.push({
      id: 'SENSITIVE_COLUMN_REVIEW',
      severity: 'review',
      table: qualifiedName(table),
      message: `Check who can set these columns: ${list(review)}. A trigger, a WITH CHECK or a team-level rule may limit them, and the audit cannot confirm it.`,
      remediation: fix,
      columns: review.map((c) => c.name),
    });
  }
  return out;
}

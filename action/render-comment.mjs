// Renders the markdown PR comment for `accessnexus audit diff --json` output.
// Plain Node (no dependencies): used by the composite action in ../action.yml.
// Input: the JSON object printed by `audit diff --json` (also present when it exits 1).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MARKER = '<!-- accessnexus-audit-diff -->';

// Names come from a database the PR author controls: neutralize anything that could break out of
// the code span or ping/link (backticks, angle brackets, @, table pipes, newlines).
const cell = (s) => String(s).replace(/[`<>@]/g, '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function renderComment(diff) {
  const s = diff.summary ?? {};
  const out = [MARKER, '### AccessNexus access diff', ''];
  if (diff.failed) {
    out.push('**Access was widened or a new critical finding appeared.** Review the changes below, or run the check with `allow-widening: true` if this is intended.');
  } else if (diff.widened || diff.newCritical > 0) {
    out.push('Access was widened, but `allow-widening` is on, so this check does not fail.');
  } else {
    out.push('No widening of access.');
  }
  out.push('', `${s.widened ?? 0} widened, ${s.narrowed ?? 0} narrowed, ${s.tablesAdded ?? 0} table(s) added, ${s.tablesRemoved ?? 0} removed, ${s.rlsDisabled ?? 0} RLS turned off, ${s.newFindings ?? 0} new finding(s), ${s.resolvedFindings ?? 0} resolved.`, '');

  if (diff.scopeChanges?.length) {
    out.push('| Change | Table | Role | Operation | From | To |', '| --- | --- | --- | --- | --- | --- |');
    for (const c of diff.scopeChanges) {
      out.push(`| ${c.change === 'widened' ? '**widened**' : 'narrowed'} | \`${cell(c.table)}\` | ${cell(c.role)} | ${cell(c.operation)} | ${cell(c.from)} | ${cell(c.to)} |`);
    }
    out.push('');
  }
  const bullets = [];
  for (const t of diff.rlsDisabled ?? []) bullets.push(`- **RLS turned off:** \`${cell(t)}\``);
  for (const t of diff.tablesAdded ?? []) bullets.push(`- New table \`${cell(t.table)}\`${t.exposed ? ' (**exposed**: `all`/`unclassified` access)' : ''}`);
  for (const t of diff.tablesRemoved ?? []) bullets.push(`- Removed table \`${cell(t)}\``);
  for (const f of diff.newFindings ?? []) bullets.push(`- New finding [${cell(f.severity)}] \`${cell(f.id)}\` on \`${cell(f.table)}\``);
  for (const f of diff.resolvedFindings ?? []) bullets.push(`- Resolved [${cell(f.severity)}] \`${cell(f.id)}\` on \`${cell(f.table)}\``);
  if (bullets.length) out.push(...bullets, '');

  out.push('<sub>Heuristic, read-only catalog audit: scopes are an estimate, and `unclassified` means "verify by hand", never "safe". No row data is read.</sub>');
  return `${out.join('\n')}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node render-comment.mjs <diff.json>');
    process.exit(2);
  }
  process.stdout.write(renderComment(JSON.parse(readFileSync(file, 'utf8'))));
}

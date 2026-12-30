/** Pure check of the Storage policies (storage.objects): who can upload, replace, delete or list files. */
import { classifyExpression } from './classify.js';
import { compactExpression } from './findings.js';
import { commandScope, policyApplies, policyScope } from './matrix.js';
import { AUDIT_ROLES, type AuditPolicy, type AuditRole, type AuditTable, type Command, type Finding, type Scope, type Severity } from './types.js';

/** `(storage.foldername(name))[1] = auth.uid()::text`, the documented "own folder" rule, in either order. */
const OWN_FOLDER = /auth\.uid\(\)[^=]*=\s*\(?\s*\(?storage\.foldername\(name\)\)?\[1\]|storage\.foldername\(name\)\)?\[1\]\s*=[^=]*auth\.uid\(\)/i;

function bucketsOf(p: AuditPolicy): string[] {
  const text = `${p.using ?? ''} ${p.withCheck ?? ''}`;
  const one = [...text.matchAll(/bucket_id\s*=\s*'([^']+)'/gi)].map((m) => m[1]!);
  const many = [...text.matchAll(/bucket_id\s*=\s*ANY\s*\(+\s*ARRAY\[([^\]]*)\]/gi)].flatMap((m) => [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!));
  return [...new Set([...one, ...many])];
}

/** The scope of one policy, with Storage's own shapes recognized. */
function storageScope(p: AuditPolicy, cmd: Command, role: AuditRole): Scope {
  const scope = policyScope(p, cmd, role);
  if (scope !== 'unclassified') return scope;
  const exprs = [p.using, p.withCheck].filter((e): e is string => e !== null && classifyExpression(e).kind === 'unclassified');
  if (exprs.every((e) => OWN_FOLDER.test(e) && !/\bor\b/i.test(e))) return role === 'anon' ? 'none' : 'own';
  // Only names, folders or extensions are compared: a filter, whoever is asking.
  if (exprs.every((e) => !/\bauth\.|\bowner(_id)?\b|\bselect\b|\bexists\b/i.test(e) && !/(?<!storage\.)\b(?!foldername|filename|extension|lower|upper|any|and|or|not|in|array)\w+\s*\(/i.test(e.replace(/storage\./gi, '')))) return 'filtered';
  return 'unclassified';
}

export function storageFindings(objects: AuditTable | undefined, options: { reviewUnclassified: boolean }): Finding[] {
  if (!objects) return [];
  if (!objects.rlsEnabled) {
    return options.reviewUnclassified ? [{
      id: 'RLS_DISABLED', severity: 'critical', table: 'storage.objects',
      message: 'Row Level Security is off on storage.objects: file access is not limited by any policy.',
      remediation: 'ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY; then add a policy per bucket.',
    }] : [];
  }
  const hits = new Map<string, { bucket: string; role: AuditRole; cmds: Set<Command>; policies: Set<string> }>();
  const review: Finding[] = [];
  for (const role of AUDIT_ROLES) {
    for (const cmd of ['select', 'insert', 'update', 'delete'] as const) {
      if (!objects.grants[role][cmd]) continue;
      const applicable = objects.policies.filter((p) => policyApplies(p, role, cmd));
      // A RESTRICTIVE policy narrows every permissive one; commandScope already resolves that.
      const narrowed = applicable.some((p) => !p.permissive) && !['all', 'filtered'].includes(commandScope(objects, role, cmd));
      for (const p of applicable.filter((x) => x.permissive)) {
        const scope = storageScope(p, cmd, role);
        if (scope === 'unclassified' && options.reviewUnclassified && !review.some((f) => f.message.includes(`"${p.name}"`))) {
          const shown = compactExpression(p.using ?? p.withCheck ?? '');
          review.push({
            id: 'UNCLASSIFIED_POLICY', severity: 'review', table: 'storage.objects',
            message: `Storage policy "${p.name}" (${p.cmd}) has an expression the audit cannot classify (not unsafe, not verified): ${shown}`,
            remediation: 'Review the expression by hand: it should limit files to their owner, for example by folder.',
            expression: shown, roles: p.roles.length > 0 ? [...p.roles] : ['public'],
          });
        }
        // Signed-in visitors are reported once, under anon, when the rule lets everyone in.
        if (narrowed || (scope !== 'all' && scope !== 'filtered')) continue;
        for (const bucket of bucketsOf(p).length > 0 ? bucketsOf(p) : ['(any bucket)']) {
          const key = `${bucket}\u0000${role}`;
          const hit = hits.get(key) ?? { bucket, role, cmds: new Set<Command>(), policies: new Set<string>() };
          hit.cmds.add(cmd);
          hit.policies.add(p.name);
          hits.set(key, hit);
        }
      }
    }
  }
  const out: Finding[] = [];
  for (const { bucket, role, cmds, policies } of hits.values()) {
    const anon = hits.get(`${bucket}\u0000anon`)?.cmds ?? new Set<Command>();
    const mine = role === 'anon' ? cmds : new Set([...cmds].filter((c) => !anon.has(c)));
    const changes = [...mine].filter((c) => c !== 'select');
    const table = `storage.objects (bucket ${bucket})`;
    const who = role === 'anon' ? 'Anyone, without login,' : 'Any signed-in user';
    const names = [...policies].map((n) => `"${n}"`).join(', ');
    const fix = "Limit the policy to the owner's folder: (storage.foldername(name))[1] = (SELECT auth.uid())::text. Drop the broad policy: permissive policies are OR-ed, so a strict one beside it changes nothing.";
    if (changes.length > 0) {
      const destroys = changes.includes('update') || changes.includes('delete');
      const severity: Severity = role === 'anon' ? (destroys ? 'critical' : 'high') : (destroys ? 'high' : 'medium');
      out.push({
        id: role === 'anon' ? 'STORAGE_ANON_WRITE' : 'STORAGE_AUTHENTICATED_WRITE', severity, table,
        message: `${who} can ${changes.map((c) => ({ insert: 'upload', update: 'replace', delete: 'delete' } as Record<string, string>)[c]).join(', ')} files in this bucket, including other users' files. Policies: ${names}.`,
        remediation: fix,
      });
    }
    if (mine.has('select')) {
      out.push({
        id: role === 'anon' ? 'STORAGE_ANON_READ' : 'STORAGE_AUTHENTICATED_READ', severity: role === 'anon' ? 'medium' : 'low', table,
        message: `${who} can list and read every file this policy matches. Policies: ${names}.`,
        remediation: `Confirm the files are meant to be shared; otherwise: ${fix}`,
      });
    }
  }
  return [...out, ...review];
}

/**
 * Pure analysis of the functions an API role can execute. A SECURITY DEFINER function runs as its
 * owner and bypasses RLS, so RLS findings say nothing about it. Bodies are read as text: "mentions
 * auth.uid()" is not proof of a check, and no body text (it may hold keys) ever leaves this module.
 */
import type { AuditFunction, Finding, Severity } from './types.js';

/** Remove comments; with `strings`, also blank string literals. Handles '' escapes, E'' and nested comments. */
export function stripSql(sql: string, strings = false): string {
  let out = '';
  for (let i = 0; i < sql.length;) {
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
    } else if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
      out += ' ';
    } else if (sql[i] === "'") {
      const escapes = /(^|[^\w])e$/i.test(out.slice(-2));
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      out += strings ? "''" : sql.slice(i, j + 1);
      i = j + 1;
    } else {
      out += sql[i++];
    }
  }
  return out;
}

const IDENTITY = /\bauth\s*\.\s*(uid|jwt|role|email)\s*\(|\bcurrent_setting\s*\(\s*'request\.(jwt|headers)/i;
const WRITE = /\b(insert\s+into|update\s+(only\s+)?[\w."]+\s+((as\s+)?\w+\s+)?set|delete\s+from|merge\s+into|truncate)\b/i;
/** EXECUTE of dynamic SQL, or an outgoing HTTP call: an effect the text does not show. */
const EFFECT = /\bexecute\b(?!\s+(function|procedure)\b)|\b(net|extensions|http)\s*\.\s*http_\w+\s*\(/i;
const READ = /\b(from|join)\s+(only\s+)?[a-z_"]/i;
/** Names of columns that usually hold personal data or credentials. */
const PERSONAL = /\b\w*(phone|telefone|celular|whatsapp|e?mail|cpf|cnpj|ssn|passport|address|endereco|birth|nascimento|password|token|secret|api_key)\w*\b/i;

/** Argument names of `pg_get_function_identity_arguments` ("p_id uuid, OUT total int"). */
export function argumentNames(args: string): string[] {
  return args.split(',').flatMap((part) => {
    const words = part.trim().replace(/^(IN|INOUT|OUT|VARIADIC)\s+/i, '').split(/\s+/);
    return words.length > 1 ? [words[0]!.replace(/"/g, '')] : [];
  });
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Argument names that act as a credential. */
const KEY_NAME = /(key|secret|token|pass|pwd|\bpin\b|admin|auth|senha|chave)/i;

/**
 * Credential-like arguments (by name, or compared with a long literal) guarded by `IF arg <> <expected> THEN RAISE`: with NULL the comparison is NULL, the IF is
 * skipped and the guard passes. STRICT functions never run with NULL, so they are not affected.
 */
export function nullBypassArguments(f: AuditFunction): string[] {
  if (f.strict) return [];
  const body = stripSql(f.body);
  return argumentNames(f.args).filter((arg) => {
    const a = `(?<![\\w.])"?${escapeRe(arg)}"?(?!\\w)`;
    if (new RegExp(`${a}\\s+is\\s+(not\\s+)?(null|distinct)|coalesce\\s*\\(\\s*${a}|is\\s+(not\\s+)?distinct\\s+from\\s+${a}`, 'i').test(body)) return false;
    const refuses = [...body.matchAll(/\bif\b((?:(?!\bthen\b)[^;])*)\bthen\s+(?:raise\s+exception|return\b(?!\s+(query|next)))/gi)];
    // `p_type <> 'avatar'` is input validation, not a lock: only credentials count.
    const value = KEY_NAME.test(arg) ? '' : `\\s*'[^'\\s]{16,}'`;
    return refuses.some((m) => new RegExp(
      `${a}\\s*(<>|!=)${value}|\\bnot\\s*\\(\\s*${a}\\s*=${value}${value === '' ? `|(<>|!=)\\s*${a}` : ''}`, 'i').test(m[1]!));
  });
}

/** Arguments compared with a long literal: a key written in the function body. */
export function hardcodedKeyArguments(f: AuditFunction): string[] {
  const body = stripSql(f.body);
  return argumentNames(f.args).filter((arg) =>
    new RegExp(`(?<![\\w.])"?${escapeRe(arg)}"?\\s*(<>|!=|=|is\\s+(not\\s+)?distinct\\s+from)\\s*'[^'\\s]{16,}'`, 'i').test(body));
}

/** Functions that mention the caller's identity, directly or through another function they call. */
export function identityFunctions(catalog: AuditFunction[]): Set<AuditFunction> {
  const bodies = new Map(catalog.map((f) => [f, stripSql(f.body)]));
  const found = new Set(catalog.filter((f) => IDENTITY.test(bodies.get(f)!)));
  const calls = new Map(catalog.map((f) => [f, new Set([...stripSql(f.body, true).matchAll(/(?<!\w)"?([a-z_]\w*)"?\s*\(/gi)].map((m) => m[1]!.toLowerCase()))]));
  for (let grew = true; grew;) {
    grew = false;
    for (const f of catalog) {
      if (found.has(f)) continue;
      // Overloads: every version of the called name must look at the caller, or the call proves nothing.
      const names = calls.get(f)!;
      const callsChecked = [...found].some((g) => g !== f && names.has(g.name.toLowerCase())
        && catalog.filter((x) => x.name === g.name && x !== f).every((x) => found.has(x)));
      if (callsChecked) { found.add(f); grew = true; }
    }
  }
  return found;
}

export function functionLabel(f: Pick<AuditFunction, 'schema' | 'name' | 'args'>): string {
  return `${f.schema}.${f.name}(${f.args})`;
}

export function functionFindings(catalog: AuditFunction[]): Finding[] {
  const out: Finding[] = [];
  const checked = identityFunctions(catalog);
  for (const f of catalog) {
    const role = f.executableBy?.anon ? 'anon' : f.executableBy?.authenticated ? 'authenticated' : null;
    if (!f.securityDefiner || role === null) continue;
    const label = functionLabel(f);
    const who = role === 'anon' ? 'Anyone, without login,' : 'Any signed-in user';
    const code = stripSql(f.body, true);
    const writes = WRITE.test(code) || EFFECT.test(code);
    const reads = READ.test(code);
    const add = (id: string, severity: Severity, message: string, remediation: string, note?: string) =>
      out.push({ id, severity, table: label, message, remediation, ...(note ? { note } : {}) });

    const bypass = nullBypassArguments(f);
    if (bypass.length > 0 && (writes || reads)) {
      add(
        'FUNCTION_NULL_BYPASS',
        role === 'anon' ? 'critical' : 'high',
        `${who} may get past the check on ${bypass.join(', ')} by sending null: in SQL, null <> 'value' is not true, so the IF that refuses is skipped. The function bypasses RLS (SECURITY DEFINER).`,
        `ALTER FUNCTION ${label} STRICT; or compare with IS DISTINCT FROM.`,
        'STRICT makes the function return nothing when ANY argument is null: check callers that leave optional arguments null.',
      );
    }
    const keys = hardcodedKeyArguments(f);
    if (keys.length > 0) {
      add(
        'FUNCTION_HARDCODED_KEY',
        'medium',
        `The body compares ${keys.join(', ')} with a key written in the code (value not shown). It is in every dump and migration, and anyone who learns it gets in.`,
        'Check who is calling (auth.uid() and a role you control) instead of a shared key, and replace the key.',
      );
    }
    // A key or null check is already reported above; without either, nothing identifies the caller.
    if (checked.has(f) || keys.length > 0 || bypass.length > 0 || (!writes && !reads)) continue;

    const personal = !writes && PERSONAL.test(code);
    const noArgs = argumentNames(f.args).length === 0 && f.args.trim() === '';
    const base = 'It bypasses RLS (SECURITY DEFINER) and its body never looks at who is calling (no auth.uid() or auth.jwt()).';
    const revoke = 'If only the server or a cron job calls it: REVOKE EXECUTE ON FUNCTION <function> FROM PUBLIC, anon, authenticated; then GRANT it to service_role. Otherwise check auth.uid() against the rows it touches.';
    const note = 'It may be public on purpose (a booking form, a sign-up). Check how the app calls it before revoking.';
    if (writes) {
      const severity: Severity = role === 'anon' ? (noArgs ? 'medium' : 'high') : (noArgs ? 'low' : 'medium');
      add(role === 'anon' ? 'ANON_FUNCTION_WRITE' : 'AUTHENTICATED_FUNCTION_WRITE', severity, `${who} can call this function, which changes data or runs dynamic SQL. ${base}`, revoke, note);
    } else {
      const flag = f.returns?.toLowerCase() === 'boolean';
      const severity: Severity = flag ? 'low' : role === 'anon' ? (personal ? 'high' : 'medium') : (personal ? 'medium' : 'low');
      add(
        role === 'anon' ? 'ANON_FUNCTION_READ' : 'AUTHENTICATED_FUNCTION_READ',
        severity,
        `${who} can call this function, which reads tables${personal ? ' and mentions columns that look personal (phone, e-mail, address, token...)' : ''}. ${base}`,
        revoke,
        note,
      );
    }
  }
  return out;
}

/**
 * Heuristic classifier for policy USING / WITH CHECK expressions as printed by
 * pg_policies. It recognises a few common shapes and returns 'unclassified'
 * for everything else. Fail closed: an unknown expression is never 'safe'.
 */

export type ExprKind = 'none' | 'public' | 'authenticated' | 'owner' | 'tenant' | 'role' | 'unclassified';

export interface ExprClass {
  kind: ExprKind;
  reason: string;
}

/** Breadth of each recognised kind, used to combine AND / OR branches. */
const BREADTH: Record<Exclude<ExprKind, 'unclassified'>, number> = {
  none: 0,
  owner: 1,
  tenant: 2,
  role: 3,
  authenticated: 4,
  public: 5,
};

function stripOuterParens(s: string): string {
  let out = s.trim();
  while (out.startsWith('(') && out.endsWith(')') && matchingClose(out, 0) === out.length - 1) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function matchingClose(s: string, open: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "'") quoted = !quoted;
    if (quoted) continue;
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Split on a top-level (depth 0, outside quotes) AND / OR keyword. */
function splitTop(s: string, word: 'and' | 'or'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  const re = new RegExp(`^\\s${word}\\s`);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") quoted = !quoted;
    if (quoted) continue;
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && c === ' ' && re.test(s.slice(i, i + word.length + 2))) {
      parts.push(s.slice(start, i));
      start = i + word.length + 1;
    }
  }
  parts.push(s.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

const IDENT = '"?[a-z_][a-z0-9_]*"?(?:\\."?[a-z_][a-z0-9_]*"?)?';
const UID = 'auth\\.uid\\(\\)';
const CAST = '(?:::[a-z_ ]+)?';
// Column side: optional parens and cast around a (possibly qualified) identifier.
const COL = `\\(*${IDENT}\\)*${CAST}\\)*`;
const OWNER_A = new RegExp(`^${COL}\\s*=\\s*\\(*${UID}\\)*${CAST}\\)*$`);
const OWNER_B = new RegExp(`^\\(*${UID}\\)*${CAST}\\s*=\\s*${COL}$`);
/** Generated SECURITY DEFINER membership helpers: <prefix>_<table>_(belongs_to|shares_tenant)_<n>_fn(col). */
const MEMBERSHIP_HELPER = /^\(*(?:select\s+)?(?:"?public"?\.)?[a-z_][a-z0-9_]*_(?:belongs_to|shares_tenant)_\d+_fn\([^()]*\)(?:\s+as\s+\w+)?\)*$/;
const JWT_EMAIL = /auth\.jwt\(\)\s*->>\s*'email'/g;

/** pg prints `( SELECT auth.uid() AS uid)`: fold the initPlan wrapper back to the bare call. */
function foldAuthCalls(s: string): string {
  return s.replace(/\(\s*select\s+auth\.(uid|jwt)\(\)(?:\s+as\s+\w+)?\s*\)/g, 'auth.$1()');
}

/** `email = lower(auth.jwt() ->> 'email')` in either order: the row matches the caller's own email. */
function isJwtEmailMatch(e: string): boolean {
  if (!new RegExp(JWT_EMAIL.source).test(e)) return false;
  const flat = e
    .replace(JWT_EMAIL, '__jwt_email__')
    .replace(/lower\(|upper\(|[()]|::[a-z_]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return new RegExp(`^${IDENT} = __jwt_email__$`).test(flat) || new RegExp(`^__jwt_email__ = ${IDENT}$`).test(flat);
}

function classifyAtom(raw: string): ExprClass {
  const e = stripOuterParens(raw.toLowerCase().replace(/\s+/g, ' ').trim());
  if (e === 'true') return { kind: 'public', reason: 'expression is true' };
  if (e === '') return { kind: 'unclassified', reason: 'empty expression' };
  if (e === 'false') return { kind: 'none', reason: 'expression is false' };
  // Negations and inequalities invert the meaning the patterns below assume.
  if (/(^|[\s(])not\s(?!null)|<>|!=/.test(e)) return { kind: 'unclassified', reason: 'negated or inequality expression' };
  if (OWNER_A.test(e) || OWNER_B.test(e)) {
    return { kind: 'owner', reason: 'column compared to auth.uid()' };
  }
  if (isJwtEmailMatch(e)) return { kind: 'owner', reason: 'column compared to the JWT email claim' };
  if (MEMBERSHIP_HELPER.test(e)) return { kind: 'tenant', reason: 'generated membership helper function' };
  if (/^\(*auth\.uid\(\)\)* is not null$/.test(e) || /^\(?auth\.role\(\)\)? = 'authenticated'(?:::\w+)?$/.test(e)) {
    return { kind: 'authenticated', reason: 'any signed-in user' };
  }
  if (/auth\.role\(\)|auth\.jwt\(\)|has_role\(|has_any_role\(|app_metadata|user_role\(/.test(e)) {
    return { kind: 'role', reason: 'role or JWT claim check' };
  }
  if (
    /auth\.uid\(\)/.test(e) &&
    (/\bexists\s*\(\s*select/.test(e) || /\bin\s*\(\s*select/.test(e) || /\b\w*(member|tenant|org|team|workspace)\w*\s*\(/.test(e))
  ) {
    return { kind: 'tenant', reason: 'membership lookup keyed on auth.uid()' };
  }
  return { kind: 'unclassified', reason: 'custom expression, review manually' };
}

function widest(parts: ExprClass[]): ExprClass {
  // A branch that is always true makes the OR true whatever the others are.
  const open = parts.find((p) => p.kind === 'public');
  if (open) return open;
  const bad = parts.find((p) => p.kind === 'unclassified');
  if (bad) return bad;
  return parts.reduce((a, b) => (BREADTH[b.kind as keyof typeof BREADTH] > BREADTH[a.kind as keyof typeof BREADTH] ? b : a));
}

function narrowest(parts: ExprClass[]): ExprClass {
  const known = parts.filter((p) => p.kind !== 'unclassified');
  // All unknown: fail closed. Some unknown: the conjunction can only be
  // narrower than the known part, so the known part is an upper bound.
  if (known.length === 0) return parts[0]!;
  return known.reduce((a, b) => (BREADTH[b.kind as keyof typeof BREADTH] < BREADTH[a.kind as keyof typeof BREADTH] ? b : a));
}

/** Classify a pg_policies expression. null/blank means no expression. */
export function classifyExpression(expr: string | null | undefined): ExprClass {
  if (expr === null || expr === undefined || expr.trim() === '') {
    return { kind: 'unclassified', reason: 'no expression' };
  }
  const e = stripOuterParens(foldAuthCalls(expr.replace(/\s+/g, ' ').trim().toLowerCase()));
  const lower = e.toLowerCase();
  const ors = splitTop(lower, 'or');
  if (ors.length > 1) return widest(ors.map((p) => classifyExpression(p)));
  const ands = splitTop(lower, 'and');
  if (ands.length > 1) return narrowest(ands.map((p) => classifyExpression(p)));
  return classifyAtom(lower);
}

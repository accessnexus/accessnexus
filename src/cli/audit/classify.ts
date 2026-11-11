/**
 * Heuristic classifier for policy USING / WITH CHECK expressions as printed by
 * pg_policies. It recognises a few common shapes and returns 'unclassified'
 * for everything else. Fail closed: an unknown expression is never 'safe'.
 */

export type ExprKind =
  | 'none'
  | 'public'
  | 'authenticated'
  | 'owner'
  | 'tenant'
  | 'role'
  /** Only column predicates (`is_active`, `status = 'published'`, `deleted_at IS NULL`): every row matching a filter. */
  | 'filtered'
  /** `<signed-in check> OR <column predicate>`: signed-in users see everything, anon only the filtered rows. */
  | 'authenticated_or_filtered'
  | 'unclassified';

export interface ExprClass {
  kind: ExprKind;
  reason: string;
}

/** Breadth of each recognised kind, used to combine AND / OR branches. */
const BREADTH: Record<Exclude<ExprKind, 'unclassified'>, number> = {
  none: 0,
  owner: 1,
  tenant: 2,
  filtered: 3,
  role: 4,
  authenticated: 5,
  authenticated_or_filtered: 6,
  public: 7,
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

/** Identifiers that look like columns but are SQL value keywords. */
const NOT_COLUMNS = new Set([
  'true', 'false', 'null', 'current_user', 'session_user', 'user', 'current_role', 'current_date',
  'current_time', 'current_timestamp', 'localtime', 'localtimestamp', 'current_catalog', 'current_schema',
]);
const TYPE_NAMES = '(?:text|character varying|character|varchar|char|bpchar|name|citext|uuid|boolean|bool|integer|int|int2|int4|int8|smallint|bigint|numeric|real|double precision|date|timestamp(?: with(?:out)? time zone)?|timestamptz)';
const FILTER_CAST = new RegExp(`::${TYPE_NAMES}(?:\\(\\d+(?:,\\s*\\d+)?\\))?(?:\\[\\])?`, 'g');
const COLUMN = `\\(*(${IDENT})\\)*`;
const LITERAL = `(?:true|false|null|-?\\d+(?:\\.\\d+)?|'[^']*')`;
const LITERALS = `${LITERAL}(?:\\s*,\\s*${LITERAL})*`;
const FILTER_BARE = new RegExp(`^${COLUMN}$`);
const FILTER_IS = new RegExp(`^${COLUMN}\\s+is\\s+(?:not\\s+)?(?:null|true|false)$`);
const FILTER_CMP = new RegExp(`^${COLUMN}\\s*(?:=|<=|>=|<|>)\\s*\\(*${LITERAL}\\)*$`);
const FILTER_ANY = new RegExp(`^${COLUMN}\\s*=\\s*any\\s*\\(+\\s*array\\s*\\[\\s*${LITERALS}\\s*\\]\\s*\\)+$`);
const FILTER_IN = new RegExp(`^${COLUMN}\\s+in\\s*\\(\\s*${LITERALS}\\s*\\)$`);

/** A column compared to literals (=, IS, ANY(ARRAY[..]), IN (..)) or a bare boolean column. No functions, no other columns. */
function isColumnPredicate(raw: string): boolean {
  const e = raw.replace(FILTER_CAST, '').replace(/\s+/g, ' ').trim();
  for (const re of [FILTER_BARE, FILTER_IS, FILTER_CMP, FILTER_ANY, FILTER_IN]) {
    const m = re.exec(e);
    if (m) {
      const ident = m[1]!.replace(/"/g, '');
      if (!NOT_COLUMNS.has(ident) && !NOT_COLUMNS.has(ident.split('.').pop()!)) return true;
    }
  }
  return false;
}

const OWNER_SUBQUERY = new RegExp(`^\\(*(${IDENT})\\)*${CAST}\\s+in\\s*\\(\\s*select\\s+(${IDENT})\\s+from\\s+(.+?)\\s+where\\s+(.+)\\)$`);
const TENANT_WORDS = /tenant|org|team|workspace|group|member|company|account/;

/**
 * `<fk> IN (SELECT <profile>.id FROM ... WHERE <col> = auth.uid())`: ownership through a profile/join
 * table. Only when the subquery returns an `id`, the filter is a plain caller equality (AND only),
 * and nothing in the shape says membership (tenant-looking column or table): those stay 'tenant'.
 */
function isOwnerThroughSubquery(e: string): boolean {
  const m = OWNER_SUBQUERY.exec(e);
  if (!m) return false;
  const [, outer, selected, from, where] = m as unknown as [string, string, string, string, string];
  if (selected.replace(/"/g, '').split('.').pop() !== 'id') return false;
  if (TENANT_WORDS.test(outer) || /member|tenant|organi[sz]ation|\borg|team|workspace|collaborator/.test(from)) return false;
  const w = stripOuterParens(where);
  if (splitTop(w, 'or').length > 1 || /\bor\b/.test(w)) return false;
  return splitTop(w, 'and').some((part) => {
    const p = stripOuterParens(part);
    return OWNER_A.test(p) || OWNER_B.test(p);
  });
}

const OWNER_EQ_SUBQUERY = new RegExp(
  `^\\(*(${IDENT})\\)*${CAST}\\s*=\\s*(\\(\\s*select\\s+(${IDENT})\\s+from\\s+(${IDENT})(?:\\s+(?:as\\s+)?[a-z_][a-z0-9_]*)?\\s+where\\s+(.+)\\))$`,
);
const MEMBERSHIP_TABLE = /member|tenant|organi[sz]ation|\borg|team|workspace|collaborator/;

/**
 * `<col> = (SELECT <x> FROM <t> WHERE <t>.<c> = auth.uid() [AND col-literal filters])`: the row is keyed to
 * the caller's own id looked up through a users/profile table. Anything but that exact shape (OR, functions,
 * second table, negation, other auth calls) returns null and stays unclassified. A membership-looking
 * table or column makes it 'tenant' instead of 'own'. For anon auth.uid() is NULL, so the lookup is empty.
 */
function classifyOwnerEqSubquery(e: string): 'owner' | 'tenant' | null {
  const m = OWNER_EQ_SUBQUERY.exec(e);
  if (!m) return null;
  const [, outer, sub, selected, table, where] = m as unknown as [string, string, string, string, string, string, string];
  if (matchingClose(sub, 0) !== sub.length - 1) return null; // the subquery must be the whole right-hand side
  const w = stripOuterParens(where);
  if (/\bor\b|\bselect\b|\bjoin\b|\bunion\b/.test(w)) return null;
  const parts = splitTop(w, 'and').map(stripOuterParens);
  if (parts.length === 0) return null;
  let callerEq = 0;
  for (const part of parts) {
    if (OWNER_A.test(part) || OWNER_B.test(part)) callerEq++;
    else if (!isColumnPredicate(part)) return null;
  }
  if (callerEq !== 1) return null;
  const tenantish = TENANT_WORDS.test(outer) || TENANT_WORDS.test(selected) || MEMBERSHIP_TABLE.test(table);
  return tenantish ? 'tenant' : 'owner';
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
  if (isOwnerThroughSubquery(e)) return { kind: 'owner', reason: 'row keyed to the caller through a profile subquery on auth.uid()' };
  const eqSub = classifyOwnerEqSubquery(e);
  if (eqSub === 'owner') return { kind: 'owner', reason: 'row column equals the caller id looked up through a profile subquery on auth.uid()' };
  if (eqSub === 'tenant') return { kind: 'tenant', reason: 'membership lookup keyed on auth.uid()' };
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
  if (isColumnPredicate(e)) return { kind: 'filtered', reason: 'only column predicates: rows matching a column filter' };
  return { kind: 'unclassified', reason: 'custom expression, review manually' };
}

function widest(parts: ExprClass[]): ExprClass {
  // A branch that is always true makes the OR true whatever the others are.
  const open = parts.find((p) => p.kind === 'public');
  if (open) return open;
  const bad = parts.find((p) => p.kind === 'unclassified');
  if (bad) return bad;
  if (parts.some((p) => p.kind === 'filtered' || p.kind === 'authenticated_or_filtered')) {
    // anon reach of a role/JWT check is unknown: do not guess how it combines with a filter.
    if (parts.some((p) => p.kind === 'role')) return { kind: 'unclassified', reason: 'column filter mixed with a role check' };
    if (parts.some((p) => p.kind === 'authenticated' || p.kind === 'authenticated_or_filtered')) {
      return { kind: 'authenticated_or_filtered', reason: 'signed-in users, or rows matching a column filter' };
    }
  }
  return parts.reduce((a, b) => (BREADTH[b.kind as keyof typeof BREADTH] > BREADTH[a.kind as keyof typeof BREADTH] ? b : a));
}

function narrowest(parts: ExprClass[]): ExprClass {
  const known = parts.filter((p) => p.kind !== 'unclassified');
  // All unknown: fail closed. Some unknown: the conjunction can only be
  // narrower than the known part, so the known part is an upper bound.
  if (known.length === 0) return parts[0]!;
  // A column filter only narrows an AND: ignore it next to a stronger known branch (upper bound).
  const strong = known.filter((p) => p.kind !== 'filtered');
  if (strong.length > 0) {
    return strong.reduce((a, b) => (BREADTH[b.kind as keyof typeof BREADTH] < BREADTH[a.kind as keyof typeof BREADTH] ? b : a));
  }
  // Only column filters known, next to something unknown: stay unclassified (fail closed).
  if (known.length < parts.length) return { kind: 'unclassified', reason: 'column filter mixed with an unrecognised expression' };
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

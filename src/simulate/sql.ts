// ============================================
// AccessNexus - Access simulation: SQL predicate evaluator
// Evaluates the small, common subset of SQL that shows up in `policy.custom`,
// `policy.matchesField` and `trigger.lockColumns({ unless })` against one row,
// with SQL NULL semantics. Everything outside the subset (subqueries, unknown
// functions, time, arithmetic) evaluates to UNKNOWN, never to true or false:
// the simulation fails closed.
// ============================================

import { baseType, normalizeColumn, type ColumnInput } from '../core/types/columns.js';

/** "Cannot be decided without a database". Distinct from SQL NULL. */
export const UNKNOWN: unique symbol = Symbol('unknown');
export type Unknown = typeof UNKNOWN;

export type SqlValue = null | boolean | number | string | SqlValue[] | { [key: string]: unknown };
export type Row = Record<string, unknown>;

/** How a value compares. `undefined` is an untyped literal: it adopts the other side's class. */
export type TypeClass = 'text' | 'uuid' | 'bool' | 'num' | 'json' | 'other';

export interface Operand {
  v: SqlValue | Unknown;
  t?: TypeClass;
}

/** What an expression is evaluated against. */
export interface SqlScope {
  /** Row unqualified columns (and `<table>.<column>`) read from. */
  row?: Row;
  /** Name of the table `row` belongs to. */
  table?: string;
  /** Declared columns of that table (manual mode): gives each column its type class. */
  columns?: Record<string, ColumnInput>;
  /** Extra qualified rows, e.g. `{ new: {...}, old: {...} }` for trigger conditions. */
  qualified?: Record<string, Row>;
  /** `auth.uid()`: null for an anonymous request. */
  uid: string | null;
  /** `auth.jwt()`: the request's JWT claims. */
  claims: Record<string, unknown>;
}

export interface SqlResult {
  /** true / false / null (SQL NULL) or UNKNOWN. A non-boolean value is UNKNOWN. */
  value: boolean | null | Unknown;
  /** Why the result is UNKNOWN (empty otherwise). */
  unknowns: string[];
}

// ---- Type classes ----

/** Type class of a declared column type (`'uuid?'`, `"enum('a','b')"`, `'numeric(10,2)'`...). */
export function classOfColumnType(type: string): TypeClass {
  const base = String(baseType(type as never)).toLowerCase();
  if (base === 'uuid') return 'uuid';
  if (base === 'text' || base === 'varchar' || base.startsWith('enum(') || base.startsWith('enum:')) return 'text';
  if (base === 'boolean') return 'bool';
  if (/^(int|smallint|bigint|serial|float|decimal|numeric)(\(|$)/.test(base)) return 'num';
  if (base === 'json' || base === 'jsonb') return 'json';
  return 'other';
}

/** Type class of the target of a `::cast`. */
function classOfCast(type: string): TypeClass {
  const t = type.toLowerCase().replace(/\s+/g, ' ').replace(/\(.*\)/, '').trim();
  if (t.endsWith('[]')) return 'other';
  if (t === 'uuid') return 'uuid';
  if (['text', 'varchar', 'character varying', 'character', 'char', 'bpchar', 'name', 'citext'].includes(t)) return t === 'citext' ? 'other' : 'text';
  if (t === 'boolean' || t === 'bool') return 'bool';
  if (['int', 'integer', 'int2', 'int4', 'int8', 'smallint', 'bigint', 'numeric', 'decimal', 'real', 'float', 'float4', 'float8', 'double precision'].includes(t)) return 'num';
  if (t === 'json' || t === 'jsonb') return 'json';
  // Enum and other user types print as their name: compared as text when the value is a string.
  return /^[a-z_][a-z0-9_.]*$/.test(t) && !/^(date|time|timestamp|timestamptz|timetz|interval|bytea|inet|cidr|macaddr|money|xml|point)/.test(t) ? 'text' : 'other';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_LIKE = /^\d{4}-\d{2}-\d{2}/;
const TRUE_WORDS = new Set(['true', 't', 'yes', 'y', 'on', '1']);
const FALSE_WORDS = new Set(['false', 'f', 'no', 'n', 'off', '0']);

/** Postgres reads a uuid in any case, with or without hyphens or braces. */
function normalizeUuid(v: string): string {
  const hex = v.trim().toLowerCase().replace(/^\{(.*)\}$/, '$1').replace(/-/g, '');
  return /^[0-9a-f]{32}$/.test(hex) ? hex : v.toLowerCase();
}

function toBool(v: unknown): boolean | Unknown {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (TRUE_WORDS.has(s)) return true;
    if (FALSE_WORDS.has(s)) return false;
  }
  return UNKNOWN;
}

function toNum(v: unknown): number | Unknown {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return UNKNOWN;
}

function describe(v: unknown): string {
  if (v === UNKNOWN) return 'unknown';
  if (v === null) return 'NULL';
  if (typeof v === 'string') return `'${v}'`;
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/**
 * SQL `a = b`: null when either side is NULL, UNKNOWN when the two values cannot be compared with
 * certainty (different type classes, timestamps written differently, json).
 */
export function sqlEquals(a: Operand, b: Operand, unknowns: string[] = []): boolean | null | Unknown {
  if (a.v === UNKNOWN || b.v === UNKNOWN) return UNKNOWN;
  if (a.v === null || b.v === null) return null;
  const undecided = (): Unknown => {
    unknowns.push(`cannot compare ${describe(a.v)} with ${describe(b.v)} without a database`);
    return UNKNOWN;
  };
  let cls = a.t ?? b.t;
  // Two different type classes (text = int, uuid = text) have no operator in Postgres without a cast.
  if (a.t !== undefined && b.t !== undefined && a.t !== b.t) return undecided();
  if (cls === undefined) {
    // Two untyped values (Database mode columns, or literal against literal): go by the JS values.
    if (typeof a.v === 'boolean' || typeof b.v === 'boolean') cls = 'bool';
    else if (typeof a.v === 'number' || typeof b.v === 'number') cls = 'num';
    else if (typeof a.v === 'string' && typeof b.v === 'string') {
      if (UUID_RE.test(a.v) && UUID_RE.test(b.v)) return normalizeUuid(a.v) === normalizeUuid(b.v);
      if (a.v === b.v) return true;
      // Two spellings of one timestamp are equal in Postgres: do not call them different.
      return DATE_LIKE.test(a.v) || DATE_LIKE.test(b.v) ? undecided() : false;
    } else cls = 'other';
  }
  switch (cls) {
    case 'uuid':
      if (typeof a.v !== 'string' || typeof b.v !== 'string') return undecided();
      return normalizeUuid(a.v) === normalizeUuid(b.v);
    case 'text':
      if (typeof a.v !== 'string' || typeof b.v !== 'string') return undecided();
      return a.v === b.v;
    case 'bool': {
      const x = toBool(a.v);
      const y = toBool(b.v);
      return x === UNKNOWN || y === UNKNOWN ? undecided() : x === y;
    }
    case 'num': {
      const x = toNum(a.v);
      const y = toNum(b.v);
      return x === UNKNOWN || y === UNKNOWN ? undecided() : x === y;
    }
    default:
      // json, timestamps, arrays...: identical values are equal; anything else needs the database.
      return a.v === b.v || (typeof a.v === 'object' && JSON.stringify(a.v) === JSON.stringify(b.v)) ? true : undecided();
  }
}

/** The operand a row holds for `column`, or UNKNOWN (with the reason) when the row does not set it. */
export function columnOperand(
  row: Row | undefined,
  column: string,
  columns: Record<string, ColumnInput> | undefined,
  unknowns: string[],
  where = 'the row',
): Operand {
  const declared = columns && Object.keys(columns).length > 0 ? columns[column] : undefined;
  const t = declared !== undefined ? classOfColumnType(normalizeColumn(declared).type) : undefined;
  if (!row || !Object.prototype.hasOwnProperty.call(row, column) || row[column] === undefined) {
    unknowns.push(`column ${column} is not set in ${where}`);
    return { v: UNKNOWN, t };
  }
  return { v: row[column] as SqlValue, t };
}

// ---- Three-valued logic with UNKNOWN on top ----

type Truth = boolean | null | Unknown;

export function and3(values: Truth[]): Truth {
  if (values.some((v) => v === false)) return false;
  if (values.some((v) => v === UNKNOWN)) return UNKNOWN;
  if (values.some((v) => v === null)) return null;
  return true;
}

export function or3(values: Truth[]): Truth {
  if (values.some((v) => v === true)) return true;
  if (values.some((v) => v === UNKNOWN)) return UNKNOWN;
  if (values.some((v) => v === null)) return null;
  return false;
}

export function not3(v: Truth): Truth {
  return v === UNKNOWN || v === null ? v : !v;
}

// ---- Tokenizer ----

type Token =
  | { k: 'str'; v: string }
  | { k: 'num'; v: number }
  | { k: 'id'; v: string; quoted: boolean }
  | { k: 'op'; v: string };

class Unsupported extends Error {}

const OPERATORS = ['->>', '->', '::', '<>', '!=', '<=', '>=', '=', '<', '>', '(', ')', ',', '[', ']', '.', '-'];

function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      let s = '';
      for (;;) {
        if (j >= sql.length) throw new Unsupported('unterminated string');
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            s += "'";
            j += 2;
            continue;
          }
          break;
        }
        s += sql[j];
        j++;
      }
      out.push({ k: 'str', v: s });
      i = j + 1;
      continue;
    }
    if (c === '"') {
      const j = sql.indexOf('"', i + 1);
      if (j < 0) throw new Unsupported('unterminated identifier');
      out.push({ k: 'id', v: sql.slice(i + 1, j), quoted: true });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9]+(\.[0-9]+)?/.exec(sql.slice(i))!;
      out.push({ k: 'num', v: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[a-z_]/i.test(c)) {
      const m = /^[a-z_][a-z0-9_$]*/i.exec(sql.slice(i))!;
      out.push({ k: 'id', v: m[0].toLowerCase(), quoted: false });
      i += m[0].length;
      continue;
    }
    const op = OPERATORS.find((o) => sql.startsWith(o, i));
    if (!op) throw new Unsupported(`"${sql.slice(i, i + 12).trim()}"`);
    out.push({ k: 'op', v: op });
    i += op.length;
  }
  return out;
}

// ---- AST ----

type Node =
  | { n: 'lit'; v: SqlValue; t?: TypeClass }
  | { n: 'col'; qualifier?: string; name: string }
  | { n: 'call'; name: string; args: Node[] }
  | { n: 'array'; items: Node[] }
  | { n: 'cast'; e: Node; type: string }
  | { n: 'json'; e: Node; key: Node; text: boolean }
  | { n: 'cmp'; op: string; l: Node; r: Node }
  | { n: 'any'; op: string; l: Node; r: Node }
  | { n: 'in'; l: Node; items: Node[]; negated: boolean }
  | { n: 'is'; e: Node; what: 'null' | 'true' | 'false'; negated: boolean }
  | { n: 'distinct'; l: Node; r: Node; negated: boolean }
  | { n: 'not'; e: Node }
  | { n: 'and'; items: Node[] }
  | { n: 'or'; items: Node[] };

const COMPARISONS = new Set(['=', '<>', '!=', '<', '<=', '>', '>=']);
/** Words that end an operand: never read as a column name. */
const RESERVED = new Set(['and', 'or', 'not', 'is', 'in', 'as', 'from', 'where', 'select', 'any', 'all', 'some', 'like', 'ilike', 'between', 'exists', 'case', 'when', 'then', 'else', 'end', 'distinct', 'array']);

class Parser {
  private i = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): Node {
    const node = this.or();
    if (this.i < this.tokens.length) throw new Unsupported(this.near());
    return node;
  }

  private near(): string {
    const t = this.tokens[this.i];
    return t ? `"${String(t.v)}"` : 'end of expression';
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.i + offset];
  }

  private isWord(word: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t !== undefined && t.k === 'id' && !t.quoted && t.v === word;
  }

  private isOp(op: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t !== undefined && t.k === 'op' && t.v === op;
  }

  private takeWord(word: string): boolean {
    if (!this.isWord(word)) return false;
    this.i++;
    return true;
  }

  private takeOp(op: string): boolean {
    if (!this.isOp(op)) return false;
    this.i++;
    return true;
  }

  private expectOp(op: string): void {
    if (!this.takeOp(op)) throw new Unsupported(this.near());
  }

  private expectWord(word: string): void {
    if (!this.takeWord(word)) throw new Unsupported(this.near());
  }

  private or(): Node {
    const items = [this.and()];
    while (this.takeWord('or')) items.push(this.and());
    return items.length === 1 ? items[0]! : { n: 'or', items };
  }

  private and(): Node {
    const items = [this.not()];
    while (this.takeWord('and')) items.push(this.not());
    return items.length === 1 ? items[0]! : { n: 'and', items };
  }

  private not(): Node {
    if (this.takeWord('not')) return { n: 'not', e: this.not() };
    return this.comparison();
  }

  private comparison(): Node {
    const l = this.operand();
    const t = this.peek();
    if (t?.k === 'op' && COMPARISONS.has(t.v)) {
      this.i++;
      if (this.isWord('any') || this.isWord('some')) {
        this.i++;
        this.expectOp('(');
        const r = this.operand();
        this.expectOp(')');
        return { n: 'any', op: t.v, l, r };
      }
      return { n: 'cmp', op: t.v, l, r: this.operand() };
    }
    if (this.takeWord('is')) {
      const negated = this.takeWord('not');
      if (this.takeWord('null')) return { n: 'is', e: l, what: 'null', negated };
      if (this.takeWord('true')) return { n: 'is', e: l, what: 'true', negated };
      if (this.takeWord('false')) return { n: 'is', e: l, what: 'false', negated };
      if (this.takeWord('distinct')) {
        this.expectWord('from');
        return { n: 'distinct', l, r: this.operand(), negated };
      }
      throw new Unsupported(this.near());
    }
    const negated = this.isWord('not') && this.isWord('in', 1);
    if (negated) this.i++;
    if (this.takeWord('in')) {
      this.expectOp('(');
      if (this.isWord('select')) throw new Unsupported('a subquery');
      const items = [this.or()];
      while (this.takeOp(',')) items.push(this.or());
      this.expectOp(')');
      return { n: 'in', l, items, negated };
    }
    return l;
  }

  /** JSON access binds tighter than comparison, looser than a cast. */
  private operand(): Node {
    let e = this.cast();
    for (;;) {
      if (this.takeOp('->>')) e = { n: 'json', e, key: this.cast(), text: true };
      else if (this.takeOp('->')) e = { n: 'json', e, key: this.cast(), text: false };
      else return e;
    }
  }

  private cast(): Node {
    let e = this.primary();
    while (this.takeOp('::')) e = { n: 'cast', e, type: this.typeName() };
    return e;
  }

  /** `text`, `character varying(20)`, `timestamp with time zone`, `public.member_role`, `text[]`. */
  private typeName(): string {
    const word = (): string => {
      const t = this.peek();
      if (t?.k !== 'id') throw new Unsupported(this.near());
      this.i++;
      return t.v;
    };
    let name = word();
    while (this.isOp('.') && this.peek(1)?.k === 'id') {
      this.i++;
      name = word(); // drop the schema qualifier
    }
    if (name === 'character' && this.takeWord('varying')) name = 'character varying';
    else if (name === 'double' && this.takeWord('precision')) name = 'double precision';
    if (this.takeOp('(')) {
      while (!this.takeOp(')')) {
        if (this.peek() === undefined) throw new Unsupported('unterminated type modifier');
        this.i++;
      }
    }
    if ((name === 'timestamp' || name === 'time') && (this.isWord('with') || this.isWord('without'))) {
      name += ` ${word()}`;
      this.expectWord('time');
      this.expectWord('zone');
      name += ' time zone';
    }
    if (this.takeOp('[')) {
      this.expectOp(']');
      name += '[]';
    }
    return name;
  }

  private primary(): Node {
    const t = this.peek();
    if (t === undefined) throw new Unsupported('end of expression');
    if (t.k === 'str') {
      this.i++;
      return { n: 'lit', v: t.v };
    }
    if (t.k === 'num') {
      this.i++;
      return { n: 'lit', v: t.v, t: 'num' };
    }
    if (t.k === 'op') {
      const next = this.peek(1);
      if (t.v === '-' && next?.k === 'num') {
        this.i += 2;
        return { n: 'lit', v: -next.v, t: 'num' };
      }
      if (t.v !== '(') throw new Unsupported(this.near());
      this.i++;
      if (this.takeWord('select')) {
        // Scalar `(SELECT <expr> [AS alias])` with no FROM: the initPlan wrapper around auth calls.
        const e = this.or();
        if (this.takeWord('as')) {
          if (this.peek()?.k !== 'id') throw new Unsupported(this.near());
          this.i++;
        }
        if (!this.isOp(')')) throw new Unsupported('a subquery');
        this.i++;
        return e;
      }
      const e = this.or();
      this.expectOp(')');
      return e;
    }
    // Identifier: keyword literal, ARRAY[...], function call or column reference.
    if (!t.quoted) {
      if (t.v === 'true' || t.v === 'false') {
        this.i++;
        return { n: 'lit', v: t.v === 'true', t: 'bool' };
      }
      if (t.v === 'null') {
        this.i++;
        return { n: 'lit', v: null };
      }
      if (t.v === 'array' && this.isOp('[', 1)) {
        this.i += 2;
        const items: Node[] = [];
        if (!this.isOp(']')) {
          items.push(this.or());
          while (this.takeOp(',')) items.push(this.or());
        }
        this.expectOp(']');
        return { n: 'array', items };
      }
      if (RESERVED.has(t.v)) throw new Unsupported(`"${t.v}"`);
    }
    this.i++;
    let qualifier: string | undefined;
    let name = t.v;
    while (this.isOp('.') && this.peek(1)?.k === 'id') {
      qualifier = qualifier === undefined ? name : `${qualifier}.${name}`;
      name = (this.peek(1) as { v: string }).v;
      this.i += 2;
    }
    if (this.takeOp('(')) {
      const args: Node[] = [];
      if (!this.isOp(')')) {
        args.push(this.or());
        while (this.takeOp(',')) args.push(this.or());
      }
      this.expectOp(')');
      return { n: 'call', name: qualifier ? `${qualifier}.${name}` : name, args };
    }
    return { n: 'col', qualifier, name };
  }
}

const parsed = new Map<string, Node | string>();

/** Parse once per expression. A string result is why the expression is outside the subset. */
function parseExpression(sql: string): Node | string {
  const cached = parsed.get(sql);
  if (cached !== undefined) return cached;
  let result: Node | string;
  try {
    result = new Parser(tokenize(sql)).parse();
  } catch (err) {
    if (!(err instanceof Unsupported)) throw err;
    result = `SQL the simulation does not evaluate (near ${err.message})`;
  }
  parsed.set(sql, result);
  return result;
}

// ---- Evaluation ----

/** Values with no column behind them: never mistaken for a column the row forgot to set. */
const VALUE_KEYWORDS = new Set(['current_user', 'session_user', 'user', 'current_role', 'current_date', 'current_time', 'current_timestamp', 'localtime', 'localtimestamp']);

class Evaluator {
  readonly unknowns: string[] = [];
  constructor(private readonly scope: SqlScope) {}

  private unknown(reason: string): Operand {
    if (!this.unknowns.includes(reason)) this.unknowns.push(reason);
    return { v: UNKNOWN };
  }

  truth(node: Node): Truth {
    const o = this.eval(node);
    if (o.v === UNKNOWN || o.v === null || typeof o.v === 'boolean') return o.v;
    const b = o.t === 'bool' || o.t === undefined ? toBool(o.v) : UNKNOWN;
    if (b === UNKNOWN) return this.unknown(`${describe(o.v)} is not a boolean`).v as Unknown;
    return b;
  }

  eval(node: Node): Operand {
    switch (node.n) {
      case 'lit':
        return { v: node.v, t: node.t };
      case 'col':
        return this.column(node.qualifier, node.name);
      case 'call':
        return this.call(node.name, node.args);
      case 'array': {
        const items = node.items.map((item) => this.eval(item));
        if (items.some((item) => item.v === UNKNOWN)) return { v: UNKNOWN };
        return { v: items.map((item) => item.v as SqlValue), t: 'other' };
      }
      case 'cast':
        return this.cast(this.eval(node.e), node.type);
      case 'json':
        return this.json(this.eval(node.e), this.eval(node.key), node.text);
      case 'cmp':
        return { v: this.compare(node.op, this.eval(node.l), this.eval(node.r)), t: 'bool' };
      case 'any': {
        const l = this.eval(node.l);
        const r = this.eval(node.r);
        if (r.v === UNKNOWN) return { v: UNKNOWN };
        if (r.v === null) return { v: null, t: 'bool' };
        if (!Array.isArray(r.v)) return this.unknown('ANY(...) over something that is not an array');
        return { v: or3(r.v.map((item) => this.compare(node.op, l, { v: item }))), t: 'bool' };
      }
      case 'in': {
        const l = this.eval(node.l);
        const found = or3(node.items.map((item) => this.compare('=', l, this.eval(item))));
        return { v: node.negated ? not3(found) : found, t: 'bool' };
      }
      case 'is': {
        const o = node.what === 'null' ? this.eval(node.e) : { v: this.truth(node.e) };
        if (o.v === UNKNOWN) return { v: UNKNOWN };
        const hit = node.what === 'null' ? o.v === null : o.v === (node.what === 'true');
        return { v: node.negated ? !hit : hit, t: 'bool' };
      }
      case 'distinct': {
        const l = this.eval(node.l);
        const r = this.eval(node.r);
        if (l.v === UNKNOWN || r.v === UNKNOWN) return { v: UNKNOWN };
        let distinct: Truth;
        if (l.v === null || r.v === null) distinct = !(l.v === null && r.v === null);
        else distinct = not3(this.compare('=', l, r));
        return { v: node.negated ? not3(distinct) : distinct, t: 'bool' };
      }
      case 'not':
        return { v: not3(this.truth(node.e)), t: 'bool' };
      case 'and':
        return { v: and3(node.items.map((item) => this.truth(item))), t: 'bool' };
      case 'or':
        return { v: or3(node.items.map((item) => this.truth(item))), t: 'bool' };
    }
  }

  private compare(op: string, l: Operand, r: Operand): Truth {
    if (op === '=') return sqlEquals(l, r, this.unknowns);
    if (op === '<>' || op === '!=') return not3(sqlEquals(l, r, this.unknowns));
    if (l.v === UNKNOWN || r.v === UNKNOWN) return UNKNOWN;
    if (l.v === null || r.v === null) return null;
    // Ordering is only certain for numbers (text collation and timestamps need the database).
    const numeric = (o: Operand) => o.t === 'num' || (o.t === undefined && typeof o.v === 'number');
    const x = toNum(l.v);
    const y = toNum(r.v);
    if ((!numeric(l) && !numeric(r)) || x === UNKNOWN || y === UNKNOWN) {
      return this.unknown(`ordering comparison (${op}) on non-numeric values`).v as Unknown;
    }
    if (op === '<') return x < y;
    if (op === '<=') return x <= y;
    if (op === '>') return x > y;
    return x >= y;
  }

  private column(qualifier: string | undefined, name: string): Operand {
    const { scope } = this;
    if (qualifier !== undefined) {
      const q = qualifier.replace(/^public\./, '');
      const extra = scope.qualified?.[q];
      if (extra) return columnOperand(extra, name, scope.columns, this.unknowns, `the ${q.toUpperCase()} row`);
      if (q !== scope.table) return this.unknown(`${qualifier}.${name} is outside the row being checked`);
    } else if (VALUE_KEYWORDS.has(name)) {
      return this.unknown(`${name} is not simulated`);
    }
    const declared = scope.columns && Object.keys(scope.columns).length > 0;
    if (declared && !(name in scope.columns!)) return this.unknown(`"${name}" is not a column of ${scope.table ?? 'the table'}`);
    return columnOperand(scope.row, name, scope.columns, this.unknowns);
  }

  private call(name: string, args: Node[]): Operand {
    switch (name) {
      case 'auth.uid':
        return { v: this.scope.uid, t: 'uuid' };
      case 'auth.jwt':
        return { v: this.scope.claims as SqlValue, t: 'json' };
      case 'auth.role':
        return { v: typeof this.scope.claims.role === 'string' ? this.scope.claims.role : null, t: 'text' };
      case 'auth.email':
        return { v: typeof this.scope.claims.email === 'string' ? this.scope.claims.email : null, t: 'text' };
      case 'coalesce': {
        let t: TypeClass | undefined;
        for (const arg of args) {
          const o = this.eval(arg);
          t ??= o.t;
          if (o.v === UNKNOWN) return { v: UNKNOWN, t };
          if (o.v !== null) return { v: o.v, t: o.t ?? t };
        }
        return { v: null, t };
      }
      case 'lower':
      case 'upper': {
        if (args.length !== 1) break;
        const o = this.eval(args[0]!);
        if (o.v === UNKNOWN || o.v === null) return { v: o.v, t: 'text' };
        if (typeof o.v !== 'string') break;
        return { v: name === 'lower' ? o.v.toLowerCase() : o.v.toUpperCase(), t: 'text' };
      }
    }
    return this.unknown(`${name}() is not simulated`);
  }

  private cast(o: Operand, type: string): Operand {
    const t = classOfCast(type);
    if (o.v === UNKNOWN || o.v === null) return { v: o.v, t };
    if (t === 'text') {
      // Postgres prints a uuid in lower case.
      if (typeof o.v === 'string') return { v: o.t === 'uuid' ? o.v.toLowerCase() : o.v, t };
      if (typeof o.v === 'number') return { v: String(o.v), t };
      return this.unknown(`cast of ${describe(o.v)} to ${type}`);
    }
    if (t === 'num') {
      const n = toNum(o.v);
      return n === UNKNOWN ? this.unknown(`cast of ${describe(o.v)} to ${type}`) : { v: n, t };
    }
    if (t === 'bool') {
      const b = toBool(o.v);
      return b === UNKNOWN ? this.unknown(`cast of ${describe(o.v)} to ${type}`) : { v: b, t };
    }
    return { v: o.v, t };
  }

  private json(o: Operand, key: Operand, text: boolean): Operand {
    const t: TypeClass = text ? 'text' : 'json';
    if (o.v === UNKNOWN || key.v === UNKNOWN) return { v: UNKNOWN, t };
    if (o.v === null || key.v === null || typeof o.v !== 'object') {
      // `->` on a scalar json value is NULL; on a non-json column it needs the database.
      return o.v === null || key.v === null || o.t === 'json' ? { v: null, t } : this.unknown('-> on a value that is not json');
    }
    let found: unknown;
    if (Array.isArray(o.v)) found = typeof key.v === 'number' ? o.v[key.v] : undefined;
    else found = typeof key.v === 'string' && Object.prototype.hasOwnProperty.call(o.v, key.v) ? (o.v as Record<string, unknown>)[key.v] : undefined;
    if (found === undefined || found === null) return { v: null, t };
    if (!text) return { v: found as SqlValue, t };
    if (typeof found === 'string') return { v: found, t };
    if (typeof found === 'number' || typeof found === 'boolean') return { v: String(found), t };
    return this.unknown('->> of a json object or array');
  }
}

/** Evaluate a SQL boolean expression against a row. Never throws on SQL it does not understand. */
export function evaluateSql(sql: string, scope: SqlScope): SqlResult {
  const ast = parseExpression(sql);
  if (typeof ast === 'string') return { value: UNKNOWN, unknowns: [ast] };
  const evaluator = new Evaluator(scope);
  const value = evaluator.truth(ast);
  return { value, unknowns: value === UNKNOWN ? evaluator.unknowns : [] };
}

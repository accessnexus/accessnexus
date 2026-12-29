// `accessnexus simulate` and the access-tests file it runs: static validation of the
// definition, the report, and the CLI contract (one JSON object, exit 0 / 1, stable codes).

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli/run.js';
import { defineAccessTests, defineSchema, policy, table } from '../index.js';
import { checkAccessTests, runAccessTests } from '../testing/index.js';

const SRC_INDEX = resolve(__dirname, '../index.ts').replaceAll('\\', '/');
const ALICE = '00000000-0000-4000-8000-000000000001';
const BOB = '00000000-0000-4000-8000-000000000002';

const schema = defineSchema({
  notes: table({
    columns: { id: 'uuid', owner_id: 'uuid', is_public: 'boolean' },
    primaryKey: 'id',
    policies: {
      select: policy.any([policy.isOwner('owner_id'), policy.custom('is_public = true')]),
      insert: policy.isOwner('owner_id'),
      update: policy.isOwner('owner_id'),
      delete: policy.none(),
    },
  }),
  vault: table({ columns: { id: 'uuid', secret: 'text' }, primaryKey: 'id' }),
});

describe('checkAccessTests', () => {
  const codes = (def: unknown) => checkAccessTests(schema, def).map((issue) => `${issue.code} ${issue.path}`);

  it('accepts a well-formed definition', () => {
    const def = defineAccessTests(schema, {
      users: { alice: { id: ALICE }, bob: { id: BOB, appRole: 'admin' } },
      rows: { vault: [{ secret: 's' }] },
      tests: [
        { as: 'alice', op: 'select', table: 'notes', row: { owner_id: ALICE }, expect: 'allow' },
        { as: ['bob', 'anon'], op: 'update', table: 'notes', row: { owner_id: ALICE }, changes: { is_public: true }, expect: 'deny' },
        { as: 'anon', op: 'insert', table: 'vault', returning: true, expect: 'deny' },
      ],
    });
    expect(checkAccessTests(schema, def)).toEqual([]);
  });

  it('reports every problem with its path', () => {
    expect(codes(null)).toEqual(['ACCESS_TEST_INVALID ']);
    expect(codes({ tests: [] })).toEqual(['ACCESS_TEST_INVALID tests']);
    expect(codes({
      extra: 1,
      users: { anon: { id: ALICE }, carol: { id: 'not-a-uuid' } },
      rows: { nope: [], vault: [{ secert: 's' }], notes: {} },
      tests: [
        { as: 'dave', op: 'select', table: 'notes', expect: 'deny' },
        { as: 'anon', op: 'upsert', table: 'notes', expect: 'maybe' },
        { as: 'anon', op: 'select', table: 'posts', expect: 'deny' },
        { as: 'anon', op: 'select', table: 'notes', row: { owner: ALICE }, expect: 'deny' },
        { as: 'anon', op: 'select', table: 'notes', changes: { is_public: true }, returning: true, expect: 'deny' },
        { as: [], op: 'select', table: 'notes', expects: 'deny', expect: 'deny' },
        'nope',
      ],
    })).toEqual([
      'ACCESS_TEST_INVALID extra',
      'ACCESS_TEST_INVALID users.anon',
      'ACCESS_TEST_INVALID users.carol.id',
      'ACCESS_UNKNOWN_TABLE rows.nope',
      'ACCESS_UNKNOWN_COLUMN rows.vault[0].secert',
      'ACCESS_TEST_INVALID rows.notes',
      'ACCESS_UNKNOWN_USER tests[0].as',
      'ACCESS_TEST_INVALID tests[1].op',
      'ACCESS_TEST_INVALID tests[1].expect',
      'ACCESS_UNKNOWN_TABLE tests[2].table',
      'ACCESS_UNKNOWN_COLUMN tests[3].row.owner',
      'ACCESS_TEST_INVALID tests[4].changes',
      'ACCESS_TEST_INVALID tests[4].returning',
      'ACCESS_TEST_INVALID tests[5].expects',
      'ACCESS_TEST_INVALID tests[5].as',
      'ACCESS_TEST_INVALID tests[6]',
    ]);
  });

  it('does not check column names in Database mode (no declared columns)', () => {
    const db = defineSchema({ notes: { policies: { select: policy.isOwner('owner_id') } } } as never);
    expect(checkAccessTests(db, { tests: [{ as: 'anon', op: 'select', table: 'notes', row: { anything: 1 }, expect: 'deny' }] })).toEqual([]);
  });
});

describe('runAccessTests', () => {
  it('reports each test, the summary and the policies nothing exercises', () => {
    const report = runAccessTests(schema, {
      users: { alice: { id: ALICE }, bob: { id: BOB } },
      tests: [
        { as: 'alice', op: 'select', table: 'notes', row: { owner_id: ALICE }, expect: 'allow' },
        { name: 'strangers read nothing', as: ['bob', 'anon'], op: 'select', table: 'notes', row: { owner_id: ALICE, is_public: false }, expect: 'deny' },
        { as: 'bob', op: 'select', table: 'notes', row: { owner_id: ALICE, is_public: true }, expect: 'deny' }, // wrong on purpose
        { as: 'bob', op: 'select', table: 'notes', row: { owner_id: ALICE }, expect: 'deny' }, // undecided: is_public missing
        { as: 'bob', op: 'insert', table: 'notes', row: { owner_id: ALICE }, expect: 'deny' },
      ],
    });
    expect(report.summary).toEqual({ total: 6, passed: 4, failed: 1, undecided: 1 });
    expect(report.results.map((r) => [r.name, r.as, r.actual, r.pass])).toEqual([
      ['alice can select notes', 'alice', 'allow', true],
      ['strangers read nothing (bob)', 'bob', 'deny', true],
      ['strangers read nothing (anon)', 'anon', 'deny', true],
      ['bob cannot select notes', 'bob', 'allow', false],
      ['bob cannot select notes', 'bob', 'undecided', false],
      ['bob cannot insert notes', 'bob', 'deny', true],
    ]);
    expect(report.results[1]).toMatchObject({ op: 'select', table: 'notes', expect: 'deny', denial: 'no_rows' });
    expect(report.results[5]).toMatchObject({ denial: 'error' });
    expect(report.results[3]!.trace[0]).toBe('select USING → true');
    expect(report.untested).toEqual(['notes.update', 'notes.delete']);
  });

  it('throws on an invalid definition', () => {
    expect(() => runAccessTests(schema, { tests: [{ as: 'ghost', op: 'select', table: 'notes', expect: 'deny' }] })).toThrow(/tests\[0\]\.as: user "ghost" is not declared/);
  });
});

// ---- CLI ----

const SCHEMA_FILE = `
import { defineSchema, table, policy } from '${SRC_INDEX}';

export default defineSchema({
  notes: table({
    columns: { id: 'uuid', owner_id: 'uuid', is_public: 'boolean' },
    primaryKey: 'id',
    policies: {
      select: policy.any([policy.isOwner('owner_id'), policy.custom('is_public = true')]),
      insert: policy.isOwner('owner_id'),
      update: policy.isOwner('owner_id'),
      delete: policy.none(),
    },
  }),
});
`;

const accessFile = (tests: string) => `
import { defineAccessTests } from '${SRC_INDEX}';
import schema from './accessnexus.schema';

const ALICE = '${ALICE}';
const BOB = '${BOB}';

export default defineAccessTests(schema, {
  users: { alice: { id: ALICE }, bob: { id: BOB } },
  tests: [${tests}],
});
`;

const PASSING = `
    { as: 'alice', op: 'select', table: 'notes', row: { owner_id: ALICE, is_public: false }, expect: 'allow' },
    { as: ['bob', 'anon'], op: 'select', table: 'notes', row: { owner_id: ALICE, is_public: false }, expect: 'deny' },
    { as: 'bob', op: 'insert', table: 'notes', row: { owner_id: ALICE }, expect: 'deny' },`;
const FAILING = `${PASSING}
    { name: 'public notes stay private', as: 'anon', op: 'select', table: 'notes', row: { owner_id: ALICE, is_public: true }, expect: 'deny' },`;
const UNDECIDED = `${PASSING}
    { as: 'bob', op: 'select', table: 'notes', row: { owner_id: ALICE }, expect: 'deny' },`;

let cwd: string;
let previousCwd: string;

beforeEach(() => {
  previousCwd = process.cwd();
  cwd = mkdtempSync(join(tmpdir(), 'accessnexus-simulate-'));
  process.chdir(cwd);
  writeFileSync('accessnexus.schema.ts', SCHEMA_FILE);
});

afterEach(() => {
  process.chdir(previousCwd);
  rmSync(cwd, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function run(...argv: string[]): Promise<{ code: number; stdout: string; json: any }> {
  let stdout = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as any);
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout += `${args.join(' ')}\n`;
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stdout += `${args.join(' ')}\n`;
  });
  const code = await runCli(argv);
  vi.restoreAllMocks();
  let json: any = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    // text mode
  }
  return { code, stdout, json };
}

describe('accessnexus simulate', () => {
  it('exits 0 and prints one JSON object when every expectation holds', async () => {
    writeFileSync('accessnexus.access.ts', accessFile(PASSING));
    const result = await run('simulate', '--json');
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({
      ok: true,
      command: 'simulate',
      schemaPath: './accessnexus.schema.ts',
      accessPath: './accessnexus.access.ts',
      summary: { total: 4, passed: 4, failed: 0, undecided: 0 },
      untested: ['notes.update', 'notes.delete'],
    });
    expect(result.json.results[1]).toEqual({
      name: 'bob cannot select notes',
      as: 'bob',
      op: 'select',
      table: 'notes',
      expect: 'deny',
      actual: 'deny',
      pass: true,
      denial: 'no_rows',
      reason: `select USING is false: isOwner('owner_id'): owner_id is ${ALICE}, auth.uid() is ${BOB}; custom("is_public = true")`,
      trace: [
        'select USING → false',
        '  any → false',
        `    isOwner('owner_id') → false (owner_id is ${ALICE}, auth.uid() is ${BOB})`,
        '    custom("is_public = true") → false',
      ],
      notes: [],
    });
  });

  it('exits 1 with ACCESS_TESTS_FAILED and the full report when the schema grants what a test denies', async () => {
    writeFileSync('accessnexus.access.ts', accessFile(FAILING));
    const result = await run('simulate', '--json');
    expect(result.code).toBe(1);
    expect(result.json.ok).toBe(false);
    expect(result.json.error).toMatchObject({ code: 'ACCESS_TESTS_FAILED' });
    expect(result.json.error.hint).toBeTruthy();
    expect(result.json.summary).toEqual({ total: 5, passed: 4, failed: 1, undecided: 0 });
    const failed = result.json.results.filter((r: any) => !r.pass);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ name: 'public notes stay private', as: 'anon', expect: 'deny', actual: 'allow' });
  });

  it('fails on an undecided test unless --allow-undecided', async () => {
    writeFileSync('accessnexus.access.ts', accessFile(UNDECIDED));
    const strict = await run('simulate', '--json');
    expect(strict.code).toBe(1);
    expect(strict.json.error.code).toBe('ACCESS_TESTS_UNDECIDED');
    expect(strict.json.summary).toEqual({ total: 5, passed: 4, failed: 0, undecided: 1 });
    expect(strict.json.results[4]).toMatchObject({ actual: 'undecided', pass: false });
    expect(strict.json.results[4].reason).toMatch(/column is_public is not set in the row/);

    const lenient = await run('simulate', '--json', '--allow-undecided');
    expect(lenient.code).toBe(0);
    expect(lenient.json.summary.undecided).toBe(1);
  });

  it('a failure outranks an undecided test, even with --allow-undecided', async () => {
    writeFileSync('accessnexus.access.ts', accessFile(`${FAILING}\n    { as: 'bob', op: 'select', table: 'notes', row: { owner_id: ALICE }, expect: 'deny' },`));
    const result = await run('simulate', '--json', '--allow-undecided');
    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe('ACCESS_TESTS_FAILED');
  });

  it('prints a readable report, with the rule tree under a failing test', async () => {
    writeFileSync('accessnexus.access.ts', accessFile(FAILING));
    const result = await run('simulate');
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('✓ alice can select notes');
    expect(result.stdout).toContain('✗ public notes stay private');
    expect(result.stdout).toContain('expected deny, got allow');
    expect(result.stdout).toContain('custom("is_public = true") → true');
    expect(result.stdout).toContain('4 passed, 1 failed (5 tests)');
    expect(result.stdout).toContain('Policies no test exercises (2): notes.update, notes.delete');
    expect(result.stdout).toContain('ACCESS_TESTS_FAILED');
    // Passing tests show their tree only with --explain.
    expect(result.stdout).not.toContain("isOwner('owner_id') → true");
    writeFileSync('accessnexus.access.ts', accessFile(PASSING));
    const explained = await run('simulate', '--explain');
    expect(explained.code).toBe(0);
    expect(explained.stdout).toContain("isOwner('owner_id') → true");
  });

  it('reads the file from --access and from config.access', async () => {
    writeFileSync('rules.ts', accessFile(PASSING));
    expect((await run('simulate', '--json', '--access', 'rules.ts')).json).toMatchObject({ ok: true, accessPath: 'rules.ts' });
    writeFileSync('accessnexus.config.ts', `import { defineConfig } from '${SRC_INDEX}';\nexport default defineConfig({ access: './rules.ts' });\n`);
    expect((await run('simulate', '--json')).json).toMatchObject({ ok: true, accessPath: './rules.ts' });
  });

  it('explains a missing or invalid access tests file', async () => {
    const missing = await run('simulate', '--json');
    expect(missing.code).toBe(1);
    expect(missing.json.error.code).toBe('ACCESS_TESTS_NOT_FOUND');
    expect(missing.json.error.hint).toContain('defineAccessTests');

    writeFileSync('accessnexus.access.ts', accessFile("{ as: 'carol', op: 'select', table: 'posts', row: { nope: 1 }, expect: 'deny' },").replace("import schema from './accessnexus.schema';", 'const schema: any = undefined;').replace('defineAccessTests(schema, {', 'defineAccessTests({'));
    const invalid = await run('simulate', '--json');
    expect(invalid.code).toBe(1);
    expect(invalid.json.error.code).toBe('ACCESS_TESTS_INVALID');
    expect(invalid.json.issues.map((issue: any) => `${issue.code} ${issue.path}`)).toEqual([
      'ACCESS_UNKNOWN_USER tests[0].as',
      'ACCESS_UNKNOWN_TABLE tests[0].table',
    ]);

    writeFileSync('accessnexus.access.ts', 'throw new Error("boom");\n');
    const broken = await run('simulate', '--json');
    expect(broken.code).toBe(1);
    expect(broken.json.error.code).toBe('ACCESS_TESTS_LOAD_FAILED');
  });

  it('validates the schema first', async () => {
    writeFileSync('accessnexus.schema.ts', SCHEMA_FILE.replace("policy.isOwner('owner_id'),\n      update", "policy.isOwner('nope'),\n      update"));
    writeFileSync('accessnexus.access.ts', accessFile(PASSING));
    const result = await run('simulate', '--json');
    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe('SCHEMA_VALIDATION_FAILED');
  });

  it('rejects unknown flags and is listed in help', async () => {
    const typo = await run('simulate', '--explian', '--json');
    expect(typo.code).toBe(1);
    expect(typo.json.error.code).toBe('UNKNOWN_FLAG');
    expect(typo.json.error.hint).toContain('--explain');
    const help = await run('help', 'simulate', '--json');
    expect(help.json.commands[0].name).toBe('simulate');
    expect(help.json.commands[0].flags.map((f: any) => f.name)).toEqual(expect.arrayContaining(['--schema', '--access', '--allow-undecided', '--explain']));
  });
});

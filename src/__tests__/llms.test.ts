// The agent reference: llms.txt (what every task needs) plus one file per topic in llms/.
// An agent may read only llms.txt, so the safety rules must be there, and every topic
// file must be reachable from its index.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../cli/run.js';

const ROOT = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf-8');
const topics = readdirSync(join(ROOT, 'llms')).sort();
const core = read('llms.txt');

describe('agent reference', () => {
  it('ships in the package, and the index lists every topic file', () => {
    expect(JSON.parse(read('package.json')).files).toEqual(expect.arrayContaining(['llms.txt', 'llms']));
    for (const file of topics) expect(core).toContain(`\`llms/${file}\``);
  });

  it('points only at topic files that exist', () => {
    const sources = ['llms.txt', ...topics.map((f) => `llms/${f}`), 'src/cli/schema-check.ts', 'src/cli/init/agents.ts', 'README.md'];
    for (const source of sources) {
      for (const [, file] of read(source).matchAll(/llms\/([a-z-]+\.md)/g)) expect(topics, source).toContain(file);
    }
    for (const topic of topics) {
      for (const [, file] of read(`llms/${topic}`).matchAll(/`([a-z-]+\.md)`/g)) expect(topics, topic).toContain(file);
    }
  });

  it('keeps the safety rules in llms.txt', () => {
    for (const rule of [
      '--allow-destructive', '--replace-foreign-policies', '--replace-foreign-triggers', 'FOREIGN_POLICIES', 'FOREIGN_TRIGGERS',
      '`push --seed`', 'ALREADY applied', 'allowAnon: true', 'enableRLS: false', 'diff --against-db', '(SELECT auth.uid())',
    ]) expect(core).toContain(rule);
  });

  it('maps every command, and stays short', () => {
    const map = core.slice(core.indexOf('## Command map'), core.indexOf('## RLS rules'));
    for (const command of Object.keys(COMMANDS)) expect(map).toContain(`\`${command}`);
    expect(core.length).toBeLessThan(40_000);
  });
});

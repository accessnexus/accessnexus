import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf-8');
const version = JSON.parse(read('package.json')).version as string;

// Pages that state the current version: a release that forgets one ships wrong docs.
const PAGES = [
  'README.md',
  'llms.txt',
  ...['docs/guide', 'docs/pt/guide'].flatMap((dir) =>
    ['ai-agents', 'limits', 'security', 'seed', 'troubleshooting'].map((page) => `${dir}/${page}.md`)),
];

describe('documented version', () => {
  it.each(PAGES)('%s states the package version', (page) => {
    const stated = read(page).match(/(?<![\d.])\d+\.\d+\.\d+-next\b/g) ?? [];
    expect(stated.length).toBeGreaterThan(0);
    expect([...new Set(stated)]).toEqual([version]);
  });

  it('CHANGELOG.md has a section for it', () => {
    expect(read('CHANGELOG.md')).toContain(`## [${version}]`);
  });
});

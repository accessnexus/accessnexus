import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

async function load(): Promise<{ MARKER: string; renderComment: (d: unknown) => string }> {
  return import(pathToFileURL(`${root}action/render-comment.mjs`).href);
}

describe('GitHub Action comment renderer', () => {
  it('flags a widened scope, an RLS-off table and escapes table cells', async () => {
    const { MARKER, renderComment } = await load();
    const md = renderComment({
      failed: true, widened: true, newCritical: 1,
      summary: { widened: 1, narrowed: 0, tablesAdded: 1, tablesRemoved: 0, rlsDisabled: 1, newFindings: 1, resolvedFindings: 0 },
      scopeChanges: [{ table: 'public.a|b', role: 'anon', operation: 'read', from: 'none', to: 'all', change: 'widened' }],
      tablesAdded: [{ table: 'public.notes', exposed: true }], tablesRemoved: [], rlsDisabled: ['public.notes'],
      newFindings: [{ id: 'RLS_DISABLED', severity: 'critical', table: 'public.notes' }], resolvedFindings: [],
    });
    expect(md.startsWith(MARKER)).toBe(true);
    expect(md).toContain('widened');
    expect(md).toContain('public.a\\|b');
    expect(md).toContain('RLS turned off');
    expect(md).toContain('exposed');
    expect(md).toContain('never "safe"');
  });

  it('says no widening for a clean diff', async () => {
    const { renderComment } = await load();
    const md = renderComment({ failed: false, widened: false, newCritical: 0, summary: {}, scopeChanges: [] });
    expect(md).toContain('No widening of access.');
  });

  it('action.yml is a composite action that reads secrets from env, not inline', () => {
    const y = readFileSync(`${root}action.yml`, 'utf8');
    expect(y).toContain("using: 'composite'");
    expect(y).toContain('accessnexus-audit-diff');
    const scripts = y.split('run: |').slice(1).map((b) => b.split('\n    - name')[0]);
    expect(scripts.length).toBe(2);
    for (const sc of scripts) expect(sc).not.toContain('inputs.');
  });
});

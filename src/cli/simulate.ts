// ============================================
// AccessNexus CLI - `simulate` output
// Text rendering of an access-test report. The simulation itself lives in
// src/simulate (pure, no I/O); the command wiring is in run.ts.
// ============================================

import type { AccessTestReport, AccessTestResult } from '../simulate/index.js';
import { paint } from './output.js';

function outcomeText(result: AccessTestResult): string {
  if (result.actual === 'undecided') return 'undecided';
  if (result.actual === 'allow') return 'allowed';
  return result.denial === 'error' ? 'denied (error 42501)' : 'denied (zero rows)';
}

/** Human-readable report: one line per test, the rule tree under each test that did not pass. */
export function renderAccessReport(report: AccessTestReport, options: { explain?: boolean } = {}): string {
  const lines: string[] = [];
  for (const result of report.results) {
    const mark = result.pass ? paint.green('✓') : result.actual === 'undecided' ? paint.yellow('?') : paint.red('✗');
    lines.push(`  ${mark} ${result.name}  ${paint.dim(outcomeText(result))}`);
    if (!result.pass) {
      lines.push(
        result.actual === 'undecided'
          ? `      ${paint.yellow('undecided')}: ${result.reason}`
          : `      ${paint.red(`expected ${result.expect}, got ${result.actual}`)}: ${result.reason}`,
      );
    }
    if (!result.pass || options.explain) {
      for (const line of result.trace) lines.push(paint.gray(`      ${line}`));
    }
    for (const note of result.notes) lines.push(paint.gray(`      note: ${note}`));
  }
  const { total, passed, failed, undecided } = report.summary;
  lines.push('');
  const parts = [paint.green(`${passed} passed`)];
  if (failed > 0) parts.push(paint.red(`${failed} failed`));
  if (undecided > 0) parts.push(paint.yellow(`${undecided} undecided`));
  lines.push(`  ${parts.join(', ')} (${total} test${total === 1 ? '' : 's'})`);
  if (report.untested.length > 0) {
    lines.push(paint.gray(`  Policies no test exercises (${report.untested.length}): ${report.untested.join(', ')}`));
  }
  return lines.join('\n');
}

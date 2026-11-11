import { describe, expect, it } from 'vitest';
import { buildPayload, PAYLOAD_EXAMPLE } from '../cli/telemetry.js';
import { MAX_BODY_BYTES, validateBody, validatePayload } from '../../tools/telemetry-collector/supabase/functions/collect/validate.js';

const base = { ...PAYLOAD_EXAMPLE };

describe('telemetry collector validation', () => {
  it('accepts exactly what buildPayload produces (round trip)', () => {
    for (const input of [
      { installId: '3f2b8c1e-7d4a-4b6e-9a10-5c2d8e7f1a33', version: '0.4.4-next', command: 'audit' as const, mode: 'B+C', findings: { ANON_WRITE_ALL: 2, RLS_DISABLED: 1 }, initAfterAudit: false },
      { installId: '3f2b8c1e-7d4a-4b6e-9a10-5c2d8e7f1a33', version: 'unknown', command: 'init' as const, mode: 'garbage', findings: {}, initAfterAudit: true },
    ]) {
      const payload = buildPayload(input);
      const r = validateBody(JSON.stringify(payload));
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.event).toEqual(payload);
    }
    expect(validatePayload(PAYLOAD_EXAMPLE).ok).toBe(true);
  });

  it.each([
    ['unknown field', { ...base, ip: '1.2.3.4' }],
    ['missing field', { ...base, mode: undefined }],
    ['bad uuid', { ...base, installId: 'abc' }],
    ['bad command', { ...base, command: 'push' }],
    ['bad mode', { ...base, mode: 'X' }],
    ['bad version', { ...base, version: 'a b/../c' }],
    ['non-boolean flag', { ...base, initAfterAudit: 'true' }],
    ['findings array', { ...base, findings: [1] }],
    ['bad finding id', { ...base, findings: { 'users.secret': 1 } }],
    ['zero count', { ...base, findings: { A: 0 } }],
    ['fractional count', { ...base, findings: { A: 1.5 } }],
    ['string count', { ...base, findings: { A: '1' } }],
    ['huge count', { ...base, findings: { A: 1e9 } }],
    ['too many types', { ...base, findings: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`F${i}`, 1])) }],
  ])('rejects %s', (_name, body) => {
    expect(validateBody(JSON.stringify(body)).ok).toBe(false);
  });

  it('rejects non-object, bad JSON and oversize bodies', () => {
    expect(validateBody('[]').ok).toBe(false);
    expect(validateBody('null').ok).toBe(false);
    expect(validateBody('{nope').ok).toBe(false);
    const big = JSON.stringify({ ...base, version: 'x'.repeat(MAX_BODY_BYTES) });
    const r = validateBody(big);
    expect(r).toEqual({ ok: false, error: 'body too large' });
  });
});

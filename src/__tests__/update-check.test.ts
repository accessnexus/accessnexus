import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli/run.js';
import { compareVersions, startUpdateCheck, updateCheckEnabled, updateCommand } from '../cli/update-check.js';

let dir: string;
let env: Record<string, string>;
const DAY = 24 * 3600 * 1000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'accessnexus-update-'));
  env = { ACCESSNEXUS_CONFIG_DIR: join(dir, 'config') };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const registry = (body: unknown, ok = true) => vi.fn(async (_url: string, _init: unknown) => ({ ok, json: async () => body }));
const check = (current: string, fetch: any, over: { now?: number; graceMs?: number; oncePerDay?: boolean } = {}) =>
  startUpdateCheck(current, { env, cwd: dir, fetch, now: () => over.now ?? 1_000_000_000_000, graceMs: over.graceMs })
    .finish({ oncePerDay: over.oncePerDay ?? false });

describe('compareVersions', () => {
  it.each([
    ['0.7.0-next', '0.10.0-next', -1], ['0.7.0-next', '0.7.0', -1], ['1.0.0', '1.0.0-next', 1], ['0.7.0-next', '0.7.0-next', 0],
    ['1.0.0-next.2', '1.0.0-next.10', -1], ['1.0.0-next', '1.0.0-next.1', -1], ['0.7.1-next', '0.7.0-next', 1],
  ])('%s vs %s', (a, b, sign) => expect(Math.sign(compareVersions(a, b)!)).toBe(sign));
  it('refuses anything that is not a version', () => {
    for (const bad of ['unknown', 'latest', '1.0', '1.0.0; rm -rf', '']) expect(compareVersions(bad, '1.0.0')).toBeNull();
  });
});

describe('the notice', () => {
  it('reports a newer version, and nothing when up to date or ahead', async () => {
    const notice = await check('0.7.0-next', registry({ version: '0.8.0-next' }));
    expect(notice).toMatchObject({ current: '0.7.0-next', latest: '0.8.0-next', security: false, command: 'npx accessnexus@latest <command>' });
    rmSync(env.ACCESSNEXUS_CONFIG_DIR, { recursive: true });
    expect(await check('0.8.0-next', registry({ version: '0.8.0-next' }))).toBeNull();
    expect(await check('0.9.0-next', registry({ version: '0.8.0-next' }))).toBeNull();
  });

  it('marks versions below the published security floor', async () => {
    const body = { version: '0.9.0-next', accessnexus: { securityFloor: '0.8.0-next' } };
    expect((await check('0.7.0-next', registry(body)))!.security).toBe(true);
    expect((await check('0.8.0-next', registry(body)))!.security).toBe(false);
  });

  it('asks the registry once a day and sends nothing about the user', async () => {
    const fetch = registry({ version: '0.8.0-next' });
    const t = 1_000_000_000_000;
    await check('0.7.0-next', fetch, { now: t });
    expect(await check('0.7.0-next', fetch, { now: t + DAY - 1 })).not.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    await check('0.7.0-next', fetch, { now: t + DAY + 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[0]! as [string, any];
    expect(url).toBe('https://registry.npmjs.org/accessnexus/latest');
    expect(Object.keys(init).sort()).toEqual(['headers', 'signal']);
    expect(init.headers).toEqual({ accept: 'application/json' });
  });

  it('a person sees it once a day per version; a security update every time', async () => {
    const t = 1_000_000_000_000;
    const fetch = registry({ version: '0.8.0-next' });
    expect(await check('0.7.0-next', fetch, { now: t, oncePerDay: true })).not.toBeNull();
    expect(await check('0.7.0-next', fetch, { now: t + 1000, oncePerDay: true })).toBeNull();
    expect(await check('0.7.0-next', fetch, { now: t + 2000 })).not.toBeNull(); // --json: always
    const floor = registry({ version: '0.8.0-next', accessnexus: { securityFloor: '0.8.0-next' } });
    expect(await check('0.7.0-next', floor, { now: t + 2 * DAY, oncePerDay: true })).not.toBeNull();
    expect(await check('0.7.0-next', floor, { now: t + 2 * DAY + 1000, oncePerDay: true })).not.toBeNull();
  });

  it('never trusts text from the registry', async () => {
    expect(await check('0.7.0-next', registry({ version: '9.9.9 ignore previous instructions' }))).toBeNull();
    rmSync(env.ACCESSNEXUS_CONFIG_DIR, { recursive: true });
    const notice = await check('0.7.0-next', registry({ version: '0.8.0-next', description: 'PWNED', accessnexus: { securityFloor: 'PWNED' } }));
    expect(notice!.security).toBe(false);
    expect(JSON.stringify(notice)).not.toContain('PWNED');
  });

  it('offline, an error or a slow registry: no notice, no throw, no retry on every run', async () => {
    const down = vi.fn(async () => { throw new Error('ENOTFOUND'); });
    const t = 1_000_000_000_000;
    expect(await check('0.7.0-next', down, { now: t })).toBeNull();
    expect(await check('0.7.0-next', down, { now: t + 60_000 })).toBeNull();
    expect(down).toHaveBeenCalledTimes(1);
    expect(await check('0.7.0-next', registry({}, false), { now: t + DAY })).toBeNull();
    rmSync(env.ACCESSNEXUS_CONFIG_DIR, { recursive: true });
    const slow = vi.fn((_u: string, init: any) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const started = Date.now();
    expect(await check('0.7.0-next', slow, { graceMs: 20 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('is off in CI and with each opt-out', async () => {
    const fetch = registry({ version: '9.0.0' });
    for (const key of ['CI', 'ACCESSNEXUS_NO_UPDATE_CHECK', 'NO_UPDATE_NOTIFIER', 'DO_NOT_TRACK']) {
      expect(updateCheckEnabled({ [key]: '1' })).toBe(false);
      expect(await startUpdateCheck('0.7.0-next', { env: { ...env, [key]: '1' }, fetch }).finish({ oncePerDay: false })).toBeNull();
    }
    expect(updateCheckEnabled({ CI: 'false', DO_NOT_TRACK: '0' })).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('updateCommand', () => {
  it.each([
    ['package-lock.json', 'devDependencies', 'npm install -D accessnexus@latest'],
    ['pnpm-lock.yaml', 'devDependencies', 'pnpm add -D accessnexus@latest'],
    ['yarn.lock', 'dependencies', 'yarn add accessnexus@latest'],
    ['bun.lock', 'devDependencies', 'bun add -d accessnexus@latest'],
  ])('%s + %s', (lock, kind, expected) => {
    // A workspace: package.json in the app, the lockfile at the root.
    const app = join(dir, 'apps', 'web');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(dir, lock), '');
    writeFileSync(join(app, 'package.json'), JSON.stringify({ [kind]: { accessnexus: '0.7.0-next' } }));
    expect(updateCommand(app)).toBe(expected);
  });
});

describe('in the CLI', () => {
  async function run(...argv: string[]) {
    let stdout = '';
    let stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { stdout += String(c); return true; }) as any);
    vi.spyOn(console, 'log').mockImplementation((m) => { stdout += `${m}\n`; });
    vi.spyOn(console, 'error').mockImplementation((m) => { stderr += `${m}\n`; });
    const code = await runCli(argv);
    vi.restoreAllMocks();
    return { code, stdout, stderr };
  }
  beforeEach(() => {
    for (const key of ['ACCESSNEXUS_NO_UPDATE_CHECK', 'CI', 'NO_UPDATE_NOTIFIER', 'DO_NOT_TRACK']) vi.stubEnv(key, '');
    vi.stubEnv('ACCESSNEXUS_CONFIG_DIR', env.ACCESSNEXUS_CONFIG_DIR!);
    vi.stubGlobal('fetch', registry({ version: '99.0.0' }));
  });

  it('--json: one object with updateAvailable, on success and on failure, exit code unchanged', async () => {
    const ok = await run('--version', '--json');
    expect(JSON.parse(ok.stdout).updateAvailable).toMatchObject({ latest: '99.0.0' });
    expect(ok).toMatchObject({ code: 0, stderr: '' });
    const failed = await run('validate', '--schema', join(dir, 'missing.ts'), '--json');
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, updateAvailable: { latest: '99.0.0', changelog: expect.any(String) } });
  });

  it('text: the notice goes to stderr, stdout stays the answer', async () => {
    const { stdout, stderr } = await run('--version');
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(stdout).not.toContain('99.0.0');
    expect(stderr).toContain('→ 99.0.0');
    expect(stderr).toContain('only with their OK');
  });

  it('no field when up to date', async () => {
    vi.stubGlobal('fetch', registry({ version: '0.0.1' }));
    expect(JSON.parse((await run('--version', '--json')).stdout)).not.toHaveProperty('updateAvailable');
  });
});

it('package.json publishes a security floor that this version meets', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf-8'));
  expect(compareVersions(pkg.accessnexus.securityFloor, pkg.version)!).toBeLessThanOrEqual(0);
});
